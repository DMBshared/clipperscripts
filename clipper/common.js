// common.js — shared building blocks for every Clipper program (clipper, longform, poster,
// monitor, tools). Load it once per file:  const { notify, readJson, execFile } = require("./common");
// (the uploader uses require("../clipper/common")).
//
// Sections:
//   1. .env loading        — runs on require, so secrets are in process.env before anything reads them
//   2. small helpers       — readJson / writeJson / pad2 / dayKey / clock / posNum / die / DAY_MS,
//                            channelOutputDir / platformName, manual-run target parsing
//   3. file log            — fileLog(name): mirror a daemon's console into logs\<name>-YYYY-MM-DD.log
//   4. Telegram            — notify.send / info / success / failure / failureThrottled
//   5. ffmpeg              — time-limited execFile / execFileSync, durationOf, sumTerms
//   6. record-time profile — which channel a clip/VOD belongs to (profile log, drop-folder labels)
//   7. text model          — chat() over the configured backends (titles, descriptions, scorers)
//
// CLI (used by _supervise.bat):
//   node common.js notify [--test | "message" | --fail <key> <text>]
const fs    = require("fs");
const path  = require("path");
const https = require("https");
const cp    = require("child_process");

// A fresh download has no logs\ or state\ folder yet (both are git-ignored).
for (const d of ["logs", "state"]) { try { fs.mkdirSync(path.join(__dirname, d), { recursive: true }); } catch {} }

// ── 1. .env -> process.env ───────────────────────────────────────────────────
// All API keys / tokens live ONLY in .env (git-ignored). Non-secret settings stay in config.json.
// KEY=value or KEY="value"; blank lines and # comments skipped; real environment wins.
const ENV_PATH = path.join(__dirname, ".env");
function loadEnv() {
  if (!fs.existsSync(ENV_PATH)) return;
  for (const line of fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    const eq = t.indexOf("=");
    if (!t || t.startsWith("#") || eq === -1) continue;
    const key = t.slice(0, eq).trim();
    let val   = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (key && process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnv();

const config = require("./config");

// ── 2. small helpers ─────────────────────────────────────────────────────────
const DAY_MS = 24 * 60 * 60 * 1000;
const pad2   = n => String(n).padStart(2, "0");
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const clock  = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
const posNum = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}
function writeJson(p, obj, indent = 2) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, indent), "utf8");
}
// Print an error (one or more lines) and exit 1.
function die(...lines) {
  console.error(lines.join("\n"));
  process.exit(1);
}

// A channel's output folder (config.channels.<channel>.outputDir, else config.outputDir).
const channelOutputDir = channel => config.channels?.[channel]?.outputDir || config.outputDir;
// A destination's flat platform name: { service: "youtube" } -> "youtube", else its platform ("tiktok").
const platformName = dest => (dest.service === "youtube" ? "youtube" : dest.platform);

// Read pasted lines from stdin until a blank line or end of input.
function readPastedPaths() {
  return new Promise((resolve) => {
    const lines = []; let buf = ""; const NL = String.fromCharCode(10);
    process.stdin.setEncoding("utf8");
    const onData = (chunk) => {
      buf += chunk; let i;
      while ((i = buf.indexOf(NL)) >= 0) {
        let line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
        if (line.trim() === "") { process.stdin.off("data", onData); process.stdin.pause(); resolve(lines); return; }
        lines.push(line);
      }
    };
    process.stdin.on("data", onData);
    process.stdin.on("end", () => { if (buf.trim()) lines.push(buf.trim()); resolve(lines); });
    process.stdin.resume();
  });
}

