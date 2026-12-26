// qc.js — quality control for both sides of the pipeline (editor + poster). One file, one set of
// QC-hold / _posted folders, one daily digest.
//
// Editor side (clipper, longform):
//   - processed-replays ledger + proximity dedup: the same replay is never cut twice
//   - markHeld: a finished cut that must not post goes to <channel>/QC-hold (the poster moves it to _review)
// Poster side (scheduler, long-form lane):
//   - gate(): pre-flight checks before posting
//       no YouTube token for the brand   (skip: left in the queue, posts once you auth)
//       failed upload waiting for its retry (skip until the next day, see deferUpload)
//       source already posted before     (deleted: durable cross-run dupe guard)
//       long-form below the length floor (held)
//       voice gate                       (listening check: not checked yet = skip; voice heard = held)
//   - holdClip(): a clip that fails a gate goes to _review and is never retried or auto-released
//     (shorts: <channel>/_review, long-form: <longform>/<channel>/_review)
//   - sweepQcHoldToReview(): moves what the editor parked in <channel>/QC-hold into _review
//   - archivePosted / discardDuplicate / clearPostedSource after a post; postStatus + prunePosted delete a
//     posted clip (video + source) only once it is on every platform it is meant for
// Holds are reported in ONE daily Telegram digest (the poster sends it at 9 AM; long-form also flushes).
//
// State: processed-replays lives with the editor (clipper\state); the posted-sources ledger, the
// YouTube logins and the digest live with the poster (uploader\state, the sibling folder).
//
// CLI:  node qc.js sweep | digest | reprocess <vod> | seed-processed | posted (dry run, deletes nothing)
const fs   = require("fs");
const path = require("path");
const config = require("./config");
const { notify, readJson, writeJson } = require("./common");

const UPLOADER_DIR   = path.join(__dirname, "..", "uploader");
const EDITOR_STATE   = path.join(__dirname, "state");
const POSTER_STATE   = path.join(UPLOADER_DIR, "state");
const PROCESSED_PATH = path.join(EDITOR_STATE, "processed-replays.json");
const LEDGER_PATH    = path.join(POSTER_STATE, "posted-sources.json");
const DIGEST_PATH    = path.join(POSTER_STATE, "qc-digest.json");
const APPROVED_PATH  = path.join(UPLOADER_DIR, "voice-approved.json");
const tokenPath      = (login) => path.join(POSTER_STATE, `google-tokens-${login}.json`);

const ensureDir = d => fs.mkdirSync(d, { recursive: true });
const toJson    = p => p.replace(/\.mp4$/i, ".json");
const lowerKey  = name => (name ? String(name).trim().toLowerCase() : null);
const nowIso    = () => new Date().toISOString();
const channelOf   = sidecar => sidecar?.routing?.channel || Object.keys(config.channels)[0];

function channelOutputDir(channel) { return config.channels?.[channel]?.outputDir || config.outputDir; }
function heldDir(channel)   { return path.join(channelOutputDir(channel), "QC-hold"); }
function reviewDir(channel, kind) {
  const lf = config.longform?.outputDir;
  return kind === "longform" && lf ? path.join(lf, channel, "_review") : path.join(channelOutputDir(channel), "_review");
}
function postedDir(channel) { return path.join(channelOutputDir(channel), "_posted"); }
function brandQueue(channel, brand) { return path.join(channelOutputDir(channel), brand, "upload-queue"); }
function hasToken(login) { return !!login && fs.existsSync(tokenPath(login)); }

