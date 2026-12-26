// pcloud.js — hand finished outputs from C: to the pCloud Drive tree (P:).
//
// Encodes run on C: in a WORK mirror of the final tree. place() moves a finished file + its
// sidecars into the final folder on P: (copy -> verify size + ffprobe duration -> delete the C:
// copy). If P: is missing (pCloud app closed) or the copy fails verification, the files go to a
// PENDING mirror on C: instead, and sweep() moves them over once P: is back. Paths that are not
// under config.pcloud.root (e.g. outputDirs still on C:) are left exactly as before: a plain move.
//
//   work:    <workDir>/<path relative to root>      (in-progress encodes, C:)
//   pending: <pendingDir>/<path relative to root>   (finished, waiting for P:, C:)
//   final:   <root>/<relative path>                 (P:\Public Folder\clipper\...)
const fs   = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const config = require("./config");

const PC = config.pcloud || {};
const ROOT    = path.resolve(PC.root       || "P:/Public Folder/clipper");
const WORK    = path.resolve(PC.workDir    || path.join(require("os").homedir(), "Videos/_pcloud/work"));
const PENDING = path.resolve(PC.pendingDir || path.join(require("os").homedir(), "Videos/_pcloud/pending"));
const FFPROBE = config.ffprobePath || "ffprobe";
const LOCK    = path.join(__dirname, "state", "pcloud-sweep.lock");
const LOCK_STALE_MS = 30 * 60 * 1000;
// Files that travel with an output (same basename). JSON goes LAST so readers (queue scanners,
// the uploader) never see a sidecar before its video is complete.
const SIDE_EXTS = [".thumb.jpg", ".srt", ".txt", ".ass", ".json"];

const log  = (m) => console.log(`[pcloud] ${m}`);
const warn = (m) => console.warn(`[pcloud] ${m}`);

function under(p, root) {
  const r = path.relative(root, path.resolve(p));
  return !!r && !r.startsWith("..") && !path.isAbsolute(r);
}
const isFinal = (p) => under(p, ROOT);
const rel = (p) => path.relative(ROOT, path.resolve(p));

// P: mounted and the root folder reachable (created on first use).
function available() {
  try {
    if (!fs.existsSync(path.parse(ROOT).root)) return false;
    fs.mkdirSync(ROOT, { recursive: true });
    return fs.statSync(ROOT).isDirectory();
  } catch { return false; }
}

// Where to encode a file whose final home is finalPath. Unchanged when not under root.
function workPath(finalPath) {
  if (!isFinal(finalPath)) return finalPath;
  const p = path.join(WORK, rel(finalPath));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
}
function pendingPath(finalPath) { return path.join(PENDING, rel(finalPath)); }

// The mp4 plus every sidecar that exists next to it, mp4 first and .json last.
function group(mp4) {
  const base = mp4.replace(/\.mp4$/i, "");
  return [mp4, ...SIDE_EXTS.map(x => base + x)].filter(p => fs.existsSync(p));
}
function retarget(file, srcMp4, destMp4) {
  return destMp4.replace(/\.mp4$/i, "") + file.slice(srcMp4.replace(/\.mp4$/i, "").length);
}

function probeDuration(p) {
  return new Promise((res) => execFile(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p],
    { timeout: 120000 }, (err, out) => res(err ? null : parseFloat(String(out).trim()))));
}
async function verified(src, dest) {
  try { if (fs.statSync(src).size !== fs.statSync(dest).size) return false; } catch { return false; }
  if (!/\.mp4$/i.test(src)) return true;
  const [a, b] = await Promise.all([probeDuration(src), probeDuration(dest)]);
  return a != null && b != null && Math.abs(a - b) < 0.5;
}

function moveLocal(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.renameSync(src, dest); }
  catch { fs.copyFileSync(src, dest); fs.unlinkSync(src); }
}

// Copy a group onto P:, verify every file, then delete the C: copies. Any failure removes the
// partial P: copies and returns false (the C: files are untouched).
async function copyGroupToFinal(srcMp4, destMp4) {
  const files = group(srcMp4);
  const done = [];
  try {
    fs.mkdirSync(path.dirname(destMp4), { recursive: true });
    for (const f of files) {
      const d = retarget(f, srcMp4, destMp4);
      await fs.promises.copyFile(f, d);   // async: a multi-GB copy must not stall the event loop
      done.push(d);
      if (!(await verified(f, d))) throw new Error(`verify failed: ${path.basename(d)}`);
    }
  } catch (e) {
    for (const d of done) { try { fs.unlinkSync(d); } catch {} }
    warn(`copy to P: failed for ${path.basename(srcMp4)}: ${e.message}`);
    return false;
  }
  for (const f of files) { try { fs.unlinkSync(f); } catch {} }
  return true;
}