// Manual runs (clipper + long-form): `<file|folder> ... <channel> [--post]`. With no paths it
// asks for a pasted list. Returns { channel, doPost, files } (.mp4 files, folders expanded, de-duplicated);
// exits with the usage text when the channel is missing or nothing usable was given.
async function collectRunTargets(args, { usage, what, warn = console.warn }) {
  const doPost = args.includes("--post");
  const targets = args.filter(a => !a.startsWith("--"));
  const last = String(targets[targets.length - 1] || "").toLowerCase();
  const channel = config.channels[last] ? (targets.pop(), last) : null;
  if (!channel) die(usage, `       <channel> is one of: ${Object.keys(config.channels).join(", ")}`, "       (omit the paths and it asks you to paste a list, one per line)");
  if (!targets.length) {
    console.log(`Paste ${what} paths, one per line (Explorer "Copy as path" is fine), then a blank line or Ctrl+Z Enter:`);
    for (const l of await readPastedPaths()) { const p = l.trim().replace(/^"(.*)"$/, "$1").trim(); if (p) targets.push(p); }
    if (!targets.length) die("No paths entered.");
  }
  const files = [];
  for (const t of targets) {
    if (!fs.existsSync(t)) { warn(`Skipping missing target: ${t}`); continue; }
    if (fs.statSync(t).isDirectory()) files.push(...fs.readdirSync(t).filter(f => f.toLowerCase().endsWith(".mp4")).map(f => path.join(t, f)));
    else files.push(t);
  }
  if (!files.length) die("No .mp4 files found across the given targets.");
  return { channel, doPost, files: [...new Set(files)] };
}

// ── 3. file log ──────────────────────────────────────────────────────────────
// First line of a daemon: fileLog("longform"). Console output is unchanged; each line also goes to
// <clipper>\logs\<name>-YYYY-MM-DD.log with a [HH:MM:SS] stamp (stderr tagged ERR). A failed write
// never breaks the daemon.
function fileLog(name, dir = path.join(__dirname, "logs")) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
  const fileFor = d => path.join(dir, `${name}-${dayKey(d)}.log`);
  function tee(stream, tag) {
    const orig = stream.write.bind(stream);
    let atLineStart = true;
    stream.write = (chunk, encoding, cb) => {
      try {
        const now = new Date();
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        let out = "";
        for (const piece of text.split(/(?<=\n)/)) {
          if (atLineStart && piece) out += `[${clock(now)}]${tag} `;
          out += piece;
          atLineStart = piece.endsWith("\n");
        }
        fs.appendFileSync(fileFor(now), out);
      } catch { /* never let logging break the daemon */ }
      return orig(chunk, encoding, cb);
    };
  }
  tee(process.stdout, "");
  tee(process.stderr, " ERR");
  const now = new Date();
  try { fs.appendFileSync(fileFor(now), `\n===== ${name} started ${dayKey(now)} ${clock(now)} (pid ${process.pid}) =====\n`); } catch {}
}

// ── 4. Telegram ──────────────────────────────────────────────────────────────
// Never throws, never blocks: a failed send logs a warning and resolves false.
// Secrets: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID in .env. telegram.config.json holds only the
// switches (enabled, notifyOnSuccess, notifyOnFailure, throttleMinutes).
const TG_MAX = 4096;   // Telegram's limit per message
const THROTTLE_PATH = path.join(__dirname, "state", "notify-throttle.json");

function loadSettings() {
  const s = {
    enabled: true, botToken: "", chatId: "", notifyOnSuccess: false, notifyOnFailure: true,
    ...readJson(path.join(__dirname, "telegram.config.json"), {}),
  };
  s.botToken = process.env.TELEGRAM_BOT_TOKEN || s.botToken || "";
  s.chatId   = process.env.TELEGRAM_CHAT_ID   || s.chatId   || "";
  return s;
}

function send(text) {
  return new Promise((resolve) => {
    let s;
    try { s = loadSettings(); } catch { s = null; }
    if (!s || s.enabled === false) return resolve(false);
    if (!s.botToken || !s.chatId) {
      console.warn(">> [notify] missing TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID — skipping (see .env)");
      return resolve(false);
    }
    let msg = String(text ?? "");
    if (msg.length > TG_MAX) msg = msg.slice(0, TG_MAX - 1) + "…";
    const body = JSON.stringify({ chat_id: s.chatId, text: msg, disable_web_page_preview: true });
    const req = https.request({
      hostname: "api.telegram.org",
      path: "/bot" + s.botToken + "/sendMessage",
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      timeout: 10000,
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (!ok) console.warn(">> [notify] Telegram API " + res.statusCode + ": " + data.slice(0, 200));
        resolve(ok);
      });
    });
    req.on("timeout", () => { console.warn(">> [notify] Telegram request timed out"); req.destroy(); resolve(false); });
    req.on("error", (e) => { console.warn(">> [notify] " + (e?.message || "send error")); resolve(false); });
    req.write(body);
    req.end();
  });
}