// Capture time from an OBS-style name ("Replay 2026-09-12 14-30-05" or "2026-09-12 14-30-05"), epoch ms or null.
function parseClipTs(name) {
  const m = String(name || "").match(/(\d{4})-(\d{2})-(\d{2})[ _T]+(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(t) ? t : null;
}

// ── editor: processed-replays ledger ─────────────────────────────────────────
// Keyed on the replay basename (OBS names replays by timestamp, so copies in any folder share it).
// Checked BEFORE processing, so the same replay is never cut twice. posted-sources is the backstop.
function isSourceProcessed(name) {
  const k = lowerKey(name);
  return k ? !!readJson(PROCESSED_PATH, {})[k] : false;
}
function recordSourceProcessed(name, info) {
  const k = lowerKey(name);
  if (!k) return;
  const led = readJson(PROCESSED_PATH, {});
  if (!led[k]) led[k] = { ...info, ts: parseClipTs(name), at: nowIso() };
  writeJson(PROCESSED_PATH, led);
}
function dedupWindowMs() {
  const n = Number(config.dedup?.windowSeconds);
  return (Number.isFinite(n) && n > 0 ? n : 10) * 1000;
}
// Already-processed clips captured within the dedup window of this one (a double-triggered replay
// under a different timestamp). Each match: { key, filename, ts, deltaSec }. Never matches itself.
function nearDuplicates(name) {
  const ts = parseClipTs(name);
  if (ts == null) return [];
  const self = lowerKey(name), win = dedupWindowMs();
  const out = [];
  for (const [k, e] of Object.entries(readJson(PROCESSED_PATH, {}))) {
    if (k === self || typeof e?.ts !== "number") continue;
    const delta = Math.abs(e.ts - ts);
    if (delta <= win) out.push({ key: k, filename: e.filename || k, ts: e.ts, deltaSec: Math.round(delta / 1000) });
  }
  return out;
}
// Drop a source from the processed ledger (its output was replaced by a later near-duplicate).
function forgetSource(name) {
  const k = lowerKey(name);
  if (!k) return;
  const led = readJson(PROCESSED_PATH, {});
  if (led[k]) { delete led[k]; writeJson(PROCESSED_PATH, led); }
}

// ── poster: posted-sources ledger (durable cross-run duplicate guard) ────────
// Keyed on the source replay basename, so a twin processed later still can't reach a second
// brand. Recorded only on a successful post.
const sourceKey = sidecar => lowerKey(sidecar?.source?.filename);
function isSourcePosted(key) { return !!key && !!readJson(LEDGER_PATH, {})[key]; }
function recordPostedSource(key, info) {
  if (!key) return;
  const led = readJson(LEDGER_PATH, {});
  if (!led[key]) led[key] = { ...info, at: nowIso() };
  writeJson(LEDGER_PATH, led);
}

// ── Recycle Bin ──────────────────────────────────────────────────────────────
// Send a file to the Recycle Bin (recoverable). True on success.
function recycleToBin(filePath) {
  try {
    const esc = String(filePath).replace(/'/g, "''");
    require("child_process").execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${esc}','OnlyErrorDialogs','SendToRecycleBin')`],
      { stdio: "ignore" });
    return true;
  } catch { return false; }
}
// After a confirmed post: recycle the raw source + its .srt/.txt/.words.json. Returns the count.
function clearPostedSource(sourceFilePath) {
  if (!sourceFilePath) return 0;
  const norm = path.normalize(String(sourceFilePath));
  const base = norm.replace(/\.mp4$/i, "");
  let n = 0;
  for (const p of [norm, base + ".srt", base + ".txt", base + ".words.json"]) {
    try { if (fs.existsSync(p) && recycleToBin(p)) n++; } catch {}
  }
  return n;
}

// ── voice gate (listening check, see uploader\voicecheck.js) ────────────────────
// Files you approved by name although they fail the strict rule: uploader\voice-approved.json (git-ignored),
// a list of { "source": "<replay or VOD file name, as in the sidecar>", "size": <exact bytes of the finished video> }.
// The file must match both, and must still have been listened to (an errored check is not let through).
// A missing or broken list approves nothing.
function ownerApproved(sidecar, videoPath) {
  const list = readJson(APPROVED_PATH, []), key = sourceKey(sidecar);
  if (!key || !videoPath || !Array.isArray(list) || sidecar.voiceCheck?.error) return false;
  let size; try { size = fs.statSync(videoPath).size; } catch { return false; }
  return list.some(a => a && lowerKey(a.source) === key && a.size === size);
}
// The poster's voice checker listens to each clip for your real voice and stores the result in the
// sidecar. Not listened to yet -> { skip: true }: left where it is, tried again later. Voice heard (or the
// check failed 3 times) -> held, unless the file is on the approved list. "voiceOk" in a sidecar is ignored.
// Loaded on first use, so the editor (which never gates) doesn't need the uploader folder.
function voiceFailure(sidecar, videoPath) {
  const voicecheck = require(path.join(UPLOADER_DIR, "voicecheck"));
  const st = voicecheck.status(sidecar, videoPath);
  if (st === "pass") return null;
  if (st === "pending") return { code: "voice-pending", reason: "voice check not done yet", skip: true };
  if (ownerApproved(sidecar, videoPath)) return null;
  return { code: "voice", reason: voicecheck.failReason(sidecar), fixable: false };
}

// ── short length (every short must be LONGER than 8 s) ───────────────────────────
// One rule for the editor (clipper.js: checked after the encode) and the poster (checked again in the
// gate, so a short queued before the rule or approved from _review still can't post). config.minShortSeconds overrides the 8.
const MIN_SHORT_SEC = Number(config.minShortSeconds) > 0 ? Number(config.minShortSeconds) : 8;
// null = long enough. Otherwise the hold reason. Unmeasurable (null) counts as too short.
function shortLengthProblem(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec)) return "length could not be measured";
  return sec > MIN_SHORT_SEC ? null : `too short: ${sec.toFixed(2)} s (must be over ${MIN_SHORT_SEC} s)`;
}
const FFPROBE = config.ffprobePath || (config.ffmpegPath || "ffmpeg").replace(/ffmpeg(\.exe)?$/i, (m, ext) => "ffprobe" + (ext || ""));
const probeCache = new Map();   // "<path>|<size>|<mtime>" -> seconds or null
// Length of a queued short: sidecar.durationSec (stamped by the editor) or one ffprobe (cached). null = unknown.
function shortSeconds(sidecar, videoPath) {
  const stamped = Number(sidecar?.durationSec);
  if (stamped > 0) return stamped;
  if (!videoPath) return null;
  let st; try { st = fs.statSync(videoPath); } catch { return null; }
  const key = `${videoPath}|${st.size}|${st.mtimeMs}`;
  if (probeCache.has(key)) return probeCache.get(key);
  let sec = null;
  try {
    const out = require("child_process").execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", videoPath],
      { timeout: 60000, stdio: ["ignore", "pipe", "ignore"] });
    const n = parseFloat(String(out).trim());
    sec = Number.isFinite(n) ? n : null;
  } catch {}
  if (sec == null) console.warn(`[qc] could not measure "${path.basename(videoPath)}" - length not checked at post time (the editor checked it)`);
  probeCache.set(key, sec);
  return sec;
}
// Gate check for shorts. A short the poster can't measure passes (the editor already held unmeasurable
// encodes), so a missing ffprobe can't stop every post.
function shortLengthFailure(sidecar, videoPath) {
  const sec = shortSeconds(sidecar, videoPath);
  if (sec == null) return null;
  const why = shortLengthProblem(sec);
  return why ? { code: "too-short", reason: why, fixable: false } : null;
}