// Move a finished output (srcMp4 + sidecars) to destMp4. Returns
//   { path, final: true }  - it is on P: at destMp4 (or destMp4 isn't a pCloud path: plain move)
//   { path, final: false } - P: unavailable/failed; parked in the pending mirror on C:
async function place(srcMp4, destMp4) {
  // Not a pCloud destination, or already on P: (approve/reroute within the tree): plain move.
  if (!isFinal(destMp4) || isFinal(srcMp4)) {
    for (const f of group(srcMp4)) moveLocal(f, retarget(f, srcMp4, destMp4));
    return { path: destMp4, final: true };
  }
  if (available() && await copyGroupToFinal(srcMp4, destMp4)) return { path: destMp4, final: true };
  const pend = pendingPath(destMp4);
  if (path.resolve(pend) !== path.resolve(srcMp4)) for (const f of group(srcMp4)) moveLocal(f, retarget(f, srcMp4, pend));
  log(`P: unavailable - parked ${path.basename(destMp4)} on C: (moves when P: is back).`);
  return { path: pend, final: false };
}

// ── raw cleanup once an output is final ──────────────────────────────────────
function recycleToBin(filePath) {
  try {
    const { execFileSync } = require("child_process");
    const esc = String(filePath).replace(/'/g, "''");
    execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${esc}','OnlyErrorDialogs','SendToRecycleBin')`],
      { stdio: "ignore" });
    return true;
  } catch { return false; }
}
// Should the raw source go to the Recycle Bin now that this output sits at finalMp4?
//   shorts: only when it landed in an upload-queue (held/_review/_no-speech/QC-hold keep the raw)
//   long-form: only a "ready" cut with no QC hold (review/held keep the raw)
function rawRecyclable(finalMp4, sidecar) {
  if (!sidecar || sidecar.qc) return false;
  if (sidecar.kind === "longform") return sidecar.status === "ready";
  return path.basename(path.dirname(finalMp4)).toLowerCase() === "upload-queue";
}
// Recycle the raw + its transcript intermediates (same set the uploader clears after posting).
// The VOD's .longform.json marker stays as the record that it was edited.
function recycleRaw(sidecar) {
  const src = sidecar && sidecar.source && sidecar.source.filePath;
  if (!src) return 0;
  const norm = path.normalize(String(src));
  const base = norm.replace(/\.mp4$/i, "");
  let n = 0;
  for (const p of [norm, base + ".srt", base + ".txt", base + ".words.json"]) {
    try { if (fs.existsSync(p) && recycleToBin(p)) n++; } catch {}
  }
  if (n) log(`Raw recycled: ${path.basename(norm)} (${n} file(s)).`);
  return n;
}
function readSidecar(mp4) { try { return JSON.parse(fs.readFileSync(mp4.replace(/\.mp4$/i, ".json"), "utf8")); } catch { return null; } }
// After place(): recycle the raw if the output is on P: and the rules allow it.
// config.pcloud.recycleRaws (off by default): false = keep every raw.
// While pruneAfterPost is on (the default) this never recycles: the raw goes only once its clip is on
// every platform (qc.prunePosted), not when the output reaches the queue.
function afterPlaced(result) {
  if (PC.recycleRaws !== true || config.pruneAfterPost !== false) return 0;
  if (!result || !result.final || !isFinal(result.path)) return 0;
  const sc = readSidecar(result.path);
  return rawRecyclable(result.path, sc) ? recycleRaw(sc) : 0;
}

// ── sweep: pending (C:) -> P: ────────────────────────────────────────────────
function lock() {
  try { fs.mkdirSync(path.dirname(LOCK), { recursive: true }); fs.writeFileSync(LOCK, String(process.pid), { flag: "wx" }); return true; }
  catch {
    try { if (Date.now() - fs.statSync(LOCK).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(LOCK); return lock(); } } catch {}
    return false;
  }
}
function unlock() { try { fs.unlinkSync(LOCK); } catch {} }
function walk(dir, out = []) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.mp4$/i.test(e.name)) out.push(p);
  }
  return out;
}
function pruneEmpty(dir) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) if (e.isDirectory()) pruneEmpty(path.join(dir, e.name));
  if (path.resolve(dir) !== PENDING) { try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {} }
}
// Moves every complete pending output (mp4 + .json) to its final folder. One sweeper at a time
// across processes (lock file). Returns the number moved.
async function sweep() {
  if (!fs.existsSync(PENDING) || !available() || !lock()) return 0;
  let moved = 0;
  try {
    for (const mp4 of walk(PENDING)) {
      if (!fs.existsSync(mp4.replace(/\.mp4$/i, ".json"))) continue;   // incomplete group
      const dest = path.join(ROOT, path.relative(PENDING, mp4));
      if (fs.existsSync(dest)) { warn(`skip ${path.basename(mp4)}: already on P:`); continue; }
      if (await copyGroupToFinal(mp4, dest)) { moved++; afterPlaced({ path: dest, final: true }); }
    }
    pruneEmpty(PENDING);
  } finally { unlock(); }
  if (moved) log(`Swept ${moved} pending output(s) to P:.`);
  return moved;
}
function startSweeper() {
  const ms = (Number(PC.sweepMinutes) > 0 ? Number(PC.sweepMinutes) : 5) * 60000;
  const run = () => sweep().catch(e => warn(`sweep failed: ${e.message}`));
  run();
  return setInterval(run, ms);
}

module.exports = { ROOT, WORK, PENDING, available, isFinal, workPath, pendingPath, place, afterPlaced,
  rawRecyclable, recycleRaw, sweep, startSweeper };