// Sends `text` with `icon` unless the settings switch `flag` is turned off.
function sendIf(flag, icon, text) {
  return loadSettings()[flag] === false ? Promise.resolve(false) : send(icon + text);
}

// Throttled failure: the same `key` won't re-alert within the cooldown (default 30 min, or
// throttleMinutes), so a crash-loop fires ONE alert per window, not thousands.
function failureThrottled(key, text, cooldownMin) {
  const s = loadSettings();
  if (s.notifyOnFailure === false) return Promise.resolve(false);
  const cd = Math.max(0, cooldownMin ?? s.throttleMinutes ?? 30) * 60 * 1000;
  const now = Date.now(), k = String(key);
  const store = readJson(THROTTLE_PATH, {}) || {};
  if (cd > 0 && store[k] && (now - store[k]) < cd) return Promise.resolve(false);
  store[k] = now;
  try { writeJson(THROTTLE_PATH, store, 0); } catch {}
  return send("❌ " + text);
}

const notify = {
  send,
  info:    (text) => send("ℹ️ " + text),                   // always sends (when enabled)
  success: (text) => sendIf("notifyOnSuccess", "✅ ", text),
  failure: (text) => sendIf("notifyOnFailure", "❌ ", text),
  failureThrottled,
  loadSettings,
};

// ── 5. ffmpeg ────────────────────────────────────────────────────────────────
// Time-limited drop-ins for child_process.execFile / execFileSync (same signatures).
// Each ffmpeg step may run 2x its longest input (min 10 min); a step that hits the limit is killed
// and run ONCE more; a second timeout fails with err.timedOut = true. Probes and single-frame grabs
// get a fixed quick limit. Tunables: config.longform.ffmpegLimit { factor, minSec, quickSec }.
const FF = config.longform?.ffmpegLimit || {};
const FACTOR    = posNum(FF.factor, 2);
const MIN_SEC   = posNum(FF.minSec, 600);
const QUICK_SEC = posNum(FF.quickSec, 120);
const FFPROBE   = config.ffprobePath || "ffprobe";

const mins = ms => (ms / 60000).toFixed(ms < 600000 ? 1 : 0);

// Media duration in seconds, cached per path+mtime. 0 if unknown (-> the minimum limit applies).
const durCache = new Map();
function durationOf(file) {
  try {
    const key = `${file}|${fs.statSync(file).mtimeMs}`;
    if (!durCache.has(key)) {
      const out = cp.execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
        { timeout: QUICK_SEC * 1000, killSignal: "SIGKILL", windowsHide: true }).toString().trim();
      const d = parseFloat(out);
      durCache.set(key, isFinite(d) && d > 0 ? d : 0);
    }
    return durCache.get(key);
  } catch { return 0; }
}

function limitMsFor(bin, args) {
  if (/ffprobe/i.test(String(bin))) return QUICK_SEC * 1000;
  let longest = 0;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-i") longest = Math.max(longest, durationOf(String(args[i + 1])));
  }
  return Math.ceil(Math.max(MIN_SEC, longest * FACTOR) * 1000);
}

function stepName(bin, args) {
  const base = String(bin).split(/[\\/]/).pop().replace(/\.exe$/i, "");
  const i = args.indexOf("-i");
  return i >= 0 ? `${base} (${String(args[i + 1]).split(/[\\/]/).pop()})` : base;
}

// Shared retry messages for both versions.
const warnRetry = (name, ms) => console.warn(`[ffrun] ${name} hit its ${mins(ms)}-min limit - killed, retrying once.`);
function timeoutError(name, ms) {
  console.warn(`[ffrun] ${name} hit its ${mins(ms)}-min limit again - giving up on this step.`);
  const e = new Error(`${name} timed out twice (limit ${mins(ms)} min)`);
  e.timedOut = true;
  return e;
}