// ── gates ────────────────────────────────────────────────────────────────────
// null = all gates pass. { skip: true } = not ready yet (voice check pending / upload retry not due / no
// YouTube token): leave it where it is and try another. Anything else -> _review (a duplicate is deleted).
function gate(sidecar, opts = {}) {
  if (sidecar?.retryAfter && Date.parse(sidecar.retryAfter) > Date.now())
    return { code: "retry-later", reason: `upload failed; retrying after ${sidecar.retryAfter}`, skip: true };
  const logins = (sidecar?.routing?.destinations || []).filter(d => d?.service === "youtube").map(d => d.login).filter(Boolean);
  const missing = logins.find(l => !hasToken(l));
  if (missing) return { code: "no-token", reason: `no token for ${missing}`, skip: true };
  if (isSourcePosted(sourceKey(sidecar))) return { code: "duplicate-source", reason: "source already posted", fixable: false };
  if (opts.belowFloor) return { code: "below-floor", reason: `below ${opts.floorSec}s floor (${opts.keptSec}s kept)`, fixable: false };
  if (opts.kind === "short") { const short = shortLengthFailure(sidecar, opts.videoPath); if (short) return short; }
  return voiceFailure(sidecar, opts.videoPath);
}

// ── hold / archive / discard ─────────────────────────────────────────────────
// Tag a sidecar as held (sidecar.qc) and queue its digest line. Returns the channel. Long-form uses
// this directly: it writes the tagged sidecar beside its C: encode and place()s both into QC-hold on P:.
function markHeld(sidecar, failure, kind, fromDir) {
  const channel = channelOf(sidecar);
  sidecar.qc = {
    held: true, kind, code: failure.code, reason: failure.reason, fixable: failure.fixable !== false,
    from: fromDir, brand: sidecar?.routing?.brand || null, channel, at: nowIso(),
  };
  queueDigest({ event: "held", title: sidecar.title, brand: sidecar.qc.brand, channel, reason: failure.reason });
  return channel;
}
function moveIf(from, to) {
  try { if (from && fs.existsSync(from) && !fs.existsSync(to)) { fs.renameSync(from, to); return true; } } catch {}
  return false;
}
// Send a clip that failed a gate to _review (video, thumbnail, sidecar). It stays there until you act:
// never retried, never auto-released. Returns the held .mp4 path.
function holdClip({ videoPath, metaPath, sidecar, kind }, failure) {
  const channel = markHeld(sidecar, { ...failure, fixable: false }, kind, path.dirname(videoPath));
  sidecar.qc.review = true;
  const dir = reviewDir(channel, kind);
  ensureDir(dir);
  const base = path.basename(videoPath);
  const destMp4 = path.join(dir, base), destJson = path.join(dir, toJson(base));
  try {
    moveIf(videoPath, destMp4);
    const thumb = videoPath.replace(/\.mp4$/i, ".thumb.jpg"), destThumb = path.join(dir, path.basename(thumb));
    if (moveIf(thumb, destThumb)) sidecar.thumbnail = destThumb;
    writeJson(destJson, sidecar);
    if (metaPath && fs.existsSync(metaPath) && path.resolve(metaPath) !== path.resolve(destJson)) {
      try { fs.unlinkSync(metaPath); } catch {}
    }
  } catch { /* best-effort */ }
  return destMp4;
}

