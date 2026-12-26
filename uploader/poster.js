// poster.js — the uploader (Videos\uploader). Everything that posts lives here; the editor
// (Videos\clipper) only makes the files. The two processes share only the filesystem: the editor
// enqueues clips (+ sidecar) into each brand's upload-queue and writes READY long-form cuts; this
// process posts them. It can be restarted (e.g. to re-auth a service) without touching capture.
//
//   node poster.js     per-brand shorts loops, the long-form lane, the voice checker (voicecheck.js),
//                      the hold sweep + daily digest
//
// Sections: 1 config · 2 shared helpers · 3 YouTube upload · 4 synced socials
//           5 shorts scheduler · 6 long-form lane · 7 start
const fs   = require("fs");
const path = require("path");
const { readJson, writeJson, dayKey, pad2, posNum, platformName, notify } = require("../clipper/common");   // also loads .env: every secret lives there
const qc = require("../clipper/qc");

// ── 1. config ─────────────────────────────────────────────────────────────────
// Assembled from TWO files so channel settings live in ONE place:
//   ..\clipper\config.json  (shared, the single source of truth)
//       channels (accounts, folders, YouTube category + tags),
//       scheduler (posting cadence), longform.outputDir / longform.watchPath
//   .\config.json           (uploader-only)
//       services, youtube, social, voiceGate, longform.maxPerDay / longform.checkIntervalMinutes
// To add, remove or move a channel, or change the posting cadence, edit ONLY the clipper's
// config.json. If the clipper folder ever moves, set "editorConfig" in this folder's config.json
// to its config.json path (relative to this folder or absolute). Read once at start-up.
const OWN_PATH = path.join(__dirname, "config.json");
const own = JSON.parse(fs.readFileSync(OWN_PATH, "utf8"));
const EDITOR_PATH = path.resolve(__dirname, own.editorConfig || "../clipper/config.json");
let editor;
try {
  editor = require("../clipper/config").load(EDITOR_PATH);   // fills in defaults and derives brands from the channels
} catch (e) {
  console.error(`[config] Can't read the shared clipper config at ${EDITOR_PATH}: ${e.message}\n` +
    `[config] Channels, folders and cadence live there. Fix the path ("editorConfig" in ${OWN_PATH}) and restart.`);
  process.exit(1);
}
const config = {
  ...own,
  outputDir: editor.outputDir,
  channels:    editor.channels || {},
  brands:    editor.brands || {},
  scheduler: editor.scheduler || {},
  youtube:   { ...own.youtube, byChannel: editor.youtube.byChannel },
  longform:  { outputDir: (editor.longform || {}).outputDir, watchPath: (editor.longform || {}).watchPath, ...(own.longform || {}) },
};

// ── 2. shared helpers ─────────────────────────────────────────────────────────
const STATE = path.join(__dirname, "state");   // tokens, cadence-<brand>.json, social-<acct>.json, longform-posts.json
const MIN   = 60 * 1000;
const hhmm  = ms => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const cadencePath = brand => path.join(STATE, `cadence-${brand}.json`);
const tokenPath   = login => path.join(STATE, `google-tokens-${login}.json`);   // made by `node tools.js auth-youtube <account>`
const channelOutputDir = channel => config.channels?.[channel]?.outputDir || config.outputDir;

// True when hour h is inside [start, end). start === end means 24h; start > end wraps past midnight.
function inWindow(start, end, h = new Date().getHours()) {
  if (start === end) return true;
  return start < end ? h >= start && h < end : h >= start || h < end;
}
// ms until the next local <hour>:00 (today if still ahead, else tomorrow). msUntilHour(0) = midnight.
function msUntilHour(hour) {
  const now = new Date(), t = new Date();
  t.setHours(hour, 0, 0, 0);
  if (t <= now) t.setDate(t.getDate() + 1);
  return t - now;
}
// Whole days from a "YYYY-MM-DD" ramp start to today (day 0 = the start day).
function ageInDays(rampStart) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const [y, m, d] = String(rampStart).split("-").map(Number);
  return Math.max(0, Math.round((today - new Date(y, (m || 1) - 1, d || 1)) / 86400000));
}
// A ramped daily cap: climbs from `from` to `to` over `days` days from rampStart.
const rampCap = (rampStart, from, to, days) => Math.round(from + (to - from) * Math.min(1, ageInDays(rampStart) / days));

// Pre-flight QC gate. "post" = may post. "skip" = not ready yet (voice check, upload retry, no token): left where
// it is, try another clip. "stopped" = deleted (its source already posted) or moved to _review, and the
// matching callback reports it.
function gateClip({ videoPath, metaPath, sidecar }, kind, onDuplicate, onHold) {
  const failure = qc.gate(sidecar, { videoPath, kind });
  if (!failure) return "post";
  if (failure.skip) return "skip";
  if (failure.code === "duplicate-source") {
    qc.discardDuplicate({ videoPath, metaPath });
    onDuplicate(failure);
  } else {
    qc.holdClip({ videoPath, metaPath, sidecar, kind }, failure);
    onHold(failure);
  }
  return "stopped";
}
// A clip landed: remember its source (a re-cut is never posted twice). The raw source is recycled
// with the video by qc.prunePosted, only once the clip is on every platform it is meant for.
function recordPosted(sidecar, brand, channel) {
  qc.recordPostedSource(qc.sourceKey(sidecar), { brand, channel, title: sidecar.title });
}

// ── 3. YouTube upload ─────────────────────────────────────────────────────────
// No shared daily upload budget: shorts are limited PER CHANNEL by the scheduler (each brand's
// dailyMin/dailyMax + ramp), long-form PER CHANNEL by the lane (longform.maxPerDay). Google's own
// quota/limit errors defer (isQuotaError) instead of burning an attempt.
const LOG_PATH = path.join(__dirname, "upload.log.json");
const MAX_ATTEMPTS = 3;
const QUOTA_REASONS = ["quotaexceeded", "uploadlimitexceeded", "dailylimitexceeded", "ratelimitexceeded"];