function execFile(bin, args, opts, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  opts = opts || {};
  const ms = Math.ceil(opts.timeout || limitMsFor(bin, args));
  const name = stepName(bin, args);
  const attempt = (n) => cp.execFile(bin, args, { ...opts, timeout: ms, killSignal: "SIGKILL", windowsHide: true }, (err, stdout, stderr) => {
    // Killed by our timer (not a maxBuffer overflow) = a stalled step.
    const timedOut = !!(err?.killed && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    if (timedOut && n === 1) { warnRetry(name, ms); return attempt(2); }
    if (timedOut) { err = timeoutError(name, ms); err.killed = true; }
    cb?.(err, stdout, stderr);
  });
  attempt(1);
}

function execFileSync(bin, args, opts) {
  opts = opts || {};
  const ms = Math.ceil(opts.timeout || QUICK_SEC * 1000);
  const name = stepName(bin, args);
  for (let n = 1; n <= 2; n++) {
    try {
      return cp.execFileSync(bin, args, { ...opts, timeout: ms, killSignal: "SIGKILL", windowsHide: true });
    } catch (err) {
      if (err.code !== "ETIMEDOUT" && err.signal !== "SIGKILL") throw err;
      if (n === 2) throw timeoutError(name, ms);
      warnRetry(name, ms);
    }
  }
}

// ffmpeg expression sum as a balanced tree ((a+b)+(c+d)): a flat a+b+c+... chain fails at ~100
// terms. Same value as the flat sum.
function sumTerms(terms) {
  if (!terms?.length) return "0";
  const tree = (t) => t.length === 1 ? t[0] : `(${tree(t.slice(0, t.length >> 1))}+${tree(t.slice(t.length >> 1))})`;
  return tree(terms);
}

// ── 6. record-time profile ───────────────────────────────────────────────────
// A clip/VOD belongs to the channel active WHEN IT RECORDED. set-channel.bat appends
// "YYYY-MM-DD HH-MM-SS <profile>" to profile-log.txt and writes the bare word to current-profile.txt.
// The record time comes from the filename ("Replay YYYY-MM-DD HH-MM-SS" or a bare stamp for VODs).
const PROFILE_LOG  = path.join(__dirname, "profile-log.txt");
const PROFILE_FILE = path.join(__dirname, "current-profile.txt");
const STAMP_RE = /(\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})/;

// profile-log.txt -> [{ stamp, word }] sorted by stamp.
function readProfileLog() {
  try {
    const entries = [];
    for (const line of fs.readFileSync(PROFILE_LOG, "utf8").split(/\r?\n/)) {
      const m = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})\s+([A-Za-z0-9-]+)/);
      if (m) entries.push({ stamp: m[1], word: m[2].toLowerCase() });
    }
    return entries.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  } catch { return []; }
}

// Encoder settings for every render. config.videoEncoder: "amd", "nvidia", "intel" or "cpu" (works everywhere, slower).
const ENCODERS = {
  amd:    ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"],
  nvidia: ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "constqp", "-qp", "21"],
  intel:  ["-c:v", "h264_qsv", "-global_quality", "21"],
  cpu:    ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"],
};
if (config.videoEncoder && !ENCODERS[config.videoEncoder]) throw new Error(`config.json: videoEncoder must be one of: ${Object.keys(ENCODERS).join(", ")}`);
const VIDEO_ENC = ENCODERS[config.videoEncoder || "cpu"];

// The word in current-profile.txt, or null if unreadable/empty.
function currentProfileWord() {
  try { return fs.readFileSync(PROFILE_FILE, "utf8").trim().toLowerCase() || null; } catch { return null; }
}

const stampFromName = name => String(name || "").match(STAMP_RE)?.[1] ?? null;

// The profile active at a stamp (last switch at or before it), or null.
function profileForStamp(stamp) {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}$/.test(String(stamp || ""))) return null;
  let chosen = null;
  for (const e of readProfileLog()) { if (e.stamp > stamp) break; chosen = e.word; }
  return chosen;
}

// Record-time profile for a clip filename, else `fallback`.
function profileForClip(filename, fallback) {
  const stamp = stampFromName(filename);
  return (stamp && profileForStamp(stamp)) || fallback;
}