// All upload attempts failed: not a hold. Reset the attempts and try again from the next day.
function deferUpload({ metaPath, sidecar }) {
  const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(0, 0, 0, 0);
  for (const [p, u] of Object.entries(sidecar.uploads || {})) {
    if (u?.status !== "success") sidecar.uploads[p] = { ...u, status: "pending", attempts: 0 };
  }
  sidecar.retryAfter = t.toISOString();
  try { writeJson(metaPath, sidecar); } catch {}
  queueDigest({ event: "retry", title: sidecar.title, brand: sidecar.routing?.brand || null, channel: channelOf(sidecar), reason: "upload failed; retrying tomorrow" });
  return sidecar.retryAfter;
}

// Anything the editor parked in <channel>/QC-hold (below floor, repetitive transcript, ...) -> _review.
function sweepQcHoldToReview() {
  let moved = 0;
  for (const channel of Object.keys(config.channels || {})) {
    const dir = heldDir(channel);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!/\.mp4$/i.test(f)) continue;
      const mp4 = path.join(dir, f), metaPath = toJson(mp4);
      const sidecar = readJson(metaPath, null);
      const dest = reviewDir(channel, (sidecar?.qc?.kind || sidecar?.kind) === "longform" ? "longform" : "short");
      ensureDir(dest);
      if (!moveIf(mp4, path.join(dest, f))) continue;
      const thumb = mp4.replace(/\.mp4$/i, ".thumb.jpg"), destThumb = path.join(dest, path.basename(thumb));
      const thumbMoved = moveIf(thumb, destThumb);
      if (sidecar) {
        if (thumbMoved) sidecar.thumbnail = destThumb;
        if (sidecar.qc) { sidecar.qc.review = true; sidecar.qc.fixable = false; }
        writeJson(path.join(dest, path.basename(metaPath)), sidecar);
        try { fs.unlinkSync(metaPath); } catch {}
      }
      moved++;
    }
  }
  return moved;
}