// True when a YouTube API error is a quota / upload-limit / rate-limit rejection (all reset with time).
function isQuotaError(e) {
  if (!e) return false;
  const code = e.code || e.response?.status;
  const errs = e.errors || e.response?.data?.error?.errors || [];
  if (errs.some(x => QUOTA_REASONS.includes(String(x?.reason || "").toLowerCase()))) return true;
  return (code === 403 || code === 429) && /quota|upload limit|rate limit|exceeded/.test(String(e.message || "").toLowerCase());
}
function writeLog(entry) {
  const log = readJson(LOG_PATH, []);
  log.push({ ...entry, loggedAt: new Date().toISOString() });
  writeJson(LOG_PATH, log);
}
// Complete = every routed platform succeeded or exhausted its retries (the scheduler stops re-selecting it).
function isClipComplete(sidecar) {
  const uploads = sidecar?.uploads || {};
  const platforms = Object.keys(uploads);
  return platforms.length > 0 && platforms.every(p => uploads[p]?.status === "success" || (uploads[p]?.attempts || 0) >= MAX_ATTEMPTS);
}
// Landed on at least one platform. A clip can be complete yet posted nowhere; daily caps count THIS.
function clipPosted(sidecar) {
  return Object.values(sidecar?.uploads || {}).some(u => u?.status === "success");
}

// Authorized YouTube client for one brand channel. Client id/secret come from .env; the per-channel
// OAuth token from tokenPath(login).
// googleapis auto-refreshes the access token and we persist it. Required lazily.
function getYouTubeClient(login) {
  const { google } = require("googleapis");
  const { YOUTUBE_CLIENT_ID: clientId, YOUTUBE_CLIENT_SECRET: clientSecret } = process.env;
  if (!clientId || !clientSecret) throw new Error("YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET missing from .env");
  const file = tokenPath(login);
  if (!fs.existsSync(file)) throw new Error(`no YouTube login for "${login}" — run: node tools.js auth-youtube "${login}"`);
  let tokens;
  try { tokens = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { throw new Error(`could not read YouTube login for "${login}": ${e.message}`); }
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials(tokens);
  oauth2.on("tokens", (t) => {
    tokens = { ...tokens, ...t };
    try { writeJson(file, tokens); } catch { /* refresh persist is best-effort */ }
  });
  return google.youtube({ version: "v3", auth: oauth2 });
}
// YouTube caps total tag text near 500 chars: keep tags in order until a safe budget is spent.
function capTags(list, budget = 480) {
  const out = []; let used = 0;
  for (const t of (list || [])) {
    const tag = String(t).trim();
    if (!tag) continue;
    if (used + tag.length + 1 > budget) break;
    out.push(tag); used += tag.length + 1;
  }
  return out;
}
async function sendYouTube(videoPath, title, login, description, thumbnail, channel) {
  const yt = getYouTubeClient(login);
  const yc = config.youtube || {};
  // Default privacy is PRIVATE so nothing goes public by accident; set config.youtube.privacyStatus
  // to "public" (or "unlisted") to launch.
  const privacyStatus = yc.privacyStatus || "private";
  const categoryId    = yc.byChannel?.[channel]?.categoryId || yc.categoryId || "22";   // 22 = People & Blogs
  const tags          = capTags(yc.byChannel?.[channel]?.tags || []);
  const desc          = description?.trim() ? description : (yc.description || "");
  const safeTitle     = String(title || "clip").replace(/[<>]/g, "").replace(/\s*\(\d+\)\s*$/, "").replace(/^[\s"']+|[\s"']+$/g, "").slice(0, 100) || "clip";
  let resp;
  try {
    resp = await yt.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: { title: safeTitle, description: desc, categoryId, ...(tags.length ? { tags } : {}) },
        status:  { privacyStatus, selfDeclaredMadeForKids: false },
      },
      media: { body: fs.createReadStream(videoPath) },
    });
  } catch (e) {
    if (isQuotaError(e)) throw Object.assign(new Error(`YouTube quota/limit hit (${e.message}) - deferring to next reset`), { deferred: true });
    throw e;
  }
  const id = resp?.data?.id;
  if (!id) throw new Error("YouTube upload returned no video id");
  // Custom thumbnail (best-effort, phone-verified channels only). The video is already live, so a
  // failure here is logged, never fatal.
  if (thumbnail && fs.existsSync(thumbnail)) {
    try {
      await yt.thumbnails.set({ videoId: id, media: { body: fs.createReadStream(thumbnail) } });
      console.log(`  [youtube] thumbnail set for ${id}`);
    } catch (e) {
      console.warn(`  [youtube] thumbnail set failed for ${id}: ${e.message} (is the channel verified for custom thumbnails?)`);
    }
  }
  return id;
}

// Old sidecars (pre-profiles) only have routing.platforms: rebuild equivalent destinations.
function resolveDestinations(routing) {
  if (Array.isArray(routing.destinations) && routing.destinations.length > 0) return routing.destinations;
  return (routing.platforms || []).map(p => p === "youtube"
    ? { service: "youtube", login: routing.youtubeLogin || "main" }
    : { service: "buffer", platform: p, profileId: "" });
}
// Readiness gate: a destination is attempted only when its service can really publish. Not ready
// -> throw, so the clip fails -> retries -> tries again the next day, and is never silently marked posted.
// YouTube self-gates on its per-channel token inside sendYouTube.
function serviceReadyError(service) {
  if (service === "youtube") return null;
  if (service !== "buffer" && service !== "zernio") return `unknown service "${service}"`;
  if (config.services?.[service]?.enabled !== true) return `${service} is not enabled — set config.services.${service}.enabled = true only once it can really publish`;
  return null;
}
async function dispatch(dest, videoPath, title, description, thumbnail, channel) {
  const notReady = serviceReadyError(dest.service);
  if (notReady) throw new Error(notReady);
  if (dest.service === "youtube") return sendYouTube(videoPath, title, dest.login || "main", description, thumbnail, channel);
  // Socials don't post as routed destinations: they take the clip from the YouTube hook (onYouTubePosted
  // -> sendSocial). Throw instead of returning a fake id, so a clip is never marked "success" by mistake.
  throw new Error(`${dest.service}/${dest.platform}: not a routed destination (socials post via the YouTube hook) — nothing was uploaded`);
}

// ── social senders (TikTok via Buffer, Instagram via Zernio) ─────────────────
// Ported from the live poster. Used only when config.social.dryRun is false AND the service is enabled
// in config.services (serviceReadyError); keys come from .env only (BUFFER_API_KEY, ZERNIO_API_KEY),
// never config.json. Caption = the title only.
const b64 = s => Buffer.from(String(s), "utf8").toString("base64");
const safeFileName = p => path.basename(p).replace(/[^\w.\-]+/g, "_").replace(/_+/g, "_") || "clip.mp4";
function envKey(name) {
  const k = process.env[name];
  if (!k) throw new Error(`${name} missing from .env`);
  return k;
}

