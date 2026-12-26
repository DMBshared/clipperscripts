// tools.js — the uploader's hand tools. Run from this folder: node tools.js <command> ...
//
//   yt-check
//       Read-only: for every account in config.json, which channel its saved login
//       (state/google-tokens-<account>.json) posts to and whether that login expires (a login made
//       while the Google app was in Testing carries refresh_token_expires_in = 7 days). Flags missing
//       logins and two accounts linked to the same channel. Changes nothing on YouTube.
//   auth-youtube <account>
//       Log one YouTube channel in; the login is saved PER account name. <account> must match a name
//       under channels.<id>.accounts in clipper\config.json (use quotes if it has spaces). On the
//       Google consent screen, pick the matching YouTube channel.
//   social-dryrun [days=8]
//       SAFE simulation of the real posting schedule + synced socials over several days (see
//       cmdDryrun). Posts nothing, never touches the real state\ folder.
const fs   = require("fs");
const os   = require("os");
const path = require("path");
const Module = require("module");
const { die, pad2, DAY_MS } = require("../clipper/common");   // also loads .env (YOUTUBE_CLIENT_ID / _SECRET)
const { config, tokenPath } = require("./poster");

function youtubeCreds() {
  const { YOUTUBE_CLIENT_ID: id, YOUTUBE_CLIENT_SECRET: secret } = process.env;
  if (!id || !secret) die("YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET missing from .env");
  return { id, secret };
}

// ── yt-check ──────────────────────────────────────────────────────────────────
async function cmdYtCheck() {
  const { id, secret } = youtubeCreds();
  const { google } = require("googleapis");
  const seen = {};
  let problems = 0;
  // One output line per brand; `bad` counts it as a problem.
  const report = (slug, msg, bad) => { console.log(`${slug.padEnd(16)} ${msg}`); if (bad) problems++; };

  for (const [slug, b] of Object.entries(config.brands || {})) {
    const yt = (b.destinations || []).find(d => d && d.service === "youtube");
    if (!yt) continue;
    const login = yt.login || slug;
    const reauth = `run: node tools.js auth-youtube "${login}"`;
    const file = tokenPath(login);
    if (!fs.existsSync(file)) { report(slug, `NO LOGIN   ${reauth}`, true); continue; }

    const tok = JSON.parse(fs.readFileSync(file, "utf8"));
    const ttl = tok.refresh_token_expires_in;
    const expiry = ttl
      ? `EXPIRES ~${new Date(fs.statSync(file).mtimeMs + ttl * 1000).toLocaleDateString()} (Testing login: re-run auth after publishing)`
      : "no expiry (production login)";
    try {
      const auth = new google.auth.OAuth2(id, secret);
      auth.setCredentials(tok);
      const r = await google.youtube({ version: "v3", auth }).channels.list({ part: ["snippet"], mine: true });
      const ch = (r.data.items || [])[0];
      if (!ch) { report(slug, "login works but returned no channel", true); continue; }
      const dup = seen[ch.id];
      seen[ch.id] = slug;
      report(slug, `-> "${ch.snippet.title}" (${ch.id})  ${expiry}${dup ? `  !! SAME CHANNEL AS ${dup}` : ""}`, dup || ttl);
    } catch (e) {
      report(slug, `LOGIN FAILED: ${e.message}  ${reauth}`, true);
    }
  }
  console.log(problems ? `\n${problems} item(s) to fix.` : "\nAll YouTube channels OK.");
}

// ── auth-youtube ──────────────────────────────────────────────────────────────
// Opens Google's consent page in the browser and catches the redirect on localhost:3456.
function cmdAuthYoutube([arg]) {
  const login = String(arg || "").trim();
  if (!config.brands[login]) die(
    'Usage: node tools.js auth-youtube "<account>"',
    `<account> is a name from config.json: ${Object.keys(config.brands).join(", ")}`,
    "Run once per YouTube channel. On the Google consent screen, pick the matching",
    "YouTube channel each time."
  );
  const { id, secret } = youtubeCreds();
  const http = require("http");
  const { google } = require("googleapis");
  const PORT = 3456, BASE = `http://localhost:${PORT}`;
  const file = tokenPath(login);
  const oauth2 = new google.auth.OAuth2(id, secret, `${BASE}/callback`);
  const authUrl = oauth2.generateAuthUrl({
    access_type: "offline", prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"],
  });

  const server = http.createServer(async (req, res) => {
    if (!req.url.startsWith("/callback")) return;
    const code = new URL(req.url, BASE).searchParams.get("code");
    if (!code) { res.end("No code received."); return; }
    let reply;
    try {
      const { tokens } = await oauth2.getToken(code);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(tokens, null, 2), "utf8");
      console.log(`\nTokens for "${login}" saved to state/${path.basename(file)}`);
      oauth2.setCredentials(tokens);
      const resp = await google.youtube({ version: "v3", auth: oauth2 }).channels.list({ part: "snippet", mine: true, maxResults: 50 });
      console.log(`\n--- Channel this "${login}" token will post to ---`);
      for (const ch of resp.data.items || []) console.log(`  ${ch.snippet.title}  ->  ${ch.id}`);
      console.log(`\nConfirm that's the YouTube channel you meant for "${login}".`);
      reply = `Auth complete for "${login}"! Close this tab.`;
    } catch (err) {
      console.error("Token exchange failed:", err.message);
      reply = "Auth failed. Check console.";
    }
    res.end(reply);
    server.close();
  });
  server.listen(PORT, () => {
    console.log(`Authorizing "${login}" - waiting for callback on port ${PORT}...`);
    console.log(`On the consent screen, select the YouTube channel for "${login}".`);
    require("child_process").exec(`start "" "${authUrl}"`);
  });
}