// Move a posted clip + sidecar into <channel>/_posted, then delete it if it is on every platform it is
// meant for (prunePosted). A kept clip is reported once here, not on every sweep.
function archivePosted({ videoPath, metaPath, sidecar }) {
  const dir = postedDir(channelOf(sidecar));
  ensureDir(dir);
  const dMp4 = path.join(dir, path.basename(videoPath));
  try {
    if (fs.existsSync(videoPath) && !fs.existsSync(dMp4)) fs.renameSync(videoPath, dMp4);
    if (metaPath && fs.existsSync(metaPath)) {
      const dJson = path.join(dir, path.basename(metaPath));
      if (!fs.existsSync(dJson)) fs.renameSync(metaPath, dJson);
    }
  } catch { /* best-effort */ }
  const st = postStatus(sidecar), title = sidecar?.title || path.basename(videoPath);
  if (st.failed.length) {
    console.warn(`[prune] KEPT "${title}" (video + source): platform error - ${st.failed.join("; ")}`);
    queueDigest({ event: "kept", title, brand: sidecar?.routing?.brand || null, channel: channelOf(sidecar),
                  reason: `posted, but kept: platform error (${st.failed.join("; ")})` });
  } else if (st.waiting.length) {
    console.log(`[prune] kept "${title}" (video + source): not on ${st.waiting.join(", ")} yet`);
  }
  prunePosted(fs.existsSync(videoPath) ? videoPath : dMp4, sidecar);
}