// Drop-folder labels: a file directly inside a folder named after a channel IS that channel (beats the
// profile log). "<channel>-nocam" labels the same channel and marks the facecam as off (no zooms).
const NOCAM = "-nocam";
const parentName = filePath => path.basename(path.dirname(String(filePath || ""))).toLowerCase();
function folderLabel(filePath, channels) {
  let parent = parentName(filePath);
  if (parent.endsWith(NOCAM)) parent = parent.slice(0, -NOCAM.length);
  return (channels || []).map(n => String(n).toLowerCase()).includes(parent) ? parent : null;
}
function folderNoCam(filePath, channels) {
  return parentName(filePath).endsWith(NOCAM) && !!folderLabel(filePath, channels);
}
// Source folders for a capture root: the root + its channel-named subfolders that exist.
function labelDirs(root, channels) {
  const out = [root];
  for (const n of channels || []) {
    for (const d of [path.join(root, n), path.join(root, n + NOCAM)]) {
      try { if (fs.statSync(d).isDirectory()) out.push(d); } catch {}
    }
  }
  return out;
}

// ── 7. text model ────────────────────────────────────────────────────────────
// ONE model layer for every text-model caller (titles, descriptions, thumbnail hooks, clip
// scoring). Owns the backend list, timeouts, the reachability check for models on another PC, and output
// cleanup. Change model behaviour HERE, not per caller.
// Backends: config.titlegen.backends, tried in order by callers; `enabled: false` = skipped.
// Local backends get a long timeout (a cold NPU model load takes seconds, and aborting mid-load leaves
// Lemonade busy so every later backend times out too). Remote backends are pinged first with a short
// probe; a down one is skipped and remembered for a minute. A backend that TIMES OUT is skipped for
// timeoutCooldownMs. Tunables (config.titlegen): localTimeoutMs (60000), remoteTimeoutMs (30000),
// probeTimeoutMs (2000), probeCacheMs (60000), timeoutCooldownMs (600000); per backend: timeoutMs.
const TG = config.titlegen || {};
const LOCAL_TIMEOUT_MS    = TG.localTimeoutMs  || 60000;
const REMOTE_TIMEOUT_MS   = TG.remoteTimeoutMs || 30000;
const PROBE_TIMEOUT_MS    = TG.probeTimeoutMs  || 2000;
const PROBE_CACHE_MS      = TG.probeCacheMs    || 60000;
const TIMEOUT_COOLDOWN_MS = TG.timeoutCooldownMs ?? 600000;

function resolveBackends() {
  const valid = (Array.isArray(TG.backends) ? TG.backends : [])
    .filter(b => b && b.url && b.model && b.enabled !== false)
    .map(b => ({ name: b.name || b.url, url: b.url, model: b.model, maxTokens: b.maxTokens, timeoutMs: b.timeoutMs, noThink: !!b.noThink }));
  if (valid.length) return valid;
  const lem = config.lemonade || {};
  return [{ name: "lemonade", url: `http://localhost:${lem.port || 13305}/v1/chat/completions`, model: lem.models?.qwen || "qwen3.5-4b-FLM" }];
}
const BACKENDS = resolveBackends();

const isLocal = b => /\/\/(localhost|127\.0\.0\.1)[:/]/i.test(b.url);
const timeoutFor = b => b.timeoutMs || (isLocal(b) ? LOCAL_TIMEOUT_MS : REMOTE_TIMEOUT_MS);

// Remote reachability: GET <base>/models with a short timeout, cached per PROBE_CACHE_MS.
const probeCache = new Map();   // url -> { up, at }
function markDown(b) { if (!isLocal(b)) probeCache.set(b.url, { up: false, at: Date.now() }); }
async function isReachable(b) {
  if (isLocal(b)) return true;
  const hit = probeCache.get(b.url);
  if (hit && Date.now() - hit.at < PROBE_CACHE_MS) return hit.up;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  let up = false;
  try { up = (await fetch(b.url.replace(/\/chat\/completions\/?$/, "/models"), { signal: ctl.signal })).ok; } catch { up = false; }
  finally { clearTimeout(timer); }
  probeCache.set(b.url, { up, at: Date.now() });
  return up;
}