// Buffer: the video goes to Buffer's own storage (tus, in parts so files over 100 MB work), then is
// posted at once with createPost mode shareNow. TikTok pulls it from Buffer.
const BUFFER_GQL = "https://api.buffer.com", BUFFER_UPLOADS = "https://uploads.buffer.com/uploads", BUFFER_CHUNK = 64 * 1024 * 1024;
let bufferOrgId = null;
async function bufferGql(query, variables) {
  const r = await fetch(BUFFER_GQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${envKey("BUFFER_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error(`buffer: HTTP ${r.status} ${text.slice(0, 200)}`); }
  if (j.errors?.length) throw new Error(`buffer: ${j.errors.map(e => e.message).join("; ")}`);
  if (!r.ok) throw new Error(`buffer: HTTP ${r.status}`);
  return j.data;
}
async function bufferOrganizationId() {
  if (bufferOrgId) return bufferOrgId;
  const orgs = (await bufferGql("query { account { organizations { id name } } }"))?.account?.organizations || [];
  if (!orgs.length) throw new Error("buffer: no organization on this API key");
  return (bufferOrgId = orgs[0].id);
}
// Upload a local file; returns the Buffer asset id.
async function bufferUploadFile(videoPath) {
  const orgId = await bufferOrganizationId();
  const size = fs.statSync(videoPath).size, fd = fs.openSync(videoPath, "r");
  const auth = { Authorization: `Bearer ${envKey("BUFFER_API_KEY")}`, "Tus-Resumable": "1.0.0" };
  const readChunk = offset => {
    const buf = Buffer.alloc(Math.min(BUFFER_CHUNK, size - offset));
    fs.readSync(fd, buf, 0, buf.length, offset);
    return buf;
  };
  try {
    let chunk = readChunk(0);
    let r = await fetch(BUFFER_UPLOADS, {   // create the upload, carrying the first part
      method: "POST",
      headers: { ...auth, "Content-Type": "application/offset+octet-stream", "Upload-Length": String(size),
                 "Upload-Metadata": `filename ${b64(safeFileName(videoPath))},organizationId ${b64(orgId)}` },
      body: chunk,
    });
    let body = await r.text();
    if (r.status === 429) throw Object.assign(new Error(`buffer upload rate-limited (retry after ${r.headers.get("retry-after") || "?"} s)`), { deferred: true });
    if (![200, 201, 204].includes(r.status)) throw new Error(`buffer upload: HTTP ${r.status} ${body.slice(0, 200)}`);
    const location = r.headers.get("location");
    let offset = Number(r.headers.get("upload-offset") || chunk.length);
    while (offset < size) {                 // remaining parts
      if (!location) throw new Error("buffer upload: no Location header for a multi-part upload");
      chunk = readChunk(offset);
      r = await fetch(new URL(location, BUFFER_UPLOADS).toString(), {
        method: "PATCH",
        headers: { ...auth, "Content-Type": "application/offset+octet-stream", "Upload-Offset": String(offset) },
        body: chunk,
      });
      body = await r.text();
      if (![200, 201, 204].includes(r.status)) throw new Error(`buffer upload part at ${offset}: HTTP ${r.status} ${body.slice(0, 200)}`);
      offset = Number(r.headers.get("upload-offset") || offset + chunk.length);
    }
    let asset = null; try { asset = JSON.parse(body); } catch {}
    let id = asset?.id || asset?.asset?.id;
    if (!id && location) id = decodeURIComponent(location.split("?")[0].split("/").filter(Boolean).pop());
    if (!id) throw new Error("buffer upload: no asset id in the response");
    return id;
  } finally { fs.closeSync(fd); }
}
// Wait until Buffer has processed the asset (a direct file upload is usually ready at once).
async function bufferWaitReady(assetId) {
  const orgId = await bufferOrganizationId();
  for (let i = 0, wait = 5000; i < 9; i++, wait = Math.min(wait * 2, 60000)) {
    const d = await bufferGql("query Assets($input: AssetsInput!) { assets(input: $input) { edges { node { id status } } } }",
                              { input: { organizationId: orgId, ids: [assetId] } });
    const node = d?.assets?.edges?.[0]?.node;
    if (node?.status === "ready") return;
    if (node?.status === "failed") throw new Error("buffer: asset processing failed");
    await new Promise(res => setTimeout(res, wait));
  }
  throw new Error("buffer: asset still processing after ~6 min");
}
async function sendBuffer(videoPath, title, platform, profileId) {
  if (!profileId) throw new Error(`buffer/${platform}: no profileId for this account in uploader config.json`);
  const assetId = await bufferUploadFile(videoPath);
  await bufferWaitReady(assetId);
  const res = (await bufferGql(
    "mutation CreatePost($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id status } } ... on MutationError { message } } }",
    { input: { text: title, channelId: profileId, schedulingType: "automatic", mode: "shareNow", assets: [{ video: { id: assetId } }] } }))?.createPost;
  if (!res?.post?.id) throw new Error(`buffer/${platform}: ${res?.message || res?.__typename || "no post returned"}`);
  if (res.post.status === "error") throw new Error(`buffer/${platform}: post ${res.post.id} status error`);
  return res.post.id;
}

// Zernio: the file is uploaded straight to Zernio (presign + PUT), then posted with publishNow. A single
// video posts to Instagram as a Reel.
const ZERNIO_API = "https://zernio.com/api/v1";
async function zernioJson(method, p, body) {
  const r = await fetch(ZERNIO_API + p, {
    method,
    headers: { Authorization: `Bearer ${envKey("ZERNIO_API_KEY")}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  if (r.status === 429) throw Object.assign(new Error("zernio rate-limited"), { deferred: true });
  if (!r.ok) throw new Error(`zernio ${method} ${p}: HTTP ${r.status} ${j?.error || j?.message || text.slice(0, 200)}`);
  return j;
}
async function sendZernio(videoPath, title, platform, profileId) {
  if (!profileId) throw new Error(`zernio/${platform}: no profileId for this account in uploader config.json`);
  const pre = await zernioJson("POST", "/media/presign", { filename: safeFileName(videoPath), contentType: "video/mp4", size: fs.statSync(videoPath).size });
  if (!pre?.uploadUrl || !pre?.publicUrl) throw new Error("zernio presign: no uploadUrl/publicUrl returned");
  const put = await fetch(pre.uploadUrl, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: fs.readFileSync(videoPath) });
  if (!put.ok) throw new Error(`zernio upload: HTTP ${put.status}`);
  const post = (await zernioJson("POST", "/posts", {
    content: title, mediaItems: [{ type: "video", url: pre.publicUrl }], platforms: [{ platform, accountId: profileId }], publishNow: true,
  }))?.post;
  if (!post?._id) throw new Error(`zernio/${platform}: no post id returned`);
  const pf = post.platforms?.[0] || {};
  if (post.status === "failed" || pf.status === "failed") throw new Error(`zernio/${platform}: ${pf.errorMessage || pf.error || "publish failed"}`);
  return post._id;
}

// One post to one social account. Returns the service's post id; throws on any failure.
async function sendSocial(acct, videoPath, title) {
  const notReady = serviceReadyError(acct.service);
  if (notReady) throw new Error(notReady);
  const t = require("../clipper/titles").softenWords(String(title || "clip")).replace(/\s*\(\d+\)\s*$/, "").replace(/^[\s"']+|[\s"']+$/g, "").trim() || "clip";
  if (acct.service === "buffer") return sendBuffer(videoPath, t, acct.platform, acct.profileId);
  if (acct.service === "zernio") return sendZernio(videoPath, t, acct.platform, acct.profileId);
  throw new Error(`unknown social service "${acct.service}"`);
}

// One upload pass over a clip's destinations: skips platforms already done or out of attempts,
// records each result on the sidecar (saved next to the video) and in upload.log.json.
async function upload(videoPath, sidecar) {
  const { title, description, routing, uploads, thumbnail } = sidecar;
  const channel = routing?.channel || null;
  const destinations = resolveDestinations(routing);
  const filename = path.basename(videoPath);
  console.log(`[uploader] "${title}" [${destinations.map(platformName).join(", ")}]`);

  for (const dest of destinations) {
    const name = platformName(dest);
    if (!name) continue;
    const state = uploads[name] || (uploads[name] = { status: "pending", attempts: 0, lastError: null, videoId: null });
    if (state.status === "success") { console.log(`  [${name}] already uploaded - skipping`); continue; }
    if ((state.attempts || 0) >= MAX_ATTEMPTS) { console.log(`  [${name}] gave up after ${state.attempts} attempts - skipping`); continue; }

    const base = { platform: name, service: dest.service, login: dest.login || dest.profileId || null, filename, title };
    try {
      const id = await dispatch(dest, videoPath, title, description, thumbnail, channel);
      Object.assign(state, { status: "success", videoId: id, service: dest.service });
      writeLog({ status: "success", ...base, uploadId: id });
      console.log(`  [${name}] done`);
    } catch (err) {
      if (err?.deferred) {   // quota not available now: hold WITHOUT burning an attempt
        Object.assign(state, { status: "deferred", lastError: err.message, service: dest.service });
        writeLog({ status: "deferred", ...base, note: err.message });
        console.warn(`  [${name}] deferred (attempt not spent): ${err.message}`);
      } else {
        Object.assign(state, { status: "failed", attempts: state.attempts + 1, lastError: err.message, service: dest.service });
        writeLog({ status: "failure", ...base, error: err.message, attempt: state.attempts });
        console.error(`  [${name}] failed (attempt ${state.attempts}/${MAX_ATTEMPTS}): ${err.message}`);
      }
    }
  }

  const metaPath = videoPath.replace(".mp4", ".json");
  if (fs.existsSync(metaPath)) {
    sidecar.uploads = uploads;
    writeJson(metaPath, sidecar);
  }
  console.log(`[uploader] Pass done for: "${title}"${isClipComplete(sidecar) ? " (complete)" : " (will retry remaining)"}`);
}

// ── 4. synced socials ─────────────────────────────────────────────────────────
// When a brand's YouTube lane posts a clip, the SAME clip is offered to every social account that
// covers that brand. An account takes it only if it is under today's cap; there are no independent
// social schedules. DRY RUN (default): only LOGS what would post, never calls Buffer or Zernio,
// never writes to the sidecar, and counts in state/social-<acct>.dryrun.json so the real ramp
// clock (state/social-<acct>.json) does not start until the socials go live. LIVE (dryRun false, and
// the service enabled in config.services): posts through sendSocial and records the result in the
// sidecar (sidecar.social). Ramp per account: startCeiling -> dailyMax over `days` (config.social.ramps).
const SOC          = config.social || {};
const DRY_RUN      = SOC.dryRun !== false;
const SOCIAL_STATE = process.env.SOCIAL_STATE_DIR || STATE;
const SOC_GAP_MS   = (SOC.minGapMinutes ?? 40) * MIN;   // never two posts on one account closer than this
const DEFAULT_RAMP = { startCeiling: 1, dailyMax: 1, days: 21 };

// config.social.accounts: { service, platform, channels[], profileId, ramp }: it takes clips from
// every YouTube account of those channels (or only those in accounts[], if given). ramp falls back
// to config.social.ramps[platform].
function accounts() {
  const feeds = a => Object.values(config.brands).filter(b => a.accounts?.length ? a.accounts.includes(b.name) : (a.channels || []).includes(b.channel)).map(b => b.name);
  return Object.entries(SOC.accounts || {}).filter(([, a]) => a.enabled !== false).map(([id, a]) => ({ id, ...a, brands: feeds(a), ramp: a.ramp || SOC.ramps?.[a.platform] || DEFAULT_RAMP }));
}
function accountsForBrand(brand) {
  return accounts().filter(a => Array.isArray(a.brands) && a.brands.includes(brand));
}
// Per-account state: { rampStart, day: { date, cap, posted, lastPostAt } }.
const socialStatePath = acct => path.join(SOCIAL_STATE, `social-${acct.id}${DRY_RUN ? ".dryrun" : ""}.json`);
function socialToday(acct) {
  const s = readJson(socialStatePath(acct), {}), today = dayKey();
  s.rampStart = s.rampStart || today;
  if (s.day?.date !== today) {
    const r = acct.ramp;
    s.day = { date: today, cap: rampCap(s.rampStart, r.startCeiling ?? 1, r.dailyMax ?? 1, r.days || 21), posted: 0 };
  }
  return s;
}
// YouTube clips still to come today from the brands feeding this account, INCLUDING the one offered
// now (the hook runs before the scheduler counts it). null when no lane state exists yet.
function offersLeft(acct) {
  const today = dayKey();
  let n = 0, seen = false;
  for (const b of acct.brands || []) {
    const day = readJson(cadencePath(b), {})?.day;
    if (day && day.date === today) { n += Math.max(0, day.target - day.posted); seen = true; }
  }
  return seen ? n : null;
}
// Why this account passes on the clip, or null to take it. When more clips are coming today than
// the account has room for, each offer is taken with chance (room / offers), which spreads the
// picks across the day. One-brand accounts take every clip.
function skipReason(acct, { posted, cap, lastPostAt }) {
  if (posted >= cap) return `today ${posted}/${cap} full`;
  const sinceLast = Date.now() - lastPostAt;
  if (lastPostAt && sinceLast < SOC_GAP_MS) return `last post ${Math.round(sinceLast / 60000)} min ago`;
  const room = cap - posted, offers = offersLeft(acct);
  if (offers && room < offers && Math.random() >= room / offers) return `spreading: room ${room}, ${offers} clip(s) still coming today`;
  return null;
}
// Called right after a clip's YouTube upload succeeds (once per clip).
async function onYouTubePosted(brand, clip) {
  const title = clip.sidecar?.title || path.basename(clip.videoPath || "clip");
  for (const acct of accountsForBrand(brand)) {
    const tag = `[social:${acct.id}]`;
    const s = socialToday(acct);
    const skip = skipReason(acct, s.day);
    if (skip) {
      console.log(`${tag} skip "${title}" (from ${brand}) - ${skip}`);
      writeJson(socialStatePath(acct), s);
      continue;
    }
    if (DRY_RUN) {
      s.day.posted += 1;
      s.day.lastPostAt = Date.now();
      writeJson(socialStatePath(acct), s);
      console.log(`${tag} DRY RUN - would post "${title}" (from ${brand}) to ${acct.service}/${acct.platform} (today ${s.day.posted}/${s.day.cap}, ramp day ${ageInDays(s.rampStart)})`);
      continue;
    }
    // LIVE: post, and record the result in the sidecar under sidecar.social[<acct>] (not sidecar.uploads,
    // so YouTube's completeness logic is unchanged; qc.postStatus reads it before deleting anything).
    // A failure uses no cap, is not retried for this clip, and sends a throttled alert.
    const sc = clip.sidecar || (clip.sidecar = {});
    sc.social = sc.social || {};
    if (sc.social[acct.id]?.status === "success") continue;
    try {
      const id = await sendSocial(acct, clip.videoPath, title);
      sc.social[acct.id] = { status: "success", service: acct.service, platform: acct.platform, postId: id, at: new Date().toISOString() };
      s.day.posted += 1;
      s.day.lastPostAt = Date.now();
      writeJson(socialStatePath(acct), s);
      console.log(`${tag} posted "${title}" (from ${brand}) to ${acct.service}/${acct.platform} - id ${id} (today ${s.day.posted}/${s.day.cap}, ramp day ${ageInDays(s.rampStart)})`);
    } catch (e) {
      sc.social[acct.id] = { status: "failed", service: acct.service, platform: acct.platform, error: e.message, at: new Date().toISOString() };
      writeJson(socialStatePath(acct), s);
      console.error(`${tag} FAILED "${title}" (from ${brand}): ${e.message}`);
      notify.failureThrottled(`social-${acct.id}`, `${acct.id} post failed: ${e.message}`, 60).catch(() => {});
    }
    try { if (clip.metaPath && fs.existsSync(clip.metaPath)) writeJson(clip.metaPath, sc); } catch {}
  }
}

// ── 5. shorts scheduler ───────────────────────────────────────────────────────
// ONE fully independent cadence loop per BRAND: its own queue (<channelOutputDir>/<brand>/upload-queue),
// daily target, ramp clock, timer and counts. Brands share only the code and the config RULES.
const SCHED = config.scheduler || {};
// Global fallback rules; every number can be overridden per brand via its entry under channels.<id>.accounts.
const DEF = {
  minIntervalMinutes:  SCHED.minIntervalMinutes  ?? 45,
  maxIntervalMinutes:  SCHED.maxIntervalMinutes  ?? 90,
  activeStartHour:     SCHED.activeStartHour     ?? 9,    // 9 AM
  activeEndHour:       SCHED.activeEndHour       ?? 21,   // 9 PM
  dailyMin:            SCHED.dailyMin            ?? 1,
  dailyMax:            SCHED.dailyMax            ?? 4,
  slotMinGapMinutes:   SCHED.slotMinGapMinutes   ?? 40,   // never two posts closer than this
  slotRetryMinMinutes: SCHED.slotRetryMinMinutes ?? 20,   // nothing posted (hold / empty / failed) -> retry in 20-40 min
  slotRetryMaxMinutes: SCHED.slotRetryMaxMinutes ?? 40,
};
// Per-CLASS ramp: a brand's `class` ("aged" | "new") picks how many days it takes to climb from
// startCeiling to the brand's dailyMax. rampStart is recorded per lane on its first run (hand-edit
// it to backdate a brand that already has real posting history).
const RAMP_ENABLED  = SCHED.rampEnabled ?? true;
const RAMP_PROFILES = SCHED.rampProfiles || { aged: { days: 6, startCeiling: 1 }, new: { days: 18, startCeiling: 1 } };
const rampFor = cls => RAMP_PROFILES[cls] || RAMP_PROFILES.new || { days: 18, startCeiling: 1 };

function makeLane(slug) {
  const b = config.brands?.[slug] || {};
  return { name: slug, channel: b.channel, cls: b.class || "new", overrides: b.overrides || {}, queueDir: path.join(channelOutputDir(b.channel), slug, "upload-queue"), cadencePath: cadencePath(slug) };
}
// Effective per-lane numbers: brand override first, else the global default.
function laneCfg(lane) {
  const pick = k => lane.overrides[k] ?? DEF[k];
  return {
    minIntervalMs: pick("minIntervalMinutes") * MIN,
    maxIntervalMs: pick("maxIntervalMinutes") * MIN,
    activeStart:   pick("activeStartHour"),
    activeEnd:     pick("activeEndHour"),
    dailyMin:      pick("dailyMin"),
    dailyMax:      pick("dailyMax"),
    minGapMs:      pick("slotMinGapMinutes")   * MIN,
    retryMinMs:    pick("slotRetryMinMinutes") * MIN,
    retryMaxMs:    pick("slotRetryMaxMinutes") * MIN,
  };
}
const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
const toMin   = ms => Math.round(ms / MIN);
const hours   = ms => (ms / 1000 / 60 / 60).toFixed(1);

// Today's window as [startMs, endMs]. activeStart === activeEnd means 24h.
function windowBounds(lc, now = new Date()) {
  const s = new Date(now); s.setHours(lc.activeStart, 0, 0, 0);
  const e = new Date(now); e.setHours(lc.activeEnd, 0, 0, 0);
  if (lc.activeStart === lc.activeEnd) { s.setHours(0, 0, 0, 0); e.setHours(24, 0, 0, 0); }
  else if (lc.activeStart > lc.activeEnd) {            // overnight window
    if (now.getHours() < lc.activeEnd) s.setDate(s.getDate() - 1); else e.setDate(e.getDate() + 1);
  }
  return [s.getTime(), e.getTime()];
}
// `count` post times for the rest of today's window: split what's left into equal sections and drop
// one post at a random point inside each (15-85% of the section), so posts cover the whole day.
function planSlots(lc, count, nowMs = Date.now()) {
  const [ws, we] = windowBounds(lc, new Date(nowMs));
  const from = Math.max(nowMs, ws), span = we - from;
  if (count <= 0 || span <= 0) return [];
  const seg = span / count;
  return Array.from({ length: count }, (_, i) => Math.round(from + seg * (i + 0.15 + 0.7 * Math.random())));
}

// Lane cadence state: { rampStart, day: { date, ceiling, target, posted, slots, lastPostAt } }.
// `day` resets at local midnight with a fresh random target under the current ramp ceiling.
function loadToday(lane) {
  const lc = laneCfg(lane);
  const today = dayKey();
  const state = readJson(lane.cadencePath, null) || {};
  let changed = false;
  if (!state.rampStart) { state.rampStart = today; changed = true; }
  if (state.day?.date !== today) {
    const rp = rampFor(lane.cls);
    const ceiling = RAMP_ENABLED ? rampCap(state.rampStart, rp.startCeiling ?? 1, lc.dailyMax, rp.days ?? 18) : lc.dailyMax;
    const lo = Math.min(lc.dailyMin, ceiling);
    state.day = { date: today, ceiling, target: randInt(lo, Math.max(lo, ceiling)), posted: 0 };
    state.day.slots = planSlots(lc, state.day.target);
    changed = true;
    console.log(`[scheduler:${lane.name}] New day - target ${state.day.target} post(s) (${lane.cls} ramp ceiling ${ceiling}, lane age ${ageInDays(state.rampStart)}d) at ${state.day.slots.map(hhmm).join(", ") || "(window closed)"}`);
  }
  if (!Array.isArray(state.day.slots)) {   // day started by an older version: plan the rest now
    state.day.slots = Array(state.day.posted).fill(0).concat(planSlots(lc, Math.max(0, state.day.target - state.day.posted)));
    changed = true;
  }
  if (changed) writeJson(lane.cadencePath, state);
  return state;
}

// Queued clips (mp4 + sidecar), newest capture first: the OBS stamp in the source filename, else
// the file's mtime. Old backlog posts only when nothing newer is queued.
function getQueuedClips(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith(".mp4"))
    .map(f => ({ videoPath: path.join(dir, f), metaPath: path.join(dir, f.replace(".mp4", ".json")) }))
    .filter(c => fs.existsSync(c.metaPath))
    .map(c => {
      const sidecar = JSON.parse(fs.readFileSync(c.metaPath, "utf8"));
      const mtime = fs.statSync(c.videoPath).mtimeMs;
      return { ...c, sidecar, mtime, date: qc.parseClipTs(sidecar?.source?.filename) ?? mtime };
    })
    .sort((a, b) => b.date - a.date);
}
const getPendingClips = dir => getQueuedClips(dir).filter(c => !isClipComplete(c.sidecar));

// Start-up: a clip's owner is its sidecar's routing.brand. Move any clip sitting in another brand's
// queue to its owner's, so a loop never drains another brand's clip. No brand / unknown -> left put.
function reconcileQueues(lanes) {
  const byName = new Map(lanes.map(l => [l.name, l]));
  for (const lane of lanes) {
    let files = [];
    try { files = fs.readdirSync(lane.queueDir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".mp4")) continue;
      const metaPath = path.join(lane.queueDir, f.replace(".mp4", ".json"));
      const sidecar = fs.existsSync(metaPath) ? readJson(metaPath, null) : null;
      const owner = sidecar?.routing?.brand;
      if (!owner || owner === lane.name || !byName.has(owner)) continue;
      const target = byName.get(owner);
      const destMp4 = path.join(target.queueDir, f);
      if (fs.existsSync(destMp4)) { console.warn(`[scheduler] Skip migrating "${f}" -> ${owner} (name already exists there)`); continue; }
      try {
        fs.mkdirSync(target.queueDir, { recursive: true });
        fs.renameSync(path.join(lane.queueDir, f), destMp4);
        fs.renameSync(metaPath, path.join(target.queueDir, path.basename(metaPath)));
        console.log(`[scheduler] Reconciled queued clip "${sidecar.title || f}" from ${lane.name} -> ${owner}`);
      } catch (e) {
        console.error(`[scheduler] Could not reconcile "${f}" -> ${owner}: ${e.message}`);
      }
    }
  }
}

const ytPosted = sidecar => sidecar.uploads?.youtube?.status === "success";

function startLane(lane) {
  const lc = laneCfg(lane);
  const tag = `[scheduler:${lane.name}]`;
  const win = `${lc.activeStart}:00-${lc.activeEnd}:00`;
  fs.mkdirSync(lane.queueDir, { recursive: true });
  const pending = getPendingClips(lane.queueDir);
  if (pending.length > 0) console.log(`${tag} ${pending.length} pending clip(s) from previous session in queue`);
  const t0 = loadToday(lane);
  console.log(`${tag} Loop started - randomized slots (min gap ${toMin(lc.minGapMs)}min), window ${win}, today ${t0.day.posted}/${t0.day.target} (${lane.cls} ramp ${RAMP_ENABLED ? rampFor(lane.cls).days + "d" : "off"}, lane age ${ageInDays(t0.rampStart)}d)`);
  const later = (ms, why) => { if (why) console.log(`${tag} ${why}`); setTimeout(tick, ms); };

  async function tick() {
    // Guards: inside the window, under today's target, and at/after the next slot + minimum gap.
    if (!inWindow(lc.activeStart, lc.activeEnd)) {
      const ms = msUntilHour(lc.activeStart);
      return later(ms, `Outside posting window (${win}) - resuming in ${hours(ms)}h`);
    }
    const state = loadToday(lane);
    const day = state.day;
    if (day.posted >= day.target) {
      const ms = msUntilHour(0) + 1000;
      return later(ms, `Daily target of ${day.target} reached - resuming tomorrow in ${hours(ms)}h`);
    }
    const dueAt = Math.max(day.slots[day.posted] || 0, (day.lastPostAt || 0) + lc.minGapMs);
    if (Date.now() < dueAt - 1000) return later(dueAt - Date.now(), `Next post (${day.posted + 1}/${day.target}) at ${hhmm(dueAt)}`);

    let postedThisTick = false;
    const pending = getPendingClips(lane.queueDir);
    // The newest clip that is ready: one still waiting for its voice check stays in the queue.
    let next = null, verdict = null;
    for (const c of pending) {
      verdict = gateClip(c, "short",
        () => console.log(`${tag} Deleted duplicate "${c.sidecar.title}" — source already posted (no slot used)`),
        f => console.log(`${tag} Held "${c.sidecar.title}" — ${f.reason} (-> _review, no slot used)`));
      if (verdict !== "skip") { next = c; break; }
    }
    if (!pending.length) {
      console.log(`${tag} No pending clips - checking again later`);
    } else if (!next) {
      console.log(`${tag} ${pending.length} pending, none ready yet (voice check / retry) - checking again later`);
    } else if (verdict === "post") {
      const { videoPath, metaPath, sidecar } = next;
      console.log(`\n${tag} Uploading: "${sidecar.title}" (${pending.length - 1} pending after this)`);
      try {
        const ytBefore = ytPosted(sidecar);
        await upload(videoPath, sidecar);
        // Synced socials: offer the clip to this brand's social accounts the moment YouTube posts it.
        if (!ytBefore && ytPosted(sidecar)) {
          // The accounts this clip is meant for: its video + source are kept until each has it (qc.postStatus).
          // Dry run posts nowhere, so none.
          sidecar.socialTargets = DRY_RUN ? [] : accountsForBrand(lane.name).map(a => a.id);
          // Saved now: archivePosted moves the sidecar FILE, and the 15-min sweep decides from it.
          try { writeJson(metaPath, sidecar); } catch (e) { console.error(`${tag} could not save social targets: ${e.message}`); }
          try { await onYouTubePosted(lane.name, next); }
          catch (e) { console.error(`${tag} social hook failed: ${e.message}`); }
        }
        // Count toward the daily target the FIRST time a clip posts anywhere, exactly once.
        if (!sidecar.countedTowardCap && clipPosted(sidecar)) {
          sidecar.countedTowardCap = true;
          try {
            writeJson(metaPath, sidecar);
            day.posted += 1;
            day.lastPostAt = Date.now();
            writeJson(lane.cadencePath, state);
            postedThisTick = true;
            console.log(`${tag} Counted toward daily target (${day.posted}/${day.target} today)`);
          } catch (e) {
            sidecar.countedTowardCap = false;
            console.error(`${tag} Could not persist count for "${sidecar.title}": ${e.message}`);
          }
        }
        if (!isClipComplete(sidecar)) {
          console.log(`${tag} Upload pass done — will retry remaining next slot`);
        } else if (clipPosted(sidecar)) {
          // Posted: record the source and archive the output out of the live queue. archivePosted deletes
          // the video + source only once every platform it is meant for has it.
          recordPosted(sidecar, lane.name, lane.channel);
          qc.archivePosted({ videoPath, metaPath, sidecar });
          console.log(`${tag} Posted + archived`);
        } else {
          // All retries exhausted, landed nowhere -> not a hold: reset and retry from tomorrow.
          const when = qc.deferUpload({ metaPath, sidecar });
          console.log(`${tag} All attempts failed - retrying after ${when}`);
        }
      } catch (err) {
        console.error(`${tag} Upload failed: ${err.message}`);
      }
    }
    // Posted -> straight on to waiting for the next slot. Nothing posted -> retry in 20-40 min.
    if (postedThisTick) return later(1000);
    const retryMs = randInt(lc.retryMinMs, lc.retryMaxMs);
    later(retryMs, `Nothing posted this slot - retrying in ${toMin(retryMs)} min`);
  }
  tick();
}

function startScheduler() {
  fs.mkdirSync(STATE, { recursive: true });
  const lanes = Object.keys(config.brands || {}).map(makeLane);
  reconcileQueues(lanes);
  console.log(`[scheduler] Starting ${lanes.length} independent brand loop(s): ${lanes.map(l => l.name).join(", ")}`);
  // Small staggered start so lanes don't post + write state at the exact same instant.
  lanes.forEach((lane, i) => setTimeout(() => startLane(lane), i * 4000 + Math.floor(Math.random() * 3000)));
}

// ── 6. long-form lane ─────────────────────────────────────────────────────────
// The editor (clipper\longform.js) writes each finished cut + sidecar into
// <longform.outputDir>/<channel>/<brand>/ and marks the source VOD "ready". Per channel, this lane:
//   - picks the newest READY sidecar (status "review" and held clips are skipped)
//   - runs the QC gate, posts at most longform.maxPerDay per channel per day (default 1), inside
//     the scheduler's active window
//   - on success records the posted source, marks the VOD "done" and deletes the cut + recycles the
//     source VOD (+ transcripts) via qc.prunePosted; all attempts spent -> retries the next
//     day; a failed gate -> longform/<channel>/_review
const LF          = config.longform || {};
const LF_OUT      = LF.outputDir || path.join(require("os").homedir(), "Videos/FullVideos");
const LF_WATCH    = LF.watchPath || "";
const LF_MAX      = posNum(LF.maxPerDay, 1);
const LF_CHECK_MS = posNum(LF.checkIntervalMinutes, 15) * MIN;
const LF_POSTS    = path.join(STATE, "longform-posts.json");
const lfLog  = m => console.log(`[longform-lane] ${m}`);
const lfWarn = m => console.warn(`[longform-lane] ${m}`);

// Today's per-channel counts; a file from an earlier day starts fresh.
function todaysPosts() {
  const j = readJson(LF_POSTS, {}), today = dayKey();
  return j.date === today ? { ...j, byBrand: j.byBrand || {} } : { date: today, byBrand: {} };
}
const postsToday = brand => todaysPosts().byBrand[brand] || 0;
function recordPost(brand) {
  const j = todaysPosts();
  j.byBrand[brand] = (j.byBrand[brand] || 0) + 1;
  writeJson(LF_POSTS, j);
}

// The source VOD's marker (written by the editor). Older sidecars carry no source: find the marker
// whose output is this cut.
function markerFor(sidecar, mp4) {
  const src = sidecar.source?.filePath;
  if (src) return String(src).replace(/\.mp4$/i, ".longform.json");
  if (!LF_WATCH || !fs.existsSync(LF_WATCH)) return null;
  for (const f of fs.readdirSync(LF_WATCH)) {
    if (!f.endsWith(".longform.json")) continue;
    const m = readJson(path.join(LF_WATCH, f), null);
    if (m && m.output && path.resolve(m.output) === path.resolve(mp4)) return path.join(LF_WATCH, f);
  }
  return null;
}
function setMarker(marker, patch) {
  if (marker) writeJson(marker, { ...readJson(marker, {}), ...patch, at: new Date().toISOString() });
}

// Ready cuts for one channel, newest first.
function readyCuts(channel, brand) {
  const dir = path.join(LF_OUT, channel, brand);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.toLowerCase().endsWith(".json")) continue;
    const metaPath = path.join(dir, f);
    const videoPath = metaPath.replace(/\.json$/i, ".mp4");
    if (!fs.existsSync(videoPath)) continue;
    const s = readJson(metaPath, null);
    if (!s || !s.routing || s.qc || s.status === "review" || clipPosted(s) || isClipComplete(s)) continue;
    out.push({ videoPath, metaPath, sidecar: s, ts: qc.parseClipTs(s.source?.filename || "") ?? fs.statSync(videoPath).mtimeMs });
  }
  return out.sort((a, b) => b.ts - a.ts);
}

async function passBrand(brand, channel) {
  if (postsToday(brand) >= LF_MAX) return;
  for (const cut of readyCuts(channel, brand)) {
    const { videoPath, metaPath, sidecar } = cut;
    const marker = markerFor(sidecar, videoPath);
    const verdict = gateClip(cut, "longform",
      f => { setMarker(marker, { status: "duplicate", reason: f.reason }); lfWarn(`Deleted duplicate "${sidecar.title}" - ${f.reason}.`); },
      f => { setMarker(marker, { status: "held", reason: f.reason }); lfWarn(`Held "${sidecar.title}" - ${f.reason} (-> _review).`); });
    if (verdict !== "post") continue;   // not ready yet / deleted / held: try the next cut for this channel
    lfLog(`Uploading "${sidecar.title}" -> ${brand}.`);
    try { await upload(videoPath, sidecar); } catch (e) { lfWarn(`Upload error: ${e.message}`); }
    if (clipPosted(sidecar)) {
      recordPost(brand);
      recordPosted(sidecar, brand, channel);
      setMarker(marker, { status: "done", brand, processedAt: new Date().toISOString() });
      lfLog(`Posted "${sidecar.title}" -> ${brand}.`);
      qc.prunePosted(videoPath, sidecar);   // YouTube only: posted = on every platform -> cut + source deleted
    } else if (isClipComplete(sidecar)) {
      const when = qc.deferUpload({ metaPath, sidecar });
      lfWarn(`"${sidecar.title}" - all upload attempts failed; retrying after ${when}.`);
    } else {
      lfLog(`"${sidecar.title}" not posted yet - retrying next pass.`);
    }
    return;   // one upload attempt per channel per pass
  }
}

let lfRunning = false;
async function longformPass() {
  if (lfRunning || !inWindow(DEF.activeStartHour, DEF.activeEndHour)) return;
  lfRunning = true;
  try {
    for (const [brand, b] of Object.entries(config.brands || {})) if (b && b.channel) await passBrand(brand, b.channel);
  } catch (e) { lfWarn(`Pass failed: ${e.message}`); }
  finally { lfRunning = false; }
}
function startLongformLane() {
  lfLog(`Started - ${LF_OUT}, max ${LF_MAX}/channel/day, window ${DEF.activeStartHour}:00-${DEF.activeEndHour}:00, every ${LF_CHECK_MS / 60000}m.`);
  longformPass();
  setInterval(longformPass, LF_CHECK_MS);
}

// ── 7. start ──────────────────────────────────────────────────────────────────
// Logs a QC task's count when non-zero; errors are silent.
function logCount(task, message) {
  task.then(n => { if (n) console.log(message(n)); }).catch(() => {});
}
// For the voice checker: each channel's queued shorts and READY long-forms, in posting order.
function voiceQueues() {
  return Object.entries(config.brands || {}).filter(([, b]) => b && b.channel)
    .map(([slug, b]) => ({ shorts: getPendingClips(makeLane(slug).queueDir), longs: readyCuts(b.channel, slug) }));
}
function start() {
  console.log("poster starting...");
  startScheduler();      // shorts: one cadence loop per channel
  startLongformLane();   // long-form: READY cuts from the editor, max N per channel per day
  require("./voicecheck").startVoiceChecker(voiceQueues);   // listens to the next clips of every queue for your real voice
  // Held clips are never auto-released. At start and every 15 min, anything the editor parks in
  // <channel>/QC-hold is moved to _review, so all holds wait in one place.
  const sweepHolds = () => logCount(Promise.resolve().then(() => qc.sweepQcHoldToReview()), n => `[qc] moved ${n} clip(s) from QC-hold to _review`);
  sweepHolds();
  setInterval(sweepHolds, 15 * MIN);
  // Posted clips that are now on every platform they're meant for (or were locked at post time): delete.
  setInterval(() => logCount(Promise.resolve().then(() => qc.sweepPosted()), n => `[prune] sweep deleted ${n} posted clip(s)`), 15 * MIN);
  // Daily QC digest (~9 AM local): one batched message covering everything held since the last send.
  (function scheduleDigest() {
    setTimeout(() => {
      logCount(qc.flushDigest(), n => `[qc] daily digest sent (${n} held)`);
      scheduleDigest();
    }, msUntilHour(9));
  })();
}

if (require.main === module) start();

module.exports = {
  config, tokenPath, upload, isClipComplete, clipPosted, isQuotaError, MAX_ATTEMPTS,
  accounts, accountsForBrand, DRY_RUN, sendSocial, onYouTubePosted,
  startScheduler, getPendingClips, startLongformLane, readyCuts, postsToday,
};