// ── delete after post ────────────────────────────────────────────────────────
// A posted clip's video + thumbnail are deleted and its raw source (+ .srt/.txt/.words.json) recycled
// only once it is on EVERY platform it is meant for, with no errors: its routed uploads (a real YouTube
// id) and the social accounts it was meant for (sidecar.socialTargets, stamped by the poster when YouTube
// posts it; older sidecars: the accounts recorded in sidecar.social). A clip an account hasn't taken yet
// (warming / daily cap) is kept; a platform error keeps it and is logged + put in the digest. The .json
// stays (title ledger, "already posted" checks). config.pruneAfterPost:false turns deleting off.
const PRUNE_ON = config.pruneAfterPost !== false;
const realVideoId = id => typeof id === "string" && !/stub/i.test(id) && /^[A-Za-z0-9_-]{11}$/.test(id);
// -> { done, waiting: [platform/account], failed: ["<platform/account>: <error>"] }
function postStatus(sidecar) {
  const ups = sidecar?.uploads || {}, soc = sidecar?.social || {};
  const waiting = [], failed = [];
  for (const [p, u] of Object.entries(ups)) {
    if (u?.status === "success") continue;
    if (u?.status === "failed") failed.push(`${p}: ${String(u.lastError || "failed").slice(0, 120)}`);
    else waiting.push(p);
  }
  const targets = Array.isArray(sidecar?.socialTargets) ? sidecar.socialTargets : Object.keys(soc);
  for (const id of targets) {
    const s = soc[id];
    if (s?.status === "success") continue;
    if (s?.status === "failed") failed.push(`${id}: ${String(s.error || "failed").slice(0, 120)}`);
    else waiting.push(id);
  }
  const ytOk = Object.keys(ups).length > 0 && realVideoId(ups.youtube?.videoId);
  return { done: ytOk && !waiting.length && !failed.length, waiting, failed };
}
const lfOutputDir = () => config.longform?.outputDir || null;
// Only ever deletes inside the channel output folders and the long-form output folder.
function insideOutputs(p) {
  const roots = Object.keys(config.channels || {}).map(channelOutputDir).concat(lfOutputDir() || []).filter(Boolean);
  const full = path.resolve(p).toLowerCase();
  return roots.some(r => full.startsWith(path.resolve(r).toLowerCase() + path.sep));
}
function prunePosted(mp4, sidecar) {
  if (!PRUNE_ON || !/\.mp4$/i.test(mp4) || !postStatus(sidecar).done || !insideOutputs(mp4)) return false;
  try {
    if (fs.existsSync(mp4)) fs.unlinkSync(mp4);
    const thumb = mp4.replace(/\.mp4$/i, ".thumb.jpg");
    if (fs.existsSync(thumb)) fs.unlinkSync(thumb);
  } catch (e) {
    console.warn(`[prune] could not delete "${path.basename(mp4)}" (${e.message}) - the sweep tries again`);
    return false;
  }
  const cleared = clearPostedSource(sidecar.source?.filePath);
  console.log(`[prune] deleted posted "${path.basename(mp4)}"; recycled ${cleared} source file(s)`);
  return true;
}
// Every posted video still on disk (<channel>/_posted, <longform>/<channel>/<brand>) with its status and the
// files a delete would remove. Deletes nothing.
function postedReport() {
  const dirs = Object.keys(config.channels || {}).map(postedDir);
  if (lfOutputDir()) for (const [brand, b] of Object.entries(config.brands || {})) if (b?.channel) dirs.push(path.join(lfOutputDir(), b.channel, brand));
  const out = [];
  for (const dir of dirs) {
    let files = []; try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!/\.mp4$/i.test(f)) continue;
      const mp4 = path.join(dir, f), sidecar = readJson(toJson(mp4), null);
      if (!sidecar || !Object.values(sidecar.uploads || {}).some(u => u?.status === "success")) continue;   // not posted anywhere
      const base = sidecar.source?.filePath ? path.normalize(String(sidecar.source.filePath)).replace(/\.mp4$/i, "") : null;
      const del = [mp4, mp4.replace(/\.mp4$/i, ".thumb.jpg"), ...(base ? [".mp4", ".srt", ".txt", ".words.json"].map(x => base + x) : [])].filter(p => fs.existsSync(p));
      out.push({ mp4, sidecar, title: sidecar.title, ...postStatus(sidecar), inside: insideOutputs(mp4), files: del });
    }
  }
  return out;
}
// Poster, every 15 min: delete posted clips that are now on every platform (or were locked last time).
function sweepPosted() {
  if (!PRUNE_ON) return 0;
  return postedReport().filter(c => c.done && c.inside && prunePosted(c.mp4, c.sidecar)).length;
}

// Hard-delete a duplicate-source clip (video + sidecar). ONLY called on the duplicate-source gate:
// its source already posted from another brand, so nothing unique is lost.
function discardDuplicate({ videoPath, metaPath }) {
  let removed = 0;
  for (const p of [videoPath, metaPath]) {
    try { if (p && fs.existsSync(p)) { fs.unlinkSync(p); removed++; } } catch {}
  }
  return removed;
}

// ── daily digest ─────────────────────────────────────────────────────────────
function queueDigest(entry) {
  writeJson(DIGEST_PATH, [...readJson(DIGEST_PATH, []), { ...entry, at: nowIso() }]);
}
// Send every pending entry as ONE Telegram message, then clear. Returns the count sent.
async function flushDigest() {
  const arr = readJson(DIGEST_PATH, []);
  if (!arr.length) return 0;
  const byChannel = {};
  for (const e of arr) (byChannel[e.channel || "?"] ||= []).push(e);
  const lines = [`⚠️ QC digest — ${arr.length} clip(s) to review`];
  for (const [n, entries] of Object.entries(byChannel)) {
    lines.push(`\n${n}:`);
    for (const e of entries) lines.push(`  • ${e.title || "(untitled)"} → ${e.brand || "?"} — ${e.reason}`);
  }
  lines.push(`\nHeld clips are in <channel>\\_review (long-form: longform\\<channel>\\_review). They stay there until you approve or delete them.`);
  await notify.send(lines.join("\n"));
  writeJson(DIGEST_PATH, []);
  return arr.length;
}