// ── social-dryrun ─────────────────────────────────────────────────────────────
// Builds a throwaway sandbox in %TEMP%\clipper-social-dryrun (an uploader\ + clipper\ pair like the
// real folders) holding a copy of poster.js, the real config and a STUB clipper\qc.js, then
// fast-forwards a simulated clock. Uses the REAL cadence settings (window, ramps, caps, slot rules)
// and the real upload code against a STUB YouTube API.
//   - The stub YouTube API posts NOTHING; socials are forced to dry run.
//   - Real queues are only READ (sidecar copies; no video files copied).
//   - The real state\ folder is never touched, so no ramp clock starts.
async function cmdDryrun([days]) {
  const DAYS = +(days || 8);
  const PER_BRAND = 6 * DAYS;   // enough sample clips for the run
  const box = path.join(os.tmpdir(), "clipper-social-dryrun");
  const inBox = (...p) => path.join(box, "uploader", ...p);
  const toMp4 = f => f.replace(/\.json$/, ".mp4");

  fs.rmSync(box, { recursive: true, force: true });
  fs.mkdirSync(inBox("state"), { recursive: true });
  fs.mkdirSync(path.join(box, "clipper"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "poster.js"), inBox("poster.js"));
  fs.copyFileSync(path.join(__dirname, "..", "clipper", "common.js"), path.join(box, "clipper", "common.js"));
  fs.copyFileSync(path.join(__dirname, "..", "clipper", "config.js"), path.join(box, "clipper", "config.js"));

  // Sample queues: sidecar copies from the real queues (YouTube-only routing), each with an empty
  // stand-in .mp4, plus a stand-in token per brand.
  const outDir = inBox("out"), channels = {}, supply = {};
  for (const [slug, b] of Object.entries(config.brands)) {
    const realQ = path.join((config.channels[b.channel] || {}).outputDir || config.outputDir, slug, "upload-queue");
    const channelOut = path.join(outDir, b.channel);
    channels[b.channel] = { ...config.channels[b.channel], outputDir: channelOut };
    const q = path.join(channelOut, slug, "upload-queue");
    fs.mkdirSync(q, { recursive: true });
    let jsons = [];
    try { jsons = fs.readdirSync(realQ).filter(f => f.endsWith(".json") && fs.existsSync(path.join(realQ, toMp4(f)))); } catch {}
    jsons = jsons.slice(0, PER_BRAND);
    for (const j of jsons) {
      const m = JSON.parse(fs.readFileSync(path.join(realQ, j), "utf8"));
      m.uploads = {}; delete m.countedTowardCap; delete m.thumbnail;
      m.routing = { ...m.routing, destinations: [{ service: "youtube", login: slug }] };
      fs.writeFileSync(path.join(q, j), JSON.stringify(m));
      fs.writeFileSync(path.join(q, toMp4(j)), "");
    }
    supply[slug] = jsons.length;
    fs.writeFileSync(inBox("state", `google-tokens-${slug}.json`), "{}");
  }

  // The real config, split back into its two files, pointed at the sandbox queues.
  const { services, youtube, social } = config;
  fs.writeFileSync(inBox("config.json"), JSON.stringify({ services, youtube, social: { ...social, dryRun: true } }, null, 2));
  fs.writeFileSync(path.join(box, "clipper", "config.json"), JSON.stringify({ ...config, outputDir: outDir, channels }, null, 2));
  fs.writeFileSync(path.join(box, "clipper", "qc.js"), `
const fs = require("fs");
function parseClipTs(name) {
  const m = String(name || "").match(/(\\d{4})-(\\d{2})-(\\d{2})[ _T]+(\\d{2})-(\\d{2})-(\\d{2})/);
  if (!m) return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(t) ? t : null;
}
module.exports = { parseClipTs, gate: () => null, discardDuplicate(){}, holdClip(){}, recordPostedSource(){}, clearPostedSource: () => 0, sourceKey: () => "",
  prunePosted: () => false, sweepPosted: () => 0,
  archivePosted({ videoPath, metaPath }) { for (const f of [videoPath, metaPath]) try { fs.unlinkSync(f); } catch {} } };
`);

  // Stub YouTube API: every upload "succeeds" and is recorded as an event for its brand folder.
  const events = [];
  process.env.YOUTUBE_CLIENT_ID = process.env.YOUTUBE_CLIENT_SECRET = "dry-run";
  fs.createReadStream = p => ({ path: p });
  const google = {
    auth: { OAuth2: class { setCredentials() {} on() {} } },
    youtube: () => ({
      videos: { insert: async (req) => {
        events.push({ t: Date.now(), who: path.basename(path.dirname(path.dirname(req.media.body.path))), title: req.requestBody.snippet.title });
        return { data: { id: "STUB" } };
      } },
      thumbnails: { set: async () => {} },
    }),
  };
  const origLoad = Module._load;
  Module._load = function (req, ...rest) { return req === "googleapis" ? { google } : origLoad.call(this, req, ...rest); };

  // Simulated clock: starts tomorrow 00:00 and jumps from timer to timer.
  const RealDate = Date;
  const start = new RealDate(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() + 1);
  const startMs = start.getTime(), endMs = startMs + DAYS * DAY_MS;
  let vnow = startMs;
  global.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(vnow); } static now() { return vnow; } };
  const timers = []; let seq = 0;
  global.setTimeout = (fn, ms) => { timers.push({ at: vnow + Math.max(0, ms || 0), fn, seq: ++seq }); return seq; };
  const logLines = [], errLines = [];
  const origLog = console.log, origErr = console.error;
  console.log = (...a) => {
    const line = a.join(" ");
    const m = line.match(/^\[social:([^\]]+)\] DRY RUN - would post/);
    if (m) events.push({ t: vnow, who: m[1] });
    logLines.push(line);
  };
  console.error = (...a) => errLines.push(a.join(" "));

  require(inBox("poster.js")).startScheduler();
  while (timers.length) {
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const ev = timers.shift();
    if (ev.at >= endMs) break;
    vnow = ev.at;
    ev.fn();
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  }
  console.log = origLog; console.error = origErr;

  // Report: per day, each brand's and social account's post times; then same-day YouTube gaps.
  const timesFor = (w, keep = () => true) => events.filter(e => e.who === w && keep(e)).map(e => e.t).sort((a, b) => a - b);
  const hhmm = t => { const d = new RealDate(t); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const dayOf = t => new RealDate(t).getDate();
  const brands = Object.keys(config.brands);
  const who = [...brands, ...Object.keys((config.social || {}).accounts || {})];
  console.log(`Simulated ${DAYS} days from ${start.toDateString()} (sample clips per brand: ${Object.entries(supply).map(([k, v]) => `${k} ${v}`).join(", ")})`);
  for (let d = 0; d < DAYS; d++) {
    const d0 = startMs + d * DAY_MS, d1 = d0 + DAY_MS;
    console.log(`\nDay ${d} (${new RealDate(d0).toDateString()})`);
    for (const w of who) {
      const ts = timesFor(w, e => e.t >= d0 && e.t < d1);
      console.log(`  ${w.padEnd(15)} ${String(ts.length).padStart(2)}  ${ts.map(hhmm).join("  ")}`);
    }
  }
  const gaps = [];
  for (const w of brands) {
    const ts = timesFor(w, e => e.title);
    for (let i = 1; i < ts.length; i++) if (dayOf(ts[i]) === dayOf(ts[i - 1])) gaps.push((ts[i] - ts[i - 1]) / 60000);
  }
  if (gaps.length) console.log(`\nYouTube same-day gaps: min ${Math.round(Math.min(...gaps))} min, avg ${Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length)} min, max ${Math.round(Math.max(...gaps))} min`);
  console.log(`Errors: ${errLines.length}${errLines.length ? "\n  " + errLines.slice(0, 5).join("\n  ") : ""}`);
  fs.writeFileSync(path.join(os.tmpdir(), "clipper-social-dryrun.log"), logLines.join("\n"));
  fs.rmSync(box, { recursive: true, force: true });
  process.exit(0);
}

// ── start ─────────────────────────────────────────────────────────────────────
const COMMANDS = { "yt-check": cmdYtCheck, "auth-youtube": cmdAuthYoutube, "social-dryrun": cmdDryrun };
if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  const run = COMMANDS[String(cmd || "").toLowerCase()];
  if (!run) die("usage: node tools.js <yt-check|auth-youtube <account>|social-dryrun [days]>  (see the top of tools.js)");
  Promise.resolve(run(args)).catch(e => { console.error(e); process.exit(1); });
}