// Strip model scaffolding: reasoning blocks (closed OR cut off by max_tokens), a leading label
// ("Title:", "Sure, here's:"), wrapping quotes/markdown. Default keeps the LAST line (titles);
// { multiline: true } keeps every line joined (descriptions).
function sanitize(s, opts = {}) {
  if (!s) return "";
  const lines = String(s)
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/i, " ")          // unclosed = reasoning cut off -> nothing usable
    .replace(/<\/?think>/gi, " ")
    .split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (!lines.length) return "";
  return (opts.multiline ? lines.join(" ") : lines[lines.length - 1])
    .replace(/^\s*(caption|title|answer|output|result|option|description|hook)s?\s*[:\-]\s*/i, "")
    .replace(/^\s*(sure[^:]{0,40}:|here(?:'|’)?s[^:]{0,40}:|here is[^:]{0,40}:)\s*/i, "")
    .replace(/^[\s"'`*_>#•\-“”]+/, "").replace(/[\s"'`*_“”]+$/, "")
    .replace(/\s{2,}/g, " ").trim();
}

// Timeout cooldown, keyed by backend name (several local backends share one Lemonade URL).
const cooldownUntil = new Map();   // backend name -> epoch ms
function coolDown(b) {
  if (TIMEOUT_COOLDOWN_MS <= 0) return;
  cooldownUntil.set(b.name, Date.now() + TIMEOUT_COOLDOWN_MS);
  console.warn(`[llm] ${b.name} timed out - skipping it for ${Math.round(TIMEOUT_COOLDOWN_MS / 60000)} min.`);
}

// One chat call. Throws on unreachable / timeout / cooling down / error / empty (the caller's signal
// to roll to the next backend). Returns sanitized text.
async function chat(backend, system, user, opts = {}) {
  const until = cooldownUntil.get(backend.name);
  if (until && Date.now() < until) throw new Error(`skipped - timed out recently (cooling down ${Math.ceil((until - Date.now()) / 60000)} more min)`);
  if (!(await isReachable(backend))) throw new Error(`unreachable (no answer to a ${PROBE_TIMEOUT_MS}ms ping)`);
  const limit = timeoutFor(backend);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), limit);
  try {
    const res = await fetch(backend.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: backend.model,
        messages: [{ role: "system", content: system }, ...(opts.history || []), { role: "user", content: backend.noThink ? `${user} /no_think` : user }],
        max_tokens: (opts.maxTokens ?? backend.maxTokens ?? 24) + (backend.noThink ? 16 : 0),
        temperature: opts.temperature ?? 0.4,
      }),
      signal: ctl.signal,
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    const out = sanitize(data?.choices?.[0]?.message?.content, { multiline: !!opts.multiline });
    if (!out) throw new Error("Empty response");
    return out;
  } catch (err) {
    if (err.name === "AbortError") { markDown(backend); coolDown(backend); throw new Error(`timed out after ${limit}ms`); }
    if (/fetch failed|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT/i.test(String(err.message))) markDown(backend);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Ask each backend in turn: attempt(backend) returns a result, or null to try the next one.
// A thrown error is logged as "[tag] Backend <name> failed: ..." and rolls on. null if all fail.
async function firstFromBackends(tag, attempt) {
  for (const backend of BACKENDS) {
    try {
      const out = await attempt(backend);
      if (out != null) return out;
    } catch (err) {
      console.warn(`[${tag}] Backend ${backend.name} failed: ${err.message} - trying next.`);
    }
  }
  return null;
}

module.exports = {
  loadEnv,
  VIDEO_ENC, DAY_MS, pad2, dayKey, clock, posNum, readJson, writeJson, die, channelOutputDir, platformName, readPastedPaths, collectRunTargets,
  fileLog,
  notify,
  execFile, execFileSync, limitMsFor, durationOf, sumTerms,
  readProfileLog, currentProfileWord, stampFromName, profileForStamp, profileForClip, folderLabel, folderNoCam, labelDirs,
  BACKENDS, chat, sanitize, isReachable, firstFromBackends,
};

// ── CLI: node common.js notify [--test | "message" | --fail <key> <text>] ───────
if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd !== "notify") die('Usage: node common.js notify [--test | "message" | --fail <key> <text>]');
  if (args[0] === "--fail") {
    failureThrottled(args[1] || "manual", args.slice(2).join(" ") || "failure").then(() => process.exit(0));
  } else {
    const arg = args.join(" ").trim();
    const msg = arg === "" || arg === "--test" ? "✅ Clipper Telegram test — " + new Date().toLocaleString() : arg;
    send(msg).then((ok) => {
      console.log(ok ? ">> Sent. Check your phone." : ">> Not sent. Open .env and confirm TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are filled in.");
      process.exit(ok ? 0 : 1);
    });
  }
}