module.exports = {
  parseClipTs, heldDir, reviewDir, postedDir,
  isSourceProcessed, recordSourceProcessed, nearDuplicates, forgetSource,
  sourceKey, isSourcePosted, recordPostedSource,
  recycleToBin, clearPostedSource,
  voiceFailure, gate, hasToken, MIN_SHORT_SEC, shortLengthProblem, shortSeconds,
  markHeld, holdClip, archivePosted, discardDuplicate,
  postStatus, prunePosted, postedReport, sweepPosted,
  queueDigest, flushDigest, deferUpload, sweepQcHoldToReview,
};

// ── CLI ──────────────────────────────────────────────────────────────────────
// Clear a VOD's long-form markers so the next sweep reprocesses it. Returns the count cleared.
function clearLongformMarkers(vod) {
  const wp = config.longform?.watchPath || "";
  let cleared = 0;
  for (const g of [vod, path.join(wp, vod)]) {
    for (const ext of [".longform.json", ".longform.pending.json"]) {
      const m = g.replace(/\.mp4$/i, "") + ext;
      if (fs.existsSync(m)) { try { fs.unlinkSync(m); cleared++; } catch {} }
    }
  }
  return cleared;
}
// Mark every source already queued, posted or in the posted ledger as processed. Returns the count added.
function seedProcessed() {
  const led = readJson(PROCESSED_PATH, {});
  let added = 0;
  const add = (k) => { if (k && !led[k]) { led[k] = { seeded: true, at: nowIso() }; added++; } };
  const scanDir = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (f.toLowerCase().endsWith(".json")) add(lowerKey(readJson(path.join(dir, f), null)?.source?.filename));
    }
  };
  for (const channel of Object.keys(config.channels || {})) {
    scanDir(postedDir(channel));
    for (const [b, brand] of Object.entries(config.brands || {})) if (brand?.channel === channel) scanDir(brandQueue(channel, b));
  }
  for (const k of Object.keys(readJson(LEDGER_PATH, {}))) add(k);
  writeJson(PROCESSED_PATH, led);
  return { added, total: Object.keys(led).length };
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  (async () => {
    if (cmd === "sweep") {
      console.log(`Moved ${sweepQcHoldToReview()} clip(s) from QC-hold to _review.`);
    } else if (cmd === "digest") {
      const n = await flushDigest();
      console.log(`Digest: sent ${n} entr${n === 1 ? "y" : "ies"}.`);
    } else if (cmd === "reprocess" && rest.length) {
      const vod = rest.join(" ");
      console.log(`Reprocess: cleared ${clearLongformMarkers(vod)} marker(s) for "${vod}". It runs next long-form sweep.`);
    } else if (cmd === "seed-processed") {
      const r = seedProcessed();
      console.log(`Seeded processed-replays: +${r.added} (total ${r.total}).`);
    } else if (cmd === "posted") {   // dry run: what the posted sweep would delete, and what it keeps (and why)
      const r = postedReport(), del = r.filter(c => c.done && c.inside);
      for (const c of del) { console.log(`WOULD DELETE "${c.title}"`); for (const f of c.files) console.log(`    ${f}`); }
      for (const c of r.filter(c => !(c.done && c.inside)))
        console.log(`KEEP "${c.title}" - ${c.failed.length ? "platform error: " + c.failed.join("; ") : c.waiting.length ? "not on " + c.waiting.join(", ") + " yet" : "outside the output folders"}`);
      console.log(`${r.length} posted video(s) on disk: ${del.length} would be deleted (${del.reduce((n, c) => n + c.files.length, 0)} files), ${r.length - del.length} kept. Nothing deleted.`);
    } else {
      console.log("usage: node qc.js sweep | digest | reprocess <vod> | seed-processed | posted");
      if (cmd === "reprocess") process.exit(1);
    }
  })();
}
