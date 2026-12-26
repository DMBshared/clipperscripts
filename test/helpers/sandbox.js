// Test sandbox: points the clipper + poster at a temp folder and stubs everything that would touch the
// real machine. Load it BEFORE requiring any clipper/uploader module (tests require it first; child
// processes get it with `node -r test/helpers/sandbox.js`).
//   - every output folder, the Captures folder, the long-form folder and the pCloud root -> the temp folder
//   - state files (clipper/state, uploader/state) read/written through common.readJson/writeJson -> temp
//   - Telegram (common.notify) -> recorded, nothing sent
//   - ffprobe -> durations from setDuration(); PowerShell Recycle Bin -> the file is deleted and recorded
// No network, no real uploads, no ffmpeg. The repo's own config.json is changed only in memory.
const fs   = require("fs");
const os   = require("os");
const path = require("path");
const cp   = require("child_process");

const REPO = path.resolve(__dirname, "..", "..");
const ROOT = process.env.CLIPPER_TEST_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), "clipper-test-"));
process.env.CLIPPER_TEST_ROOT = ROOT;
process.env.VOICE_GATE = "on";
process.env.SOCIAL_STATE_DIR = path.join(ROOT, "state", "social");
const at = (...p) => path.join(ROOT, ...p);

// ── config (in memory only) ─────────────────────────────────────────────────
const config = require(path.join(REPO, "clipper", "config"));
config.outputDir = at("out", "default");
for (const n of Object.keys(config.channels || {})) config.channels[n].outputDir = at("out", n);
config.watchPaths = [at("watch")];
config.longform = config.longform || {};
config.longform.outputDir = at("longform");
config.longform.clips = { ...(config.longform.clips || {}), outputDir: at("Captures") };
config.pcloud = { ...(config.pcloud || {}), root: at("pcloud"), workDir: at("pcloud-work"), pendingDir: at("pcloud-pending"), recycleRaws: false };
config.ffmpegPath = at("bin", "ffmpeg");
config.ffprobePath = at("bin", "ffprobe");
delete config.minShortSeconds;
if (process.env.CLIPPER_TEST_PRUNE_OFF) config.pruneAfterPost = false; else delete config.pruneAfterPost;

// ── state files + Telegram ──────────────────────────────────────────────────
const common = require(path.join(REPO, "clipper", "common.js"));
const STATE_DIRS = [path.join(REPO, "clipper", "state"), path.join(REPO, "uploader", "state")];
function remap(p) {
  const r = path.resolve(String(p));
  for (const d of STATE_DIRS) {
    if (r === d || r.startsWith(d + path.sep)) return path.join(ROOT, "state", path.basename(path.dirname(d)), path.relative(d, r));
  }
  return p;
}
const realRead = common.readJson, realWrite = common.writeJson;
common.readJson  = (p, fallback) => realRead(remap(p), fallback);
common.writeJson = (p, obj, indent) => realWrite(remap(p), obj, indent);
const notified = [];
for (const k of Object.keys(common.notify)) {
  if (typeof common.notify[k] === "function") common.notify[k] = async (...a) => { notified.push([k, ...a]); return true; };
}

// ── ffprobe + Recycle Bin ───────────────────────────────────────────────────
const durations = new Map();   // resolved path -> seconds (missing = ffprobe fails)
const recycled = [];           // paths "sent to the Recycle Bin"
const realExecFileSync = cp.execFileSync;
cp.execFileSync = function (cmd, args, opts) {
  if (cmd === config.ffprobePath) {
    const file = path.resolve(args[args.length - 1]);
    if (!durations.has(file)) throw new Error("ffprobe stub: no duration for " + file);
    return Buffer.from(String(durations.get(file)) + "\n");
  }
  if (cmd === "powershell") {
    const m = String(args[args.length - 1]).match(/DeleteFile\('((?:[^']|'')*)'/);
    if (!m) throw new Error("powershell stub: unexpected command");
    const file = m[1].replace(/''/g, "'");
    if (!path.resolve(file).startsWith(ROOT + path.sep)) throw new Error("recycle stub: refused a path outside the sandbox: " + file);
    fs.unlinkSync(file);
    recycled.push(path.resolve(file));
    return Buffer.alloc(0);
  }
  return realExecFileSync.apply(this, arguments);
};

// ── helpers ─────────────────────────────────────────────────────────────────
function write(p, body = "x") { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; }
function writeJsonFile(p, obj) { return write(p, JSON.stringify(obj, null, 2)); }
const readJsonFile = p => JSON.parse(fs.readFileSync(p, "utf8"));
// A raw source (replay) with its transcript files, in the watch folder.
function makeSource(name) {
  const mp4 = write(at("watch", "channel-1", name + ".mp4"));
  write(at("watch", "channel-1", name + ".srt"));
  write(at("watch", "channel-1", name + ".txt"));
  return mp4;
}
// A finished clip (mp4 + thumb + sidecar) in dir. Returns { videoPath, metaPath, sidecar }.
function makeClip(dir, name, sidecar) {
  const videoPath = write(path.join(dir, name + ".mp4"));
  write(path.join(dir, name + ".thumb.jpg"));
  const metaPath = writeJsonFile(path.join(dir, name + ".json"), sidecar);
  return { videoPath, metaPath, sidecar };
}
const YT_ID = "dQw4w9WgXcQ";   // shape of a real 11-character YouTube id
function postedSidecar(sourcePath, extra = {}) {
  return {
    title: extra.title || "test clip",
    source: { filePath: sourcePath.replace(/\\/g, "/"), filename: path.basename(sourcePath, ".mp4") },
    routing: { channel: "channel-1", brand: "brand-a", platforms: ["youtube"], destinations: [] },
    uploads: { youtube: { status: "success", attempts: 1, lastError: null, videoId: YT_ID } },
    ...extra,
  };
}
// Captures console output while fn runs.
async function captureLogs(fn) {
  const lines = [], orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(`${k}: ${a.join(" ")}`);
  try { await fn(); } finally { Object.assign(console, orig); }
  return lines;
}
function cleanup() { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} }

module.exports = {
  REPO, ROOT, at, config, notified, durations, recycled,
  setDuration: (p, sec) => durations.set(path.resolve(p), sec),
  write, writeJsonFile, readJsonFile, makeSource, makeClip, postedSidecar, YT_ID, captureLogs, cleanup,
  stateFile: (side, name) => path.join(ROOT, "state", side, name),
};
