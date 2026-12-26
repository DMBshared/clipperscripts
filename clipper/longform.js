// longform.js — standalone long-form pipeline.
//
// Watches HorizontalCaptures for date-only VOD recordings (NOT Replay clips),
// top-and-tails them on spoken cue phrases, cuts dead air from the middle via the
// clipper's computeRemovals(), does ONE ffmpeg pass (horizontal, as-shot:
// no crop / captions / music), then writes the finished video + sidecar and marks it READY.
// Every VOD's scored ~1-min blocks ALSO become clips (makeClips) that land in
// config.longform.clips.outputDir\<channel>\ as "Replay ..." files, for the clipper to edit like replays.
// Posting is the separate uploader's job (Videos\uploader): it picks up READY sidecars.
//
// Runs on its own process. Never touches the clipper's active-profile or rotation
// state. Reuses whisper, compress as plain imports. Never posts.
//
// Scheduling:
//   - Normal: only runs during the quiet window (config.longform.quietStart..quietEnd),
//     sweeping every checkIntervalMinutes so the two pipelines never run a model at once.
//   - Manual override: `run.bat now` drops a `run-now.flag`; the loop picks it up within
//     a few seconds, runs ONE immediate pass ignoring quiet hours, then returns to the
//     normal loop. The file-stability wait still applies (never grabs a live recording).
//
// Profile routing (manual, reliable): reads one word from current-profile.txt
// (a channel id) as the channel, then round-robins each VOD across that channel's accounts
// (config.brands) on its OWN pointer (state/rotation-longform.json), separate from the
// shorts rotation. set-channel.bat writes that file.

const { VIDEO_ENC, fileLog, execFile, execFileSync, profileForStamp, stampFromName, folderLabel, folderNoCam, labelDirs, notify, sumTerms, collectRunTargets } = require("./common");
fileLog("longform");

const fs   = require("fs");
const os   = require("os");
const path = require("path");

const config   = require("./config");
const whisper  = require("./whisper");
const { computeRemovals, gateByEnergy, remapBleeps } = require("./clipper");
const { titleLedger, CORRECTIONS, describeOneLine, wholeVideoTitle, summarizeTitle, capWords, stripHashtags, buildDescription, thumbnailHook } = require("./titles");
const { targetSeconds, zoomGraph, detectMotion, replayWindows, scoreVOD, selectSegments, capBlocks, ModelDownError, scoreBlocks, pickClips, pickBestClips, pickJumps, jumpWindow, dims, coldOpenFromCut, applyJumpCuts } = require("./highlights");
const CHANNELS = Object.keys(config.channels || {});
const qc = require("./qc");
const pcloud = require("./pcloud");

const L = config.longform || {};
const WATCH_PATH   = L.watchPath || (config.watchPaths || []).find(p => /Horizontal/i.test(p));
const OUTPUT_DIR   = L.outputDir || path.join(require("os").homedir(), "Videos/FullVideos");
const PROFILE_FILE = path.join(__dirname, L.profileFile || "current-profile.txt");
const FLAG_FILE    = path.join(__dirname, "run-now.flag");
const FFMPEG       = config.ffmpegPath;
const FFPROBE      = config.ffprobePath;

const MIN_FLOOR_SEC   = L.minFloorSeconds     ?? 480;
// Walk-away silence: only near-total silence (paused + walked away) lasting at least WALKAWAY_MIN
// seconds is cut. Normal pauses are far louder/shorter and never match. config.longform.walkaway.
const WALKAWAY_DB  = (L.walkaway && L.walkaway.noiseDb) ?? -80;
const WALKAWAY_MIN = (L.walkaway && L.walkaway.minSec)  ?? 15;
const STABILITY_MIN   = L.stabilityMinutes    ?? 10;
const QUIET_START     = L.quietStart          ?? 0;   // midnight-5 AM: no new VOD starts after it ends
const QUIET_END       = L.quietEnd            ?? 5;
const CHECK_EVERY_MIN = L.checkIntervalMinutes ?? 15;
const CUES            = L.cues || { start: [], wrap: [] };
const COMPRESS_OPTS   = {
  gapThreshold: L.gapThreshold ?? 3,
  buffer:       L.buffer       ?? 1,
  minCut:       L.minCut       ?? 0.5,
};
const ENERGY_OPTS = {
  spikeMargin: L.energySpikeMargin ?? 6,   // LU above local ambient = a reaction, keep the gap
  localWindow: L.energyLocalWindow ?? 30,  // s of context used for the local ambient baseline
  baselinePct: L.energyBaselinePct ?? 0.5, // percentile for the ambient baseline (0.5 = median)
  minReaction: L.energyMinReaction ?? 0.4, // sustained secs above threshold to count as a reaction
  minCut:      L.minCut            ?? 0.5,
};

// Highlight scorer (opt-in via config.longform.scorer.enabled). OFF = today's trim path,
// byte-for-byte. ON = keep-the-good/drop-the-boring selection to an anchor-curve target.
const S = L.scorer || {};
const SCORER = {
  enabled:         !!S.enabled,
  binSize:         S.binSize ?? 3,
  motionFps:       S.motionFps ?? 2,
  replayBufferSec: S.replayBufferSec ?? 60,
  pad:             S.pad ?? 2,
  anchors:         S.anchors || [[20, 10], [30, 15], [60, 20], [120, 35], [300, 60]],
  weights:         S.weights || {},
};

const POLL_MS = 5000; // how often we check the flag / scheduling clock

let running = false;
let lastScheduledSweep = 0;
let lastIdleLog = 0;

// ── logging ──────────────────────────────────────────────────────────────────
function log(msg)  { console.log(`[longform] ${msg}`); }
function warn(msg) { console.warn(`[longform] ${msg}`); }

// ── scheduling ────────────────────────────────────────────────────────────────
function isQuietHours(now = new Date()) {
  const h = now.getHours() + now.getMinutes() / 60;
  if (QUIET_START === QUIET_END) return true;               // 24h window
  if (QUIET_START < QUIET_END)   return h >= QUIET_START && h < QUIET_END;
  return h >= QUIET_START || h < QUIET_END;                 // wraps past midnight
}

// ── profile routing ────────────────────────────────────────────────────────────
function readProfileWord() {
  try {
    const raw = fs.readFileSync(PROFILE_FILE, "utf8").trim().toLowerCase();
    if (raw) return raw;
  } catch { /* fall through to default */ }
  return CHANNELS[0];
}

// The channel active when this VOD started. VOD basenames ARE their start timestamp
// ("YYYY-MM-DD HH-MM-SS"); profileForStamp (shared via common.js) finds the last
// switch at or before it. Returns null if the log has nothing that early.
function profileForVod(basename) {
  return profileForStamp(stampFromName(basename));
}

// Resolve the channel for a VOD: prefer the record-time profile from the log; fall back to
// current-profile.txt (whatever is set now) if the log has no matching entry. Must be a channel
// in config.channels; anything else falls back to the first one.
function resolveProfile(basename, override) {
  const word = override || profileForVod(basename) || readProfileWord();
  if (!(config.channels && config.channels[word])) {
    warn(`Unknown channel "${word}" — falling back to ${CHANNELS[0]}.`);
    return { word: CHANNELS[0] };
  }
  return { word };
}

// ── long-form account routing ─────────────────────────────
// Long-form spreads across the SAME per-brand channels as the shorts (a channel hosts both
// formats), round-robined per channel. Its OWN pointer lives in state/rotation-longform.json so
// a long-form post never nudges the shorts assignment or vice versa.
const LF_ROTATION_PATH = path.join(__dirname, "state", "rotation-longform.json");
function brandsForChannel(channel) {
  const brands = config.brands || {};
  return Object.keys(brands).filter(k => brands[k] && brands[k].channel === channel);
}
function nextBrand(channel) {
  const brands = brandsForChannel(channel);
  if (!brands.length) return null;
  let state = {};
  try { state = JSON.parse(fs.readFileSync(LF_ROTATION_PATH, "utf8")); } catch { state = {}; }
  if (!state.roundRobin || typeof state.roundRobin !== "object") state.roundRobin = {};
  const prev = Number.isInteger(state.roundRobin[channel]) ? state.roundRobin[channel] : -1;
  const idx  = (prev + 1) % brands.length;
  state.roundRobin[channel] = idx;
  try {
    const dir = path.dirname(LF_ROTATION_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LF_ROTATION_PATH, JSON.stringify(state, null, 2), "utf8");
  } catch (e) { warn(`Could not persist long-form rotation: ${e.message}`); }
  return brands[idx];
}

// Resolve the brand for a VOD, memoized to a pending marker so a retry reuses it (no re-advance
// of the rotation pointer, no duplicate output). First run picks the next brand and records it.
function resolveBrandForVod(vodPath, channel) {
  const pend = vodPath.replace(/\.mp4$/i, ".longform.pending.json");
  try { const p = JSON.parse(fs.readFileSync(pend, "utf8")); if (p && p.brand) return p.brand; } catch {}
  const b = nextBrand(channel);
  if (!b) return null;
  try { fs.writeFileSync(pend, JSON.stringify({ brand: b, at: new Date().toISOString() }, null, 2), "utf8"); } catch {}
  return b;
}

// ── ffprobe ─────────────────────────────────────────────────────────────────
function ffprobeDuration(file) {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE,
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=nokey=1:noprint_wrappers=1", file],
      (err, stdout) => {
        if (err) return reject(err);
        const d = parseFloat(String(stdout).trim());
        if (!isFinite(d)) return reject(new Error("could not read duration"));
        resolve(d);
      });
  });
}

// ── loudness envelope (layer 2) ────────────────────────────────────
// Walk-away silence spans [[s, e], ...] via ffmpeg silencedetect at WALKAWAY_DB for >= WALKAWAY_MIN s.
// Audio-only scan. On failure returns [] -> nothing is cut (never eats content on error).
function detectWalkaway(input) { return detectQuiet(input, WALKAWAY_DB, WALKAWAY_MIN); }

// Spans quieter than `db` for at least `minSec` seconds (ffmpeg silencedetect, audio only).
// Shared by walk-away removal and the "light" / "full" edits. On failure returns [] -> nothing is cut.
function detectQuiet(input, db, minSec) {
  return new Promise((resolve) => {
    const args = ["-hide_banner", "-nostats", "-vn", "-i", input,
      "-af", `silencedetect=noise=${db}dB:d=${minSec}`, "-f", "null", "-"];
    execFile(FFMPEG, args, { maxBuffer: 64 * 1024 * 1024 }, (err, _o, stderr) => {
      const spans = []; let cur = null;
      for (const line of String(stderr || "").split(/\r?\n/)) {
        const a = line.match(/silence_start:\s*(-?[0-9.]+)/);
        const b = line.match(/silence_end:\s*(-?[0-9.]+)/);
        if (a) cur = Math.max(0, parseFloat(a[1]));
        else if (b && cur != null) { spans.push([cur, parseFloat(b[1])]); cur = null; }
      }
      if (cur != null) spans.push([cur, Infinity]);          // silent through the end of the file
      if (err && !spans.length) warn(`walk-away scan failed: ${err.message} - nothing cut for silence this pass.`);
      resolve(spans);
    });
  });
}

// Room silence level for a VOD: the given low percentile of its momentary loudness (digital-silence
// samples below -120 ignored). Used by the "light" and "full" edits as the "nothing is happening" baseline.
function roomFloor(envelope, pct) {
  const v = (envelope || []).map(p => p[1]).filter(x => isFinite(x) && x > -120).sort((a, b) => a - b);
  return v.length ? v[Math.floor(pct * (v.length - 1))] : -70;
}

// Remove spans from keep-segments: [[s,e],...] minus [[s,e],...] -> what's left (pieces < 0.5s dropped).
function subtractSpans(segs, spans) {
  let out = segs.map(x => x.slice());
  for (const [rs, re] of spans) {
    const next = [];
    for (const [s, e] of out) {
      if (re <= s || rs >= e) { next.push([s, e]); continue; }
      if (rs > s) next.push([s, rs]);
      if (re < e) next.push([re, e]);
    }
    out = next;
  }
  return out.filter(([s, e]) => e - s >= 0.5);
}

// Length ratio (edit "tight"): target length from the anchor curve (config.longform.scorer.anchors,
// [recording min, target min]: 20->10, 30->15, 60->20, 120->35, 300->60). If the edit is longer,
// drop the QUIETEST kept segments (mean loudness) until it lands near the target. Never pads a
// short one and never cuts below the 8-min floor. Returns { segs, dropped, kept, capSec }.
function lengthRatioTrim(segs, envelope, duration) {
  const capSec = Math.max(targetSeconds(duration, SCORER.anchors), MIN_FLOOR_SEC);
  let kept = segs.reduce((a, [s, e]) => a + (e - s), 0);
  if (kept <= capSec + 1) return { segs, dropped: 0, kept, capSec };
  const meanLoud = ([s, e]) => {
    const pts = (envelope || []).filter(p => p[0] >= s && p[0] <= e).map(p => p[1]);
    return pts.length ? pts.reduce((a, b) => a + b, 0) / pts.length : -Infinity;
  };
  const ranked = segs.map(seg => ({ seg, len: seg[1] - seg[0], loud: meanLoud(seg) })).sort((a, b) => a.loud - b.loud);
  const removeSet = new Set();
  for (const r of ranked) {
    if (kept <= capSec + 1) break;
    if (kept - r.len < MIN_FLOOR_SEC) continue;
    removeSet.add(r.seg); kept -= r.len;
  }
  return { segs: segs.filter(seg => !removeSet.has(seg)), dropped: removeSet.size, kept, capSec };
}

// Sample momentary loudness across the VOD via ffmpeg ebur128 (~10 Hz). Returns
// [[t, M], ...] (M in LUFS; only ever compared relatively). Audio-only (-vn). On failure
// returns [] => the energy gate cuts nothing (safe: never eats content).
function detectLoudness(input) {
  return new Promise((resolve) => {
    const args = ["-hide_banner", "-nostats", "-vn", "-i", input, "-af", "ebur128", "-f", "null", "-"];
    execFile(FFMPEG, args, { maxBuffer: 256 * 1024 * 1024 }, (err, _stdout, stderr) => {
      const env = [];
      for (const line of String(stderr || "").split(/\r?\n/)) {
        const m = line.match(/t:\s*(-?[0-9.]+).*?M:\s*(-?[0-9.]+)/);
        if (m) { const t = parseFloat(m[1]), v = parseFloat(m[2]); if (isFinite(t) && isFinite(v)) env.push([t, v]); }
      }
      if (!env.length && err) warn(`loudness scan failed: ${err.message} — energy gate cuts nothing this pass.`);
      log(`Loudness: ${env.length} samples parsed.`);
      resolve(env);
    });
  });
}

// --- Keep-set: talking + loud moments ---
// The 2x2: keep talking (pauses > PAUSE tightened to jump cuts) + keep loud action/hype
// (envelope above the loudpct percentile); cut only silent-AND-quiet. Returns KEEP segments
// bounded by the cue window [keepStart, keepEnd]. Knobs live in config.longform.keep.
// opts.loudThresh (absolute LUFS) replaces the percentile loudness line; opts.minCut overrides mincut.
function keepSet(words, envelope, keepStart, keepEnd, duration, opts = {}) {
  const g = L.keep || {};
  const PAUSE = g.pause ?? 0.40, LOUD_PCT = g.loudpct ?? 0.70, PAD = g.pad ?? 0.15, MERGE_GAP = g.mergegap ?? 0.40;
  const MIN_CUT = opts.minCut ?? g.mincut ?? 0.30;
  const lo = Math.max(0, keepStart), hi = Math.min(duration, keepEnd);
  const ws = (words || []).filter(w => Array.isArray(w) && typeof w[0] === "number" && typeof w[1] === "number" && w[1] > lo && w[0] < hi);
  const speech = [];
  for (const w of ws) { const s = Math.max(lo, w[0]), e = Math.min(hi, w[1]); const last = speech[speech.length - 1]; if (last && s - last[1] <= PAUSE) last[1] = e; else speech.push([s, e]); }
  const envIn = (envelope || []).filter(p => Array.isArray(p) && p[0] >= lo && p[0] <= hi && isFinite(p[1]));
  const vals = envIn.map(p => p[1]).sort((a, b) => a - b);
  const loudThresh = opts.loudThresh ?? (vals.length ? vals[Math.min(vals.length - 1, Math.floor(LOUD_PCT * (vals.length - 1)))] : Infinity);
  const loud = [];
  for (const [t, v] of envIn) { if (v > loudThresh) { const last = loud[loud.length - 1]; if (last && t - last[1] <= 0.3) last[1] = t; else loud.push([t, t]); } }
  const pad = s => [Math.max(lo, s[0] - PAD), Math.min(hi, s[1] + PAD)];
  const spans = [...speech.map(pad), ...loud.map(pad)].filter(x => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const sp of spans) { const last = merged[merged.length - 1]; if (last && sp[0] - last[1] <= MERGE_GAP) last[1] = Math.max(last[1], sp[1]); else merged.push([sp[0], sp[1]]); }
  // Don't bother cutting gaps shorter than MIN_CUT — bridge the keeps across them.
  const out = [];
  for (const sp of merged) { const last = out[out.length - 1]; if (last && sp[0] - last[1] < MIN_CUT) last[1] = sp[1]; else out.push([sp[0], sp[1]]); }
  return out;
}

// ── eligibility ────────────────────────────────────────────────────────────────
// A VOD is a date-only recording: .mp4, NOT starting "replay", no .longform.json marker
// yet, and untouched for STABILITY_MIN minutes (so we never grab a still-recording file).
function listEligibleVods() {
  if (!WATCH_PATH || !fs.existsSync(WATCH_PATH)) {
    warn(`Watch path missing: ${WATCH_PATH}`);
    return [];
  }
  const now = Date.now();
  const out = [];
  // The watch root AND its channel subfolders (a VOD dropped into one belongs to that channel).
  for (const dir of labelDirs(WATCH_PATH, CHANNELS))
  for (const name of fs.readdirSync(dir)) {
    if (path.extname(name).toLowerCase() !== ".mp4") continue;
    if (name.toLowerCase().startsWith("replay")) continue;         // that's the clipper's job
    const full   = path.join(dir, name);
    const marker = full.replace(/\.mp4$/i, ".longform.json");
    if (recoverInterrupted(full) === "live") continue;   // another run is on it right now
    if (fs.existsSync(marker)) continue;   // any marker (ready/review/held/no-worddata/...) = already edited
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    const ageMin = (now - st.mtimeMs) / 60000;
    if (ageMin < STABILITY_MIN) {
      log(`Holding "${name}" — modified ${ageMin.toFixed(1)}m ago (< ${STABILITY_MIN}m stable).`);
      continue;
    }
    out.push(full);
  }
  // Newest-first (capture timestamp from the filename, mtime fallback) so the freshest VOD is cut
  // first - matching the uploader's newest-first order.
  return out
    .map(f => { let t = qc.parseClipTs(path.basename(f)); if (t == null) { try { t = fs.statSync(f).mtimeMs; } catch (e) { t = 0; } } return { f, t }; })
    .sort((a, b) => b.t - a.t)
    .map(x => x.f);
}

// ── cue matching ─────────────────────────────────────────────────────────────
// wordData is [[start,end,text],...]. Normalize each token to lowercase a-z0-9',
// then slide over the token stream to find a cue phrase. Fuzzy on case/punctuation,
// exact on the actual spoken words.
function norm(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9']/g, ""); }
function phraseTokens(p) { return String(p).toLowerCase().split(/\s+/).map(norm).filter(Boolean); }

function matchAt(toks, pt, i) {
  for (let j = 0; j < pt.length; j++) if (toks[i + j] !== pt[j]) return false;
  return true;
}

// First match of any phrase in `phrases` -> {start,end}, or null.
function findFirst(words, phrases) {
  const toks = words.map(w => norm(w[2]));
  for (const phrase of phrases) {
    const pt = phraseTokens(phrase);
    if (!pt.length) continue;
    for (let i = 0; i + pt.length <= toks.length; i++) {
      if (matchAt(toks, pt, i)) return { start: words[i][0], end: words[i + pt.length - 1][1] };
    }
  }
  return null;
}

// Last match of any phrase across the whole transcript -> {start,end}, or null.
function findLast(words, phrases) {
  const toks = words.map(w => norm(w[2]));
  let best = null;
  for (const phrase of phrases) {
    const pt = phraseTokens(phrase);
    if (!pt.length) continue;
    for (let i = 0; i + pt.length <= toks.length; i++) {
      if (matchAt(toks, pt, i)) {
        const m = { start: words[i][0], end: words[i + pt.length - 1][1] };
        if (!best || m.start > best.start) best = m;
      }
    }
  }
  return best;
}

// ── keep-segments ────────────────────────────────────────────────────────────
// The complement of merged removals within [0,duration] = the segments we keep.
function keepSegments(removals, duration) {
  const segs = [];
  let cursor = 0;
  for (const [s, e] of removals) {
    const rs = Math.max(0, s), re = Math.min(duration, e);
    if (re <= cursor) continue;
    if (rs > cursor) segs.push([cursor, rs]);
    cursor = Math.max(cursor, re);
  }
  if (cursor < duration) segs.push([cursor, duration]);
  return segs.filter(([s, e]) => e - s > 0.05);
}

// Inverse of keepSegments: the removed ranges (complement of kept segs within [0,duration]),
// so bleep spans can be remapped from raw-VOD time into the finished cut's timeline.
function removalsFromSegs(segs, duration) {
  const sorted = (segs || []).slice().sort((a, b) => a[0] - b[0]);
  const rem = []; let cursor = 0;
  for (const [s, e] of sorted) { if (s > cursor) rem.push([cursor, s]); cursor = Math.max(cursor, e); }
  if (cursor < duration) rem.push([cursor, duration]);
  return rem;
}

// ── ffmpeg cut ────────────────────────────────────────────────────────────────
// One pass: trim each keep-segment and concat. As-shot horizontal, no crop/captions/
// music. Encode matches the clipper: config.videoEncoder / aac (+faststart
// for upload-friendly moov placement). The filter graph is written to a script file so a
// many-segment VOD can't blow the Windows command-line length limit.
// CTA overlay: composite a random like/subscribe GIF low-center for a few seconds, as a
// SEPARATE pass on the finished cut (main graph stays untouched). Video is re-encoded to burn
// the GIF; audio is copied so the swear-mutes survive. Guarded: off if config.cta.enabled is
// false, config.longform.cta === false, or no GIF is found. Resolves false when off / no GIF; REJECTS on an ffmpeg error (the VOD then fails).
function pickCtaGif() {
  const dir = config.cta && config.cta.dir;
  if (!dir || !fs.existsSync(dir)) return null;
  const gifs = fs.readdirSync(dir).filter(f => path.extname(f).toLowerCase() === ".gif");
  if (!gifs.length) return null;
  return path.join(dir, gifs[Math.floor(Math.random() * gifs.length)]);
}

function applyCtaOverlay(videoPath) {
  return new Promise((resolve, reject) => {
    const cc = config.cta || {};
    if (!cc.enabled || (config.longform && config.longform.cta === false)) return resolve(false);
    const gif = pickCtaGif();
    if (!gif) return resolve(false);
    const cw = cc.width || 420;
    const cs = cc.start != null ? cc.start : 2.5;
    const cd = cc.duration != null ? cc.duration : 4;
    const cm = cc.bottomMargin != null ? cc.bottomMargin : 70;
    const tmp = path.join(os.tmpdir(), `lf_cta_${Date.now()}.mp4`);
    const args = [
      "-y", "-i", videoPath,
      "-ignore_loop", "0", "-i", gif,
      "-filter_complex",
      `[1:v]scale=${cw}:-2[cta];[0:v][cta]overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-${cm}:enable='between(t,${cs},${(cs + cd).toFixed(2)})'[v]`,
      "-map", "[v]", "-map", "0:a?",
      "-c:a", "copy", ...VIDEO_ENC,
      "-movflags", "+faststart", "-shortest", tmp,
    ];
    execFile(FFMPEG, args, { maxBuffer: 20 * 1024 * 1024 }, (err, _o, stderr) => {
      if (err) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) {} return reject(new Error(String(stderr || err.message))); }
      try { fs.copyFileSync(tmp, videoPath); fs.unlinkSync(tmp); log(`CTA overlay: ${path.basename(gif)}`); resolve(true); }
      catch (e) { reject(new Error(`CTA copy-back failed: ${e.message}`)); }
    });
  });
}

// jump (optional): { windows: [{start,end}] on the CUT timeline, W, H } -> facecam punch-ins are
// applied inside this same encode (jumpcut.zoomGraph), so the VOD is encoded once, not twice.
// inputArgs (optional): extra args placed before -i (clips: -ss/-t so ffmpeg seeks instead of decoding from 0).
function runFfmpegCut(input, output, segs, bleepSpans, jump, inputArgs = []) {
  return new Promise((resolve, reject) => {
    const parts = [];
    const labels = [];
    segs.forEach(([s, e], i) => {
      parts.push(`[0:v]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${i}]`);
      parts.push(`[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[a${i}]`);
      labels.push(`[v${i}][a${i}]`);
    });
    let graph = parts.join(";") + ";" + labels.join("") +
      `concat=n=${segs.length}:v=1:a=1[outv][outa]`;
    let vMap = "[outv]";
    const jz = (jump && jump.windows && jump.windows.length) ? zoomGraph("outv", "outvj", jump.windows, jump.W, jump.H) : "";
    if (jz) { graph += ";" + jz; vMap = "[outvj]"; }
    // Mute censored spans on the concatenated (cut-time) audio. Additive: with no spans the
    // graph and mapping are unchanged, so an ordinary cut renders exactly as before.
    let aMap = "[outa]";
    if (Array.isArray(bleepSpans) && bleepSpans.length) {
      const expr = sumTerms(bleepSpans.map(([s, e]) => `between(t,${Number(s).toFixed(3)},${Number(e).toFixed(3)})`));
      graph += `;[outa]volume=enable='${expr}':volume=0[outa2]`;
      aMap = "[outa2]";
    }

    const scriptPath = path.join(os.tmpdir(), `longform_filter_${Date.now()}.txt`);
    fs.writeFileSync(scriptPath, graph, "utf8");

    const args = [
      "-y", ...inputArgs, "-i", input,
      "-filter_complex_script", scriptPath,
      "-map", vMap, "-map", aMap,
      ...VIDEO_ENC,
      "-c:a", "aac",
      "-movflags", "+faststart",
      output,
    ];

    log(`ffmpeg cut -> ${path.basename(output)} (${segs.length} segment${segs.length === 1 ? "" : "s"}${jz ? `, ${jump.windows.length} jump-cut(s) in the same pass` : ""})`);
    execFile(FFMPEG, args, { maxBuffer: 20 * 1024 * 1024 }, (err, _stdout, stderr) => {
      try { fs.unlinkSync(scriptPath); } catch {}
      if (err) return reject(new Error(stderr ? String(stderr) : err.message));
      resolve();
    });
  });
}

// ── title: hybrid word-count + sentence lift ─────────────────────────────
// Words from your corrections dictionary weigh heavy, everything else counts as general content words
// (stopword-filtered). Early mentions score higher. We segment the transcript into
// spoken utterances by pauses, pick the best-scoring one, clean it into a title, and
// fall back to a keyword template, then the date stub. No LLM: the lifted line is your
// actual words, lightly cleaned — expect the odd rough one, and tune the TITLE knobs.
const TITLE = {
  gapBreak:    0.7,    // pause (s) that ends one spoken utterance / starts the next
  earlyCutoff: 180,    // words spoken in the first N seconds get the early boost
  earlyBoost:  1.6,
  dictWeight:  3,      // a corrections-dictionary hit is worth this much
  wordWeight:  1,      // a general content (non-stopword) word
  minLen:      4,      // shortest utterance we'll treat as a title
  maxLen:      12,     // longest — longer utterances get truncated to this
  minScore:    3,      // below this, no utterance is "about" anything — use fallback
};

const STOPWORDS = new Set(("a an and are as at be been but by can cant could did do does " +
  "dont for from get go going got had has have he her him his how i if in into is it its " +
  "just like ll me my no not of oh off ok okay on or our out re so some than that the their " +
  "them then there they this to too up us ve very was we were what when where which who will " +
  "with would yeah you your youre im ive gonna wanna kinda sorta really actually here now " +
  "today thing things stuff lot bit").split(/\s+/));

const LEAD_FILLER = new Set(("so okay ok alright right well um uh like yeah yo hey now today " +
  "basically literally just gonna wanna lemme lets im ive and but").split(/\s+/));

// corrections dictionary -> single-word map + multi-word phrase list (canonical values).
const _dictSingle = new Map();
const _dictPhrases = [];
for (const [k, v] of Object.entries(CORRECTIONS || {})) {
  const kt = String(k).toLowerCase().split(/\s+/).filter(Boolean);
  if (kt.length === 1) _dictSingle.set(kt[0], v);
  else if (kt.length > 1) _dictPhrases.push({ tokens: kt, value: v });
}

function tnorm(t) { return String(t || "").toLowerCase().replace(/[^a-z0-9'-]/g, ""); }

// Split wordData into spoken utterances by pause gaps / sentence punctuation.
function toUtterances(wordData) {
  const utts = [];
  let cur = [];
  for (let i = 0; i < wordData.length; i++) {
    const [start, end, raw] = wordData[i];
    if (cur.length) {
      const prevEnd = wordData[i - 1][1];
      const endsSentence = /[.?!]$/.test(String(wordData[i - 1][2]));
      if (start - prevEnd > TITLE.gapBreak || endsSentence) { utts.push(cur); cur = []; }
    }
    cur.push({ start, end, raw });
  }
  if (cur.length) utts.push(cur);
  return utts;
}

function scoreUtterance(u) {
  let score = 0;
  for (const w of u) {
    const n = tnorm(w.raw);
    if (!n) continue;
    let base = 0;
    if (_dictSingle.has(n)) base = TITLE.dictWeight;
    else if (!STOPWORDS.has(n) && n.length >= 3 && /[a-z]/.test(n)) base = TITLE.wordWeight;
    if (base && w.start <= TITLE.earlyCutoff) base *= TITLE.earlyBoost;
    score += base;
  }
  return score;
}

// Turn a chosen utterance into a clean title (canonicalize dict terms, drop leading
// filler, truncate, capitalize).
function cleanUtterance(u) {
  let toks = u.map(w => ({ n: tnorm(w.raw), raw: String(w.raw).replace(/^[^\w]+|[^\w'-]+$/g, "") }));
  for (const ph of _dictPhrases) {                                        // multi-word dict -> canonical
    for (let i = 0; i + ph.tokens.length <= toks.length; i++) {
      let hit = true;
      for (let j = 0; j < ph.tokens.length; j++) if (toks[i + j].n !== ph.tokens[j]) { hit = false; break; }
      if (hit) toks.splice(i, ph.tokens.length, { n: ph.tokens[0], raw: ph.value, done: true });
    }
  }
  toks = toks.map(t => (t.done ? t : (_dictSingle.has(t.n) ? { n: t.n, raw: _dictSingle.get(t.n) } : t)));
  while (toks.length && LEAD_FILLER.has(toks[0].n)) toks.shift();          // drop leading filler
  if (toks.length > TITLE.maxLen) toks = toks.slice(0, TITLE.maxLen);      // truncate
  let s = toks.map(t => t.raw).join(" ").replace(/\s+/g, " ").trim();
  s = s.replace(/[\s,;:–-]+$/, "");                                        // trim trailing punctuation
  if (s) s = s.charAt(0).toUpperCase() + s.slice(1);
  return s;
}

// Fallback keyword: best dictionary hit by weighted count, else top general word.
function topKeyword(wordData) {
  const counts = new Map();
  for (const [start, , raw] of wordData) {
    const n = tnorm(raw);
    if (!n) continue;
    let key = null, w = 0;
    if (_dictSingle.has(n)) { key = _dictSingle.get(n); w = TITLE.dictWeight; }
    else if (!STOPWORDS.has(n) && n.length >= 4 && /[a-z]/.test(n)) { key = n; w = TITLE.wordWeight; }
    if (!key) continue;
    if (start <= TITLE.earlyCutoff) w *= TITLE.earlyBoost;
    counts.set(key, (counts.get(key) || 0) + w);
  }
  let best = null, bestC = 0;
  for (const [k, c] of counts) if (c > bestC) { best = k; bestC = c; }
  if (!best) return null;
  return best.charAt(0).toUpperCase() + best.slice(1);
}

function buildTitle(basename, profileWord, wordData, lowContent) {
  const date  = basename.slice(0, 10);
  const label = profileWord.charAt(0).toUpperCase() + profileWord.slice(1);

  if (lowContent || !Array.isArray(wordData) || !wordData.length) {
    return `${label} Stream — ${date}`;                 // no usable speech -> date stub
  }

  const utts = toUtterances(wordData);                  // 1) best spoken utterance -> lifted sentence
  let best = null, bestScore = 0;
  for (const u of utts) {
    if (u.length < TITLE.minLen) continue;
    const sc = scoreUtterance(u);
    if (sc > bestScore) { best = u; bestScore = sc; }   // ties keep the earlier one
  }
  if (best && bestScore >= TITLE.minScore) {
    const line = cleanUtterance(best);
    if (line && line.split(/\s+/).length >= 3) return line;
  }

  const kw = topKeyword(wordData);                      // 2) keyword template
  if (kw) return `${kw} — ${label} — ${date}`;

  return `${label} Stream — ${date}`;                   // 3) date stub
}

// ── thumbnail ────────────────────────────────────────────────────────────────
// Blurred random frame from the VOD + a uniform-random keyed face + highlight-style hook text.
// Text: model hook first (never reuses title words), random transcript line as fallback.
// Pure ffmpeg (drawtext). Returns the written .jpg path, or null if it cannot make one.
const THUMB     = config.thumbnail || {};
const FACES_DIR = THUMB.facesDir || path.join(require("os").homedir(), "Pictures/Thumbnail Faces");
const THUMB_FONT = THUMB.fontFile || "C:/Windows/Fonts/impact.ttf";
const ACCENT    = "0x" + String((config.captions && config.captions.highlight) || "FFE23D").replace(/^#|^0x/i, "");
const THUMB_W   = THUMB.width || 1280;
const THUMB_H   = THUMB.height || 720;

// Escape the drive-letter colon for drawtext's fontfile.
const ffFont = p => String(p).replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1\\:");
// Strip characters that break drawtext (a curly apostrophe is safe).
const safeText = s => require("./titles").softenWords(String(s)).toUpperCase().replace(/'/g, "\u2019").replace(/[:\\%"]/g, "").trim();

// Uniform-random face from the keyed folder, re-listed each call. No weighting, no memory.
function pickFace() {
  let files = [];
  try { files = fs.readdirSync(FACES_DIR).filter(f => /\.png$/i.test(f)); } catch { return null; }
  return files.length ? path.join(FACES_DIR, files[Math.floor(Math.random() * files.length)]) : null;
}
// Random timestamp in the middle 15-85% of the VOD, to dodge intros/outros/black frames.
function frameTime(videoPath) {
  try {
    const dur = parseFloat(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", videoPath]).toString().trim());
    if (!isFinite(dur) || dur <= 0) return 0;
    return dur * 0.15 + Math.random() * (dur * 0.85 - dur * 0.15);
  } catch { return 0; }
}
// A clean, short (3-5 word) real spoken snippet; skips windows containing listed profanity.
function pickTranscriptLine(transcriptText) {
  const words = String(transcriptText || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length < 3) return null;
  const profane = new Set((config.profanity || []).map(w => String(w).toLowerCase()));
  const ok = w => !profane.has(w.toLowerCase().replace(/[^a-z0-9]/gi, ""));
  for (let i = 0; i < 15; i++) {
    const len = 3 + Math.floor(Math.random() * 3);
    const start = words.length <= len ? 0 : Math.floor(Math.random() * (words.length - len));
    const cand = words.slice(start, start + len);
    if (cand.length >= 3 && cand.every(ok)) return cand.join(" ");
  }
  return null;
}
// Rough Impact width fit (condensed ~0.52 advance) so varying hook lengths still fit the canvas.
const fitSize = (text, maxWidth, maxSize, minSize) => Math.max(minSize, Math.min(maxSize, Math.floor(maxWidth / (Math.max(1, String(text).length) * 0.52))));

async function generateThumbnail({ videoPath, title, outPath, transcriptText } = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) { console.warn("[thumb] video not found: " + videoPath); return null; }
  const face = pickFace();
  if (!face) { console.warn("[thumb] no faces in " + FACES_DIR + " - skipping."); return null; }
  let hook = null;
  try { hook = await thumbnailHook(transcriptText, title); } catch { hook = null; }
  if (!hook) {
    console.warn("[thumb] hook generation failed - falling back to a transcript line.");
    hook = pickTranscriptLine(transcriptText);
  }
  if (!hook) { console.warn("[thumb] no hook text available - skipping thumbnail."); return null; }
  // The last word is the accent, on its own line.
  const words = String(hook).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const main = words.slice(0, -1).join(" "), accent = words[words.length - 1];

  const tmp = path.join(os.tmpdir(), "thumbframe_" + Date.now() + "_" + Math.floor(Math.random() * 1e6) + ".png");
  try {
    execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(frameTime(videoPath)), "-i", videoPath, "-frames:v", "1", tmp]);
    const font = ffFont(THUMB_FONT);
    const style = ":borderw=8:bordercolor=black:shadowx=5:shadowy=5:shadowcolor=black@0.6:x=60";
    const draw = [];
    let y = 220;
    if (main) {
      const ms = fitSize(main, THUMB_W - 120, 120, 70);
      draw.push("drawtext=fontfile='" + font + "':text='" + safeText(main) + "':fontcolor=white:fontsize=" + ms + style + ":y=80");
      y = 80 + ms + 20;
    }
    const as = fitSize(accent, THUMB_W - 120, 170, 90);
    draw.push("drawtext=fontfile='" + font + "':text='" + safeText(accent) + "':fontcolor=" + ACCENT + ":fontsize=" + as + style + ":y=" + y);
    const fc = "[0:v]scale=" + THUMB_W + ":" + THUMB_H + ":force_original_aspect_ratio=increase,crop=" + THUMB_W + ":" + THUMB_H + ",gblur=sigma=18[bg];[1:v]scale=-1:" + THUMB_H + "[fc];[bg][fc]overlay=W-w:H-h[c];[c]" + draw.join(",") + "[o]";
    execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-i", tmp, "-i", face, "-filter_complex", fc, "-map", "[o]", "-frames:v", "1", "-q:v", "3", outPath]);
    console.log("[thumb] wrote " + path.basename(outPath) + " (hook: \"" + hook + "\", face: " + path.basename(face) + ")");
    return outPath;
  } catch (err) {
    console.warn("[thumb] ffmpeg failed: " + err.message);
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// ── crediting the original video ────────────────────────────────────────────────────────
// Resolve the ORIGINAL video URL (+ its exact title) for a recording where you watch one (longform.creditOriginal), 100% locally: Windows'
// built-in text recognition (ocr.ps1) reads the browser address bar.
//   1. Grab a few early frames (config.creditOriginal.ocrFrames, default 1s/3s/6s); OCR each
//      whole frame AND an enlarged crop of the top strip (the address bar).
//   2. Pull the video id after "watch?v=" / "youtu.be/" / "/shorts/" from every reading. OCR
//      confuses some characters ("U" -> "lJ", l/I/1, O/0, "m" -> "rn"), so generate corrected
//      candidates, ordered by how many readings agree.
//   3. Ask YouTube (oEmbed, no API key) whether each is a real video; the first real one wins and
//      brings its exact title. A misread id simply doesn't resolve, so a wrong link is never posted.
//   4. Fallback: match on-screen text lines against watched-urls.txt (logged URLs, oEmbed titles).
const RA = config.creditOriginal || {};
const OCR_FRAMES      = Array.isArray(RA.ocrFrames) && RA.ocrFrames.length ? RA.ocrFrames.map(Number) : [1, 3, 6];
const BAR_CROP        = Number(RA.barCropPct) > 0 ? Number(RA.barCropPct) : 0.09;     // top 9% of the frame
const MAX_ID_CHECKS   = Number(RA.maxIdChecks) > 0 ? Number(RA.maxIdChecks) : 40;   // oEmbed lookups cap
const URLS_FILE       = RA.urlsFile ? path.resolve(__dirname, RA.urlsFile) : path.join(__dirname, "watched-urls.txt");
const MATCH_THRESHOLD = Number(RA.titleMatchThreshold) > 0 ? Number(RA.titleMatchThreshold) : 0.6;
const OEMBED_MS       = Number(RA.timeoutMs) > 0 ? Number(RA.timeoutMs) : 20000;
const OCR_SCRIPT      = path.join(__dirname, "ocr.ps1");
const attrLog = m => console.log(`[attribution] ${m}`);

// Whole frame + enlarged address-bar strip at each OCR_FRAMES second. Frames past the end are skipped.
function extractFrames(videoPath, dir) {
  const out = [];
  for (const sec of OCR_FRAMES) {
    const full = path.join(dir, `f${sec}.png`), bar = path.join(dir, `f${sec}_bar.png`);
    try {
      execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(sec), "-i", videoPath, "-frames:v", "1", full]);
      out.push(full);
      execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-i", full, "-vf", `crop=iw:ih*${BAR_CROP}:0:0,scale=iw*2:-1:flags=lanczos`, bar]);
      out.push(bar);
    } catch {}
  }
  return out;
}
// OCR all frames in ONE PowerShell call -> { imagePath: [lines] }.
function ocrImages(images) {
  if (!images.length) return {};
  const raw = require("child_process").execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", OCR_SCRIPT, ...images],
    { timeout: 120000, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).toString("utf8");
  const res = {}; let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("=== ")) { cur = line.slice(4).trim(); res[cur] = []; }
    else if (cur && line.trim()) res[cur].push(line.trim());
  }
  return res;
}
// Video ids in one OCR line (OCR inserts stray spaces, so they're removed first).
function rawIdsFromLine(line) {
  const s = String(line).replace(/\s+/g, ""), out = [];
  const re = /(?:watch\?v=|youtu\.be\/|\/shorts\/)([A-Za-z0-9_-]{8,16})/gi;
  let m; while ((m = re.exec(s))) out.push(m[1]);
  return out;
}
// Multi-character misreads (OCR -> real) and single-character look-alikes.
const MULTI = [["lJ", "U"], ["IJ", "U"], ["1J", "U"], ["rn", "m"], ["vv", "w"], ["VV", "W"]];
const SWAP = { l: ["I", "1"], I: ["l", "1"], "1": ["l", "I"], O: ["0"], "0": ["O"], S: ["5"], "5": ["S"], Z: ["2"], "2": ["Z"], B: ["8"], "8": ["B"] };
function repairs(raw) {
  const seen = new Set([raw]); let frontier = [raw];
  for (let depth = 0; depth < 3; depth++) {                         // up to 3 multi-char fixes
    const next = [];
    for (const s of frontier) for (const [bad, good] of MULTI) {
      let i = s.indexOf(bad);
      while (i >= 0) { const v = s.slice(0, i) + good + s.slice(i + bad.length); if (!seen.has(v)) { seen.add(v); next.push(v); } i = s.indexOf(bad, i + 1); }
    }
    frontier = next;
  }
  // A real id is exactly 11 chars; OCR may run on into the next token, so also try the 11-char head.
  const ids = new Set();
  for (const s of seen) if (s.length >= 11) ids.add(s.slice(0, 11));
  const out = [];
  for (const id of ids) {                                            // single look-alike swaps (max 4 positions)
    out.push(id);
    const pos = [...id].map((c, i) => (SWAP[c] ? i : -1)).filter(i => i >= 0).slice(0, 4);
    for (let mask = 1; mask < (1 << pos.length); mask++) {
      const arr = [...id];
      pos.forEach((p, b) => { if (mask & (1 << b)) arr[p] = SWAP[arr[p]][0]; });
      out.push(arr.join(""));
    }
  }
  return out;
}
const canonicalUrl = id => "https://www.youtube.com/watch?v=" + id;
function extractVideoId(s) {
  if (!s) return null;
  for (const re of [/[?&]v=([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/, /youtu\.be\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/, /\/shorts\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/, /(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/]) {
    const m = String(s).match(re);
    if (m) return m[1];
  }
  return null;
}
// The video's title from YouTube oEmbed, or null (not a real video, offline, or timed out).
async function oembedTitle(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), OEMBED_MS);
  try {
    const r = await fetch("https://www.youtube.com/oembed?url=" + encodeURIComponent(url) + "&format=json", { signal: ctrl.signal });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.title ? String(j.title) : null;
  } catch { return null; }
  finally { clearTimeout(t); }
}
const normTitle = s => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
function titleSim(a, b) {
  a = normTitle(a); b = normTitle(b);
  if (!a || !b) return 0;
  if (a === b || a.includes(b) || b.includes(a)) return 1;
  const A = new Set(a.split(" ")), B = new Set(b.split(" "));
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / Math.max(A.size, B.size);
}
// Fallback: on-screen text lines vs the logged URLs (watched-urls.txt, each looked up via oEmbed).
async function matchFromLog(lines) {
  let urls = [];
  try { urls = fs.readFileSync(URLS_FILE, "utf8").split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#")); } catch { return null; }
  const cands = (lines || []).filter(l => l.split(/\s+/).length >= 4);
  if (!urls.length || !cands.length) return null;
  let best = null, bestScore = 0;
  for (const line of urls) {
    const id = extractVideoId(line); if (!id) continue;
    const url = canonicalUrl(id);
    const t = await oembedTitle(url); if (!t) continue;
    for (const c of cands) { const s = titleSim(c, t); if (s > bestScore) { bestScore = s; best = { url, title: t }; } }
  }
  return bestScore >= MATCH_THRESHOLD ? best : null;
}
// { url, via: "ocr" | "log", title } or null (the description then carries just the takedown line).
async function resolveOriginalUrl(videoPath) {
  if (RA.enabled === false) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "credit_"));
  try {
    const images = extractFrames(videoPath, dir);
    const text = ocrImages(images);
    // Candidates ordered by how many readings agree (raw readings first, then repairs).
    const score = new Map();
    for (const lines of Object.values(text)) {
      const raws = lines.flatMap(rawIdsFromLine);
      const perImage = new Set(raws.flatMap(repairs));
      raws.forEach(r => perImage.add(r.slice(0, 11)));
      for (const id of perImage) if (/^[A-Za-z0-9_-]{11}$/.test(id)) score.set(id, (score.get(id) || 0) + 1);
    }
    const ordered = [...score.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]).slice(0, MAX_ID_CHECKS);
    attrLog(`OCR read ${images.length} image(s); ${ordered.length} id candidate(s) to check.`);
    for (let i = 0; i < ordered.length; i += 6) {                     // small parallel batches
      const batch = ordered.slice(i, i + 6);
      const titles = await Promise.all(batch.map(id => oembedTitle(canonicalUrl(id))));
      const hit = titles.findIndex(Boolean);
      if (hit >= 0) return { url: canonicalUrl(batch[hit]), via: "ocr", title: titles[hit] };
    }
    const logged = await matchFromLog(Object.values(text).flat());
    return logged ? { url: logged.url, via: "log", title: logged.title } : null;
  } catch (e) {
    attrLog(`failed: ${e.message}`);
    return null;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

// ── process one VOD ──────────────────────────────────────────────────────────
// Match the clipper's short-clip naming: the sanitized title IS the filename, with a
// " (2)" suffix only if that name's already taken in the folder. The real title still
// lives in the sidecar, so the suffix never leaves the filesystem.
function sanitizeTitle(title) {
  return String(title || "").replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim().replace(/\.+$/, "").slice(0, 100);
}
function buildOutputName(title, fallback, dir) {
  let base = sanitizeTitle(title) || sanitizeTitle(fallback) || "video";
  base = base.slice(0, 100).trim() || "video";
  const taken = n => fs.existsSync(path.join(dir, n + ".mp4"));
  if (!taken(base)) return base;
  let n = 2;
  while (taken(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

// --- long-form description: lift the best spoken lines ---
// Reuses the title's utterance scorer, but keeps the top few lines (not just #1) as the
// description body, so every VOD's description is unique, keyword-rich, and in your words.
function liftDescriptionLines(wordData, maxLines, opts = {}) {
  if (!Array.isArray(wordData) || !wordData.length) return [];
  const ranked = toUtterances(wordData)
    .filter(u => u.length >= (opts.minWords || TITLE.minLen) && (!opts.wholeOnly || u.length <= TITLE.maxLen))
    .map(u => ({ u, score: scoreUtterance(u) }))
    .filter(x => x.score >= TITLE.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxLines || 3)
    .map(x => cleanUtterance(x.u))
    .filter(Boolean);
  const seen = new Set(), out = [];
  for (const l of ranked) { const k = l.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(l); } }
  return out;
}

// "2026-08-05 ..." basename -> "Aug 5, 2026". Empty string if there's no date.
function formatVodDate(basename) {
  const p = String(basename || "").slice(0, 10).split("-");
  if (p.length !== 3) return "";
  const d = new Date(+p[0], +p[1] - 1, +p[2]);
  return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Long-form YouTube description: dated caption + lifted best lines + hub tag, plus the
// main-channel link-back on secondary brands. The caption is a PLACEHOLDER for now; swap in
// a real long-form pool later. The lifted body is what we're testing.
// longform.creditOriginal only: resolve the original video's URL (one vision call, oEmbed-validated, with
// the watched-urls.txt title-match fallback) and append it + the takedown-form line to the
// description. Resolves to nothing -> just the takedown line. Never throws.
// Look up the original video once (local OCR -> YouTube). Returns { url, via, title } or null.
async function resolveOriginal(vodPath) {
  try {
    const orig = await resolveOriginalUrl(vodPath);
    if (orig && orig.url) { log(`Attribution: original via ${orig.via} -> ${orig.url} ("${orig.title || "?"}")`); return orig; }
    log("Attribution: no original URL resolved - leaving it blank.");
  } catch (e) { warn(`Attribution error: ${e.message}`); }
  return null;
}

// Link + takedown lines under the description. Pass the already-resolved original to avoid a 2nd lookup.
async function creditLines(vodPath, channel, resolved) {
  const rc = config.descriptions[channel] || {};
  let out = "";
  const orig = resolved !== undefined ? resolved : await resolveOriginal(vodPath);
  if (orig && orig.url) out += `\n\nOriginal video: ${orig.url}`;
  if (rc.takedownUrl) out += `\n\nOriginal content owners can request removal here: ${rc.takedownUrl}`;
  return out;
}

// Credited long-form title: "<original video title> | reaction" (YouTube's 100-char cap respected by
// shortening the video title at a word boundary). Same format when the original isn't found - the
// caller passes the model title instead.
function creditTitle(base) {
  const suffix = " | reaction";
  let b = String(base || "").replace(/\s+/g, " ").trim();
  if (b.length + suffix.length > 100) {
    b = b.slice(0, 100 - suffix.length - 1);
    b = b.slice(0, Math.max(b.lastIndexOf(" "), 20)).replace(/[\s,;:-]+$/, "") + "\u2026";
  }
  return b + suffix;
}

// Credited long-form description: two bare lines, zero opinion, no model -
//   Reacting to: <original video title>
//   Recorded <Mon D, YYYY>
// then the shared template (caption, hub/tags, link-back). The original link + takedown line are
// appended under it by the caller.
function buildCreditDescription(basename, channel, brand, subject) {
  const date = formatVodDate(basename);
  const bare = [];
  if (subject) bare.push(`Reacting to: ${subject}`);
  if (date) bare.push(`Recorded ${date}`);
  return [bare.join("\n"), buildDescription(channel, brand, null)].filter(Boolean).join("\n\n");
}

// Description, same layout - two bare lines, then the shared template
// untouched (caption, hub/tags, link-back):
//   <one plain sentence, max 15-20 words, from the whole-video moment log the title step built>
//   Recorded <Mon D, YYYY>
// The sentence is skipped if every backend fails or there is no moment log; the rest always posts.
async function buildLongformDescription(basename, momentLog, channel, brand) {
  const bare = [];
  if (Array.isArray(momentLog) && momentLog.length) {
    try {
      const line = await describeOneLine(momentLog.join("\n"), { label: "Moment log of the whole video" });
      if (line) bare.push(line);
    } catch (e) {}
  }
  const date = formatVodDate(basename);
  if (date) bare.push(`Recorded ${date}`);
  return [bare.join("\n"), buildDescription(channel, brand, null)].filter(Boolean).join("\n\n");
}

// Finished cut -> hand-off. Writes the VOD marker as "ready" (or "review"); the sidecar next to
// the cut carries everything the uploader needs (title, description, thumbnail, channel, source
// VOD path). The uploader posts it on its per-channel daily cap, then marks the VOD "done" and
// recycles the source. Nothing here posts or deletes the source.
function markReady(a) {
  const { marker, pendingMarker, basename, brand, word, title, name, outPath, keptSec, floorMet, status } = a;
  fs.writeFileSync(marker, JSON.stringify({ status, profile: name, brand, word, title, output: outPath, keptSeconds: Math.round(keptSec || 0), floorMet, at: new Date().toISOString() }, null, 2));
  try { fs.unlinkSync(pendingMarker); } catch (e) {}
  log(status === "ready"
    ? `Ready for upload: "${basename}" -> ${brand} (${outPath}).`
    : `Review: "${basename}" -> ${outPath} (as ${word}, routes to ${brand}; the uploader skips it until its sidecar status is "ready").`);
}

// Concat videos (filter concat, re-encoded) - used to prepend a reel cold-open to the body. Filter
// concat rather than the demuxer so a GOP/timebase mismatch between the two passes can't break it.
function concatVideos(inputs, outPath) {
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  inputs.forEach(i => args.push("-i", i));
  let f = ""; for (let i = 0; i < inputs.length; i++) f += `[${i}:v][${i}:a]`;
  f += `concat=n=${inputs.length}:v=1:a=1[outv][outa]`;
  args.push("-filter_complex", f, "-map", "[outv]", "-map", "[outa]", ...VIDEO_ENC, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", outPath);
  return new Promise((res, rej) => execFile(FFMPEG, args, { maxBuffer: 64 * 1024 * 1024 }, (err, _o, stderr) => err ? rej(new Error(String(stderr || err.message))) : res()));
}


// ── shorts from long VODs ──────────────────────────────────
// Every VOD's edit is scored ONCE in ~60-90 s blocks (the channel's "about" / "lookFor" steer the model). The
// length cap and highlight reels reuse those scores; picked blocks also become clips, cut from the EDITED stretch
// (dead air already out, no swear-mutes: the clipper does its own). Picked = every block scoring >= minScore,
// never fewer than minClips. Clips go to <outputDir>\<channel>\ named like OBS replays ("Replay YYYY-MM-DD
// HH-MM-SS.mp4" = the moment the clip ends in the recording, file time set to match). <vod>.clips.json marks a
// VOD's clips as made: a retry (titler down, failed cut) never makes them twice. Encodes go to a work folder and
// move in only when every clip encoded. Per-channel overrides: channels.<id>.longform.clips.
const C = L.clips || {};
const CLIPS = {
  enabled:   C.enabled !== false,
  outputDir: C.outputDir || path.join(require("os").homedir(), "Videos/Captures"),
};
const clipsMarker = (vodPath) => vodPath.replace(/\.mp4$/i, ".clips.json");
const p2 = n => String(n).padStart(2, "0");
const replayName = (ms) => { const d = new Date(ms); return `Replay ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`; };
// One clip: seek to 1 s before it (input -ss resets timestamps to 0), then the same trim/concat cut on
// segs shifted to that origin. Without the seek, every clip decoded the VOD from the start.
function cutClip(input, output, segs) {
  const base = Math.max(0, segs[0][0] - 1), span = segs[segs.length - 1][1] - base + 1;
  return runFfmpegCut(input, output, segs.map(([s, e]) => [s - base, e - base]), [], null, ["-ss", base.toFixed(3), "-t", span.toFixed(3)]);
}
function moveFile(from, to) {
  try { fs.renameSync(from, to); }
  catch (e) { if (e.code !== "EXDEV") throw e; fs.copyFileSync(from, to); fs.unlinkSync(from); }   // other drive
}

// sc = scoreBlocks() result. Returns "done" | "waiting" (model down during a top-up: hold the VOD). Throws on a failed encode.
async function makeClips(vodPath, basename, word, sc, duration) {
  let picks;
  const own = config.channels[word].longform.clips;
  try { picks = own.scoreTwice ? await pickBestClips(sc, own) : await pickClips(sc, { minClips: own.minClips ?? 3, minScore: own.minScore ?? 80 }); }
  catch (e) {
    if (e instanceof ModelDownError) { warn(`Clips: model down (${e.message}) - holding "${basename}" for a later pass (needs the model up).`); return "waiting"; }
    throw e;
  }
  if (!picks.length) throw new Error("clips: nothing to clip (empty edit)");
  let startMs = qc.parseClipTs(basename);
  if (startMs == null) startMs = fs.statSync(vodPath).mtimeMs - duration * 1000;
  const destDir = path.join(CLIPS.outputDir, word);
  const workDir = path.join(__dirname, "work", "clips", basename);
  fs.rmSync(workDir, { recursive: true, force: true });   // leftovers of an interrupted run
  fs.mkdirSync(workDir, { recursive: true });
  try {
    for (const b of picks) {
      b.ts = Math.round((startMs + b.to * 1000) / 1000) * 1000;
      b.name = replayName(b.ts);
      b.work = path.join(workDir, `${b.name}.mp4`);
      await cutClip(vodPath, b.work, b.segs);
    }
    fs.mkdirSync(destDir, { recursive: true });
    for (const b of picks) {
      b.file = path.join(destDir, `${b.name}.mp4`);
      moveFile(b.work, b.file);
      fs.utimesSync(b.file, b.ts / 1000, b.ts / 1000);
    }
  } catch (e) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw new Error(`clips failed: ${ffErr(e && e.message)}`);
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.writeFileSync(clipsMarker(vodPath), JSON.stringify({
    status: "done", channel: word, outputDir: destDir, at: new Date().toISOString(),
    clips: picks.map(b => ({ file: path.basename(b.file), from: +b.from.toFixed(2), to: +b.to.toFixed(2), seconds: +b.len.toFixed(2), score: b.score, why: b.why, ...(b.scoredAs ? { scoredAs: b.scoredAs, educational: b.eduScore, clippable: b.clipScore, words: b.words } : {}), ...(b.topUp ? { topUp: b.topUp } : {}) })),
  }, null, 2));
  log(`Clips: ${picks.length} clip(s) -> ${destDir} (${picks.map(b => `${b.name} ${Math.round(b.len)}s`).join(", ")}).`);
  return "done";
}

// ── interrupted-VOD recovery ────────────────────────────────────────────────────
// While a VOD is being worked on, <vod>.longform.inprogress.json holds { pid, startedAt,
// heartbeatAt, outPath } and its heartbeat is refreshed every 30 s. A finished run (any result,
// including a thrown failure) removes it. If one is found with a stale heartbeat, the run was
// killed part-way (window closed, Ctrl+C, reboot): its partial output files are deleted and the
// VOD goes back into the queue. A live heartbeat (another process is on it right now) is left alone.
const INPROG_STALE_MS = 3 * 60 * 1000;
const inprogPath = (vodPath) => vodPath.replace(/\.mp4$/i, ".longform.inprogress.json");
const partialsFor = (outPath) => [".mp4", ".json", ".thumb.jpg", ".coldopen.mp4", ".jc.mp4", ".final.mp4"].map(x => outPath.replace(/\.mp4$/i, x));
function readInprog(vodPath) { try { return JSON.parse(fs.readFileSync(inprogPath(vodPath), "utf8")); } catch { return null; } }
function inprogIsLive(ip) { return !!(ip && ip.heartbeatAt && (Date.now() - Date.parse(ip.heartbeatAt)) < INPROG_STALE_MS); }
// Returns "live" (someone is processing it now), "recovered" (was interrupted, cleaned up), or null.
function recoverInterrupted(vodPath) {
  const ip = readInprog(vodPath);
  if (!ip) return null;
  if (inprogIsLive(ip)) return "live";
  const marker = vodPath.replace(/\.mp4$/i, ".longform.json");
  if (!fs.existsSync(marker) && ip.outPath) {
    for (const f of partialsFor(ip.outPath)) { try { if (fs.existsSync(f)) { fs.unlinkSync(f); log(`  removed partial ${path.basename(f)}`); } } catch (e) {} }
  }
  try { fs.unlinkSync(inprogPath(vodPath)); } catch (e) {}
  if (!fs.existsSync(marker)) warn(`"${path.basename(vodPath)}" was interrupted mid-run (last heartbeat ${ip.heartbeatAt}) - cleaned up, queued again.`);
  return "recovered";
}
function startInprog(vodPath) {
  const p = inprogPath(vodPath);
  const rec = { pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), outPath: null };
  const write = () => { rec.heartbeatAt = new Date().toISOString(); try { fs.writeFileSync(p, JSON.stringify(rec, null, 2)); } catch (e) {} };
  write();
  const timer = setInterval(write, 30000);
  return {
    setOutput(outPath) { rec.outPath = outPath; write(); },
    stop() { clearInterval(timer); try { fs.unlinkSync(p); } catch (e) {} },
  };
}

async function processVod(vodPath, reason, override, opts) {
  if (recoverInterrupted(vodPath) === "live") { warn(`"${path.basename(vodPath)}" is being processed by another run right now - skipping.`); return; }
  const ip = startInprog(vodPath);
  try { return await processVodRun(vodPath, reason, override, opts, ip); }
  finally { ip.stop(); }
}

async function processVodRun(vodPath, reason, override, opts, ip) {
  const basename = path.basename(vodPath, ".mp4");
  const marker   = vodPath.replace(/\.mp4$/i, ".longform.json");
  const pendingMarker = vodPath.replace(/\.mp4$/i, ".longform.pending.json");
  log(`Processing "${basename}" (${reason}).`);

  let duration;
  try { duration = await ffprobeDuration(vodPath); }
  catch (e) { warn(`ffprobe failed for "${basename}": ${e.message} — skipping.`); return; }

  // Transcribe -> word-level timestamps.
  const t = await whisper.transcribe(vodPath, { reuse: true, longform: true });   // keeps/reuses <vod>.words.json
  // A FAILED transcription (whisper error / killed mid-run) is a retryable failure, never "no speech":
  // throwing here goes through the strike system (retried; after 3 runs -> failed marker + alert).
  if (!t) throw new Error("transcription failed (whisper returned nothing) - will retry next run");
  if (!Array.isArray(t.wordData) || t.wordData.length === 0) {
    warn(`No word data for "${basename}" — skipping (marked so sweeps don't spin).`);
    notify.failureThrottled("longform-whisper", `Long-form whisper: no word data for ${basename} - check whisper (config.whisper.pythonBin) is working.`);
    fs.writeFileSync(marker, JSON.stringify({ status: "no-worddata", at: new Date().toISOString() }, null, 2));
    return;
  }
  const words = t.wordData;
  const bleepIntervals = Array.isArray(t.bleepIntervals) ? t.bleepIntervals : [];

  // Channel for this VOD (record-time profile via the filename timestamp). Resolved
  // here because the edit below follows the channel's options.
  const { word } = resolveProfile(basename, override);
  const ch = config.channels[word], opt = ch.longform;   // edit, maxMinutes, onTopicOnly, creditOriginal, clips
  const name = `longform-${word}`;   // sidecar routing.profile label (kept for the uploader)
  log(`Routing "${basename}" as ${word}${override ? (folderLabel(vodPath, CHANNELS) === override ? " (folder label)" : " (manual override)") : " (record-time profile)"}.`);

  // Top-and-tail on cue phrases. No start cue -> from 0. No wrap cue -> to end.
  const startHit = findFirst(words, CUES.start || []);
  const wrapHit  = findLast(words,  CUES.wrap  || []);
  const keepStart = startHit ? startHit.start : 0;
  const keepEnd   = wrapHit  ? wrapHit.end    : duration;
  log(`Cues: start ${startHit ? keepStart.toFixed(1) + "s" : "none (0)"}, ` +
      `wrap ${wrapHit ? keepEnd.toFixed(1) + "s" : "none (end)"}.`);

  // The loudness envelope feeds both paths (the energy gate and the scorer).
  const envelope = await detectLoudness(vodPath);

  let segs;
  if (SCORER.enabled && opt.edit === "tight") {
    // ── highlight scorer (opt-in) ── keep the good stretches, drop the boring rest, to a
    // target length that scales with input via the anchor curve. Offline, so the extra
    // motion pass is free. Falls back to the trim path below if it selects nothing.
    const motion  = await detectMotion(FFMPEG, vodPath, SCORER.motionFps);
    const replays = replayWindows(basename, WATCH_PATH, SCORER.replayBufferSec, duration);
    const bins    = scoreVOD({ duration, binSize: SCORER.binSize, envelope, motion, wordData: words, replays, weights: SCORER.weights });
    const target  = targetSeconds(duration, SCORER.anchors);
    segs = selectSegments(bins, SCORER.binSize, target, { pad: SCORER.pad });
    log(`Scorer: motion ${motion.length} samples, ${replays.length} replay flag(s), target ${(target / 60).toFixed(1)}m -> ${segs.length} segment(s), ${(segs.reduce((a, [s, e]) => a + (e - s), 0) / 60).toFixed(1)}m.`);
    if (!segs.length) warn(`Scorer selected nothing for "${basename}" — falling back to trim path.`);
  }

  if (!SCORER.enabled || !segs || !segs.length) {
    // ── trim path (default) ── cue top-and-tail + energy-gated dead-air removal.
    if (opt.edit === "tight") {
      // Talking (pauses tightened) + loud action; silent-and-quiet is cut.
      segs = keepSet(words, envelope, keepStart, keepEnd, duration);
      log(`Edit "tight": kept ${segs.length} span(s) within cue bounds.`);
    } else {
      // "light" / "full": measure THIS recording's room silence (5th percentile of loudness). Talking and any sound
      // more than aboveFloorDb above it stay; only true dead air >= minCut seconds is cut. "full" also ignores the
      // start / wrap cues and keeps the whole recording. config.longform.floor.
      const fl = L.floor || {};
      const floor = roomFloor(envelope, fl.floorPct ?? 0.05);
      const thr = floor + (fl.aboveFloorDb ?? 6);
      const [from, to] = opt.edit === "full" ? [0, duration] : [keepStart, keepEnd];
      segs = keepSet(words, envelope, from, to, duration, { loudThresh: thr, minCut: fl.minCut ?? 2.0 });
      log(`Edit "${opt.edit}": room floor ${floor.toFixed(1)} LUFS, keeping sound above ${thr.toFixed(1)} -> ${segs.length} span(s).`);
    }
  }
  if (!segs.length) { warn(`Nothing left to keep for "${basename}" — skipping.`); return; }

  // Walk-away silence (paused + walked away, >= WALKAWAY_MIN s of near-total silence) is removed
  // from every version. Runs after the edit so it only ever removes, never adds back.
  const walkaway = await detectWalkaway(vodPath);
  if (walkaway.length) {
    const before = segs.reduce((a, [s, e]) => a + (e - s), 0);
    segs = subtractSpans(segs, walkaway);
    const after = segs.reduce((a, [s, e]) => a + (e - s), 0);
    log(`Walk-away silence: ${walkaway.length} span(s), removed ${(before - after).toFixed(0)}s.`);
    if (!segs.length) { warn(`Nothing left after walk-away removal for "${basename}" - skipping.`); return; }
  }
  // Length ratio (see lengthRatioTrim), "tight" edits only.
  if (opt.edit === "tight") {
    const r = lengthRatioTrim(segs, envelope, duration);
    if (r.dropped) {
      segs = r.segs;
      log(`Length ratio: target ${(r.capSec / 60).toFixed(1)}m, dropped ${r.dropped} quiet segment(s) -> ~${Math.round(100 * r.kept / duration)}% kept (${r.kept.toFixed(0)}s of ${duration.toFixed(0)}s).`);
    }
  }
  // The account is picked here because one marked highlightReel gets a short reel of this edit INSTEAD of the full
  // cut (useful for an account that can't upload videos over 15 minutes yet).
  const brand = resolveBrandForVod(vodPath, word);
  if (!brand) {
    warn(`No accounts for channel "${word}" — cannot route "${basename}". Leaving unmarked to retry.`);
    return;
  }
  const isReel = !!config.brands[brand]?.highlightReel;
  // Length cap: longform.maxMinutes keeps only the best-scoring blocks that fit. Reels always have one (14.5 min).
  const maxMinutes = Number(opt.maxMinutes) > 0 ? Number(opt.maxMinutes) : isReel ? 14.5 : 0;
  // Score once: the same blocks feed the clips and the cap. Skipped when neither needs it. Model down -> HOLD the
  // VOD for a later pass, like the titler.
  const clipsDue = CLIPS.enabled && opt.clips.enabled !== false && !fs.existsSync(clipsMarker(vodPath));
  let scored = null;
  const modelDown = (e, what) => {
    if (!(e instanceof ModelDownError)) throw e;
    warn(`${what}: model down (${e.message}) - holding "${basename}" for a later pass (needs the model up).`);
    return "waiting";
  };
  if (clipsDue || maxMinutes) {
    try { scored = await scoreBlocks(word, segs, words, { blockSec: opt.clips.blockSec ?? 60, gate: opt.onTopicOnly, log }); }
    catch (e) { return modelDown(e, "Scoring"); }
  }
  if (clipsDue) {
    if ((await makeClips(vodPath, basename, word, scored, duration)) === "waiting") return "waiting";
  } else if (CLIPS.enabled) log(`Clips: already made or off for "${basename}" - skipping.`);
  if (maxMinutes) {
    let r;
    try { r = await capBlocks(word, segs, words, { targetSec: maxMinutes * 60, scored, log }); }
    catch (e) { return modelDown(e, "Length cap"); }
    if (!r.segs.length) throw new Error("length cap kept no blocks (every block was off topic)");
    segs = r.segs;
  }
  let keptSec  = segs.reduce((a, [s, e]) => a + (e - s), 0);
  let floorMet = keptSec >= MIN_FLOOR_SEC;
  if (!floorMet) warn(`"${basename}" trimmed to ${keptSec.toFixed(0)}s — below ${MIN_FLOOR_SEC}s floor. Holding for review, not posting.`);
  else           log(`Kept ${keptSec.toFixed(0)}s across ${segs.length} segment(s).`);

  log(`Long-form -> brand ${brand} (${word})${isReel ? " - highlight reel" : ""}.`);

  // Title first, so the output file is NAMED by it (like short clips) instead of the raw
  // VOD timestamp — no more digging. The real (unsuffixed) title still lives in the sidecar.
  // Title: whole-video hook title (wholeVideoTitle); with creditOriginal = the original
  // video's title, else a <=5-word summary. No usable speech -> date stub. Titler down (all backends) -> HOLD the clip for a later
  // pass (needs the model up during the quiet window); the pending-brand marker is kept so the
  // retry reuses the same brand (no rotation re-advance). buildTitle() is now unused.
  // creditOriginal: look up the original video FIRST - its exact title drives both title and description.
  const original = opt.creditOriginal ? await resolveOriginal(vodPath) : null;
  let title, momentLog = null;
  if (original && original.title) {
    title = original.title;                     // exact original title; " | reaction" added below
  } else if (t.lowContent || !Array.isArray(words) || !words.length) {
    title = `Recording — ${basename.slice(0, 10)}`;
  } else if (!opt.creditOriginal) {
    // Whole-video hook title (moment log -> 3 titles -> pick best).
    try { const wv = await wholeVideoTitle(words, word); title = wv && require("./titles").softenWords(wv.title); momentLog = wv && wv.log; } catch { title = null; }
    if (!title) {
      warn(`Titler down (all backends failed) - holding "${basename}" for a later pass (needs the model up).`);
      return "waiting";
    }
  } else {
    // No original found: <=5-word summary of the first 150 words.
    const first150 = words.slice(0, 150).map(w => w[2]).join(" ");
    try { title = await summarizeTitle(first150, { maxWords: 5 }); } catch { title = null; }
    if (!title) {
      warn(`Titler down (summarizer failed) — holding "${basename}" for a later pass (needs the model up).`);
      return "waiting";
    }
    title = capWords(title, 5);   // hard cap at 5 words
  }
  // Same hashtag rule as short titles (start/end tags removed, middle tags keep their word).
  // Title only: a credited description still quotes the original title as-is.
  const cleanTitle = stripHashtags(title) || String(title).replace(/#/g, "").trim() || title;
  let description;
  if (opt.creditOriginal) {
    const subject = title;                       // original title, or the model title if not found
    title = creditTitle(cleanTitle);
    description = buildCreditDescription(basename, word, brand, subject) + await creditLines(vodPath, word, original);
  } else {
    title = cleanTitle;
    description = await buildLongformDescription(basename, momentLog, word, brand);
  }

  // No repeat titles (one ledger for shorts + long-form): a title another source already used gets
  // this VOD's date added, then a counter, until it is unique. uniqueTitle() records it.
  try { title = titleLedger.uniqueTitle(title, basename, "longform"); }
  catch (e) { warn(`Title ledger unavailable (${e.message}) - title not checked for repeats.`); }

  // Cut into a per-channel subfolder; filename = sanitized title, " (2)" on collision.
  const destDir = path.join(OUTPUT_DIR, word, brand);   // per-channel / per-account (round-robin), matching short-form
  // pCloud: destDir on P: is only the final home - the encode runs in the C: work mirror and is
  // place()d onto P: at the end (parked on C: if P: is missing). Don't touch P: here.
  if (!pcloud.isFinal(destDir) && !fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const safeName  = buildOutputName(title, basename, destDir);
  const finalPath = path.join(destDir, `${safeName}.mp4`);
  const outPath   = pcloud.workPath(finalPath);   // == finalPath when destDir isn't a pCloud path
  if (ip) ip.setOutput(outPath);   // so an interrupted run's partial files can be cleaned up
  // From here on, any error = nothing is produced: this run's partial files are removed and the VOD
  // fails (stays unmarked -> picked up again; the caller records the strike). No uncut/raw fallback.
  const partials = [".mp4", ".json", ".thumb.jpg", ".coldopen.mp4", ".jc.mp4", ".final.mp4"].map(x => outPath.replace(/\.mp4$/i, x));
  const failStep = (step, e) => {
    for (const f of partials) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {} }
    throw new Error(`${step} failed: ${ffErr(e && e.message)}`);
  };
  // Swear-mute: dip the audio to silence over censored-word spans (from whisper's bleep scan),
  // remapped into the cut's compressed timeline. Off if config.longform.bleep === false.
  const bleepOn = !(config.longform && config.longform.bleep === false);
  const cutBleeps = bleepOn ? remapBleeps(bleepIntervals, removalsFromSegs(segs, duration)) : [];
  if (cutBleeps.length) log(`Muting ${cutBleeps.length} censored span(s).`);
  // Jump-cut windows are picked BEFORE the cut so the punch-ins render inside the cut encode
  // (one encode = no extra generation loss). Not when the cold-open is on: it needs the
  // clean cut, so jump-cuts then stay a separate pass below. Best-effort: a failed scan or a
  // failed combined encode falls back to the plain cut.
  const reelOn = opt.edit === "tight" && !isReel && config.longform.reel && config.longform.reel.enabled;   // never a cold-open on a highlight reel
  // A VOD in a "<channel>-nocam" folder was recorded with the facecam off: no zooms (they'd land on nothing).
  const noCam = folderNoCam(vodPath, CHANNELS);
  const jcOn = !!(config.longform.jumpcut && config.longform.jumpcut.enabled) && !noCam && !isReel;
  if (noCam) log(`Jump-cuts: off (VOD is in a -nocam folder).`);
  else if (isReel) log(`Jump-cuts: off (highlight reel).`);
  let jump = null;
  if (jcOn && !reelOn) {
    try {
      const jcMotion  = await detectMotion(FFMPEG, vodPath, SCORER.motionFps || 2);
      const jcReplays = WATCH_PATH ? replayWindows(basename, WATCH_PATH, SCORER.replayBufferSec || 60, duration) : [];
      const jcBins    = scoreVOD({ duration, binSize: SCORER.binSize || 3, envelope, motion: jcMotion, wordData: words, replays: jcReplays, weights: SCORER.weights });
      const jcRaw     = pickJumps(jcBins).map(p => jumpWindow(p.center, words, duration)).map(w => [w.start, w.end]);
      const jcCut     = remapBleeps(jcRaw, removalsFromSegs(segs, duration)).map(([s, e]) => ({ start: s, end: e }));
      if (jcCut.length) { const dm = dims(vodPath); jump = { windows: jcCut, W: dm.w, H: dm.h }; }
      else log(`Jump-cuts: no peaks cleared min-score.`);
    } catch (e) { log(`Jump-cuts skipped (scan failed: ${e.message})`); jump = null; }
  }
  try {
    try { await runFfmpegCut(vodPath, outPath, segs, cutBleeps, jump); if (jump) log(`Jump-cuts: ${jump.windows.length} punch(es).`); }
    catch (e) {
      if (!jump) throw e;
      log(`Cut with jump-cuts failed (${String(e.message).slice(-200)}) - re-cutting without them.`);
      await runFfmpegCut(vodPath, outPath, segs, cutBleeps);
    }
  }
  catch (e) { failStep("cut", e); }

  // -- FX passes (reel cold-open + jump-cuts) ---------------------------------
  // The cold-open is built from the CLEAN cut first (carries no zoom-punches), then jump-cuts are
  // applied to the body, then the two are concatenated. Peaks are scored on the RAW vod and remapped
  // onto the cut timeline (same machinery as the swear-mutes) so nothing drifts. All best-effort: any
  // failure logs and leaves the plain cut intact, never blocking the post.
  try {
    const removals = removalsFromSegs(segs, duration);

    // Reel cold-open -- "tight" edits only, from the clean cut, before jump-cuts.
    let reelPath = null;
    if (reelOn) {
      const rp = outPath.replace(/\.mp4$/i, ".coldopen.mp4");
      const built = await coldOpenFromCut(outPath, rp);
      if (built) { reelPath = rp; log(`Reel: cold-open built.`); }
      else log(`Reel: not enough strong peaks -- no cold-open.`);
    }

    // Jump-cuts -- ALL channels. Score raw -> pick peaks -> windows -> remap onto the cut timeline.
    // Separate pass only when the reel is on (otherwise they were applied inside the cut above).
    if (jcOn && reelOn) {
      const jcMotion  = await detectMotion(FFMPEG, vodPath, SCORER.motionFps || 2);
      const jcReplays = WATCH_PATH ? replayWindows(basename, WATCH_PATH, SCORER.replayBufferSec || 60, duration) : [];
      const jcBins    = scoreVOD({ duration, binSize: SCORER.binSize || 3, envelope, motion: jcMotion, wordData: words, replays: jcReplays, weights: SCORER.weights });
      const jcRaw     = pickJumps(jcBins).map(p => jumpWindow(p.center, words, duration)).map(w => [w.start, w.end]);
      const jcCut     = remapBleeps(jcRaw, removals).map(([s, e]) => ({ start: s, end: e }));
      if (jcCut.length) {
        const jo = outPath.replace(/\.mp4$/i, ".jc.mp4");
        await applyJumpCuts(outPath, jcCut, jo);
        fs.copyFileSync(jo, outPath); try { fs.unlinkSync(jo); } catch (e) {}
        log(`Jump-cuts: ${jcCut.length} punch(es).`);
      } else log(`Jump-cuts: no peaks cleared min-score.`);
    }

    // Prepend the cold-open to the (jump-cut) body -> final, when a reel was built.
    if (reelPath) {
      const fo = outPath.replace(/\.mp4$/i, ".final.mp4");
      await concatVideos([reelPath, outPath], fo);
      fs.copyFileSync(fo, outPath); try { fs.unlinkSync(fo); } catch (e) {}
      try { fs.unlinkSync(reelPath); } catch (e) {}
      log(`Reel: cold-open prepended.`);
    }
  } catch (e) { failStep("effects (reel / jump-cuts)", e); }
  // ---------------------------------------------------------------------------

  // Thumbnail: blurred random frame from the final video + a uniform-random keyed face + hybrid
  // hook text (generated first, transcript line as fallback). Set on the YT upload; never blocks.
  // Highlight reels skip the custom thumbnail (YouTube picks one).
  let thumbnail = null;
  const thumbOn = !isReel && THUMB.enabled !== false && !!pickFace();
  if (!thumbOn) log(`Thumbnail: skipped (${isReel ? "highlight reel" : "no .png face cutouts in " + FACES_DIR}) - YouTube picks one.`);
  else try {
    thumbnail = await generateThumbnail({
      videoPath: outPath,
      transcriptText: words.map(w => w[2]).join(" "),
      title,
      outPath: outPath.replace(/\.mp4$/i, ".thumb.jpg"),
    });
  } catch (e) { failStep("thumbnail", e); }
  if (!thumbnail && thumbOn) failStep("thumbnail", new Error("no thumbnail was produced (see the [thumb] lines above)"));

  // CTA overlay (like/subscribe GIF, low-center for a few seconds) - separate pass on the
  // finished cut; audio is copied so the swear-mutes survive. No-op if disabled or no GIF.
  try { await applyCtaOverlay(outPath); } catch (e) { failStep("CTA overlay", e); }

  // Sidecar for the uploader. Route -> the chosen brand: a channel hosts both shorts and
  // long-form, so the uploader reuses the same per-brand YouTube token the shorts use.
  // Review mode (default for manual runs) writes status "review" so the uploader leaves it alone.
  const status = (opts && opts.review) ? "review" : "ready";
  const destinations = [{ service: "youtube", login: brand }];
  const sidecar = {
    kind: "longform",
    status,
    title,
    description,
    thumbnail: thumbnail ? finalPath.replace(/\.mp4$/i, ".thumb.jpg") : null,   // travels with the cut
    profile: name,
    keptSeconds: Math.round(keptSec),
    highlightReel: isReel,
    source: { filePath: vodPath.replace(/\\/g, "/"), filename: basename },
    routing: { channel: word, brand, profile: name, destinations, platforms: ["youtube"], youtubeLogin: brand },
    uploads: {},
  };
  const metaPath = outPath.replace(/\.mp4$/i, ".json");
  fs.writeFileSync(metaPath, JSON.stringify(sidecar, null, 2), "utf8");

  // Below the length floor -> QC-hold as not-fixable (a human decides), never handed to the uploader.
  if (!floorMet) {
    const heldChannel = qc.markHeld(sidecar, { code: "below-floor", reason: `below ${MIN_FLOOR_SEC}s floor (${Math.round(keptSec)}s kept)`, fixable: false }, "longform", destDir);
    fs.writeFileSync(metaPath, JSON.stringify(sidecar, null, 2), "utf8");
    await pcloud.place(outPath, path.join(qc.heldDir(heldChannel), path.basename(finalPath)));   // raw VOD kept (held)
    fs.writeFileSync(marker, JSON.stringify({ status: "held", reason: "below-floor", brand, title, at: new Date().toISOString() }, null, 2));
    try { fs.unlinkSync(pendingMarker); } catch {}
    warn(`Held "${basename}" - below the ${MIN_FLOOR_SEC}s floor (in QC-hold, not handed to the uploader).`);
    return "held";
  }

  const placed = await pcloud.place(outPath, finalPath);   // cut + .thumb.jpg + .json (last) -> P:, or parked on C:
  markReady({ marker, pendingMarker, basename, brand, word, title, name, outPath: finalPath, keptSec, floorMet, status });
  // Raw VOD -> Recycle Bin once a READY cut is on P: (review keeps it; parked -> the sweeper does it).
  // Only when config.pcloud.recycleRaws is on and pruneAfterPost is off (otherwise the raw waits for qc.prunePosted).
  pcloud.afterPlaced(placed);
  return "done";
}

// ── sweep + loop ─────────────────────────────────────────────────────────────
// ── failure strikes ──────────────────────────────────────────────────────────
// Any error = nothing is produced for that VOD (partial files removed) and it stays unmarked, so the
// next run picks it up again. Each failed RUN is a strike in <vod>.longform.fail.json; at MAX_FAILS
// the VOD is marked "failed" (sweeps skip it, pruning keeps it) and ONE Telegram message goes out -
// the "something is actually broken" signal. A clean run clears the strikes.
const MAX_FAILS = 3;
const PENDING_NOTES = [];
function failPath(v) { return v.replace(/\.mp4$/i, ".longform.fail.json"); }
function recordFailure(v, reason) {
  let rec = { count: 0, history: [] };
  try { rec = JSON.parse(fs.readFileSync(failPath(v), "utf8")); } catch (e) {}
  rec.count = (rec.count || 0) + 1;
  rec.last = reason;
  rec.history = [...(rec.history || []), { at: new Date().toISOString(), reason }].slice(-MAX_FAILS);
  try { fs.writeFileSync(failPath(v), JSON.stringify(rec, null, 2)); } catch (e) {}
  if (rec.count >= MAX_FAILS) {
    try { fs.writeFileSync(v.replace(/\.mp4$/i, ".longform.json"), JSON.stringify({ status: "failed", attempts: rec.count, reason, at: new Date().toISOString() }, null, 2)); } catch (e) {}
    if (rec.count === MAX_FAILS) PENDING_NOTES.push(Promise.resolve().then(() => notify.failure(`Long-form: ${path.basename(v)} failed ${MAX_FAILS} runs in a row and is now held. Last error: ${String(reason).slice(0, 300)}`)).catch(() => {}));
  }
  return rec.count;
}
function clearFailure(v) { try { fs.unlinkSync(failPath(v)); } catch (e) {} }
// ffmpeg's stderr is mostly progress noise; keep the lines that say what actually went wrong.
function ffErr(msg) {
  const lines = String(msg || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const key = lines.filter(l => /error|fail|invalid|cannot|no such|not found|unable/i.test(l));
  return (key.length ? key.slice(0, 3) : lines.slice(-2)).join(" | ").slice(0, 400);
}

async function sweep(reason) {
  const vods = listEligibleVods();
  if (!vods.length) { log(`Sweep (${reason}): no eligible VODs.`); return; }
  log(`Sweep (${reason}): ${vods.length} VOD(s).`);
  for (const [i, v] of vods.entries()) {           // sequential — never stack encodes
    // Scheduled sweeps start no new VOD once the quiet window has closed (longform.quietEnd). The VOD in progress finishes; the rest wait for the next window.
    // A manual run (run.bat now / node longform.js run) is not limited.
    if (reason === "quiet-hours" && !isQuietHours()) {
      log(`Quiet window closed (${QUIET_START}:00–${QUIET_END}:00) - ${vods.length - i} VOD(s) left for the next window.`);
      break;
    }
    // A VOD inside a channel folder is processed as that channel (drop-folder label beats the profile log).
    try { const r = await processVod(v, reason, folderLabel(v, CHANNELS) || undefined); if (r === "done" || r === "held") clearFailure(v); }
    catch (e) { const n = recordFailure(v, e.message); warn(`Failed "${path.basename(v)}" (strike ${n}/${MAX_FAILS}): ${e.message}`); }
  }
}

function consumeFlag() {
  if (fs.existsSync(FLAG_FILE)) {
    try { fs.unlinkSync(FLAG_FILE); } catch {}
    return true;
  }
  return false;
}

let lastDigestDay = "";
async function tick() {
  if (running) return;                             // guard against overlapping passes
  const today = new Date().toDateString();
  if (today !== lastDigestDay && new Date().getHours() >= 9) {   // once a day, after 9am
    lastDigestDay = today;
    qc.flushDigest().catch(() => {});
  }
  const override = consumeFlag();

  if (override) {
    running = true;
    log("Manual override — running now, ignoring quiet hours.");
    try { await sweep("manual override"); }
    finally { running = false; }
    return;
  }

  if (isQuietHours()) {
    if (Date.now() - lastScheduledSweep >= CHECK_EVERY_MIN * 60000) {
      lastScheduledSweep = Date.now();
      running = true;
      try { await sweep("quiet-hours"); }
      finally { running = false; }
    }
  } else if (Date.now() - lastIdleLog >= 30 * 60000) {   // throttle idle log
    lastIdleLog = Date.now();
    log(`Idle — outside quiet window (${QUIET_START}:00–${QUIET_END}:00). Drop run-now.flag to force a run.`);
  }
}

log(`Started. Watch: ${WATCH_PATH}`);
log(`Quiet window ${QUIET_START}:00–${QUIET_END}:00, sweep every ${CHECK_EVERY_MIN}m. Manual override: run.bat now`);
const CLI_CMD = process.argv[2];
if (CLI_CMD === "run") {
  // Manual run with an EXPLICIT channel override — for backlog VODs the auto-sweep can't tag.
  // Takes one or more targets (files and/or folders), all the SAME channel, given LAST. Default is
  // review-only (edits + organizes, sidecar status "review"); --post marks the result READY so the
  // uploader posts it.
  //   node longform.js run <vod1.mp4> [<vod2.mp4> ... | <folder>] <channel> [--post]
  (async () => {
    const { channel, doPost, files: vods } = await collectRunTargets(process.argv.slice(3), {
      usage: "usage: node longform.js run [<vod.mp4> ... | <folder>] <channel> [--post]", what: "VOD", warn });
    log(`Manual run: ${vods.length} VOD(s) as "${channel}"${doPost ? " [READY for the uploader]" : " [review only: edits + organizes, uploader skips]"}.`);
    const tally = { done: [], held: [], waiting: [], skipped: [] };
    const runOnce = async (v) => {
      try {
        const r = await processVod(v, "manual", channel, { review: !doPost });
        (tally[r] || tally.skipped).push(path.basename(v));
        if (r === "done" || r === "held") clearFailure(v);
        return null;
      } catch (e) { warn(`Failed "${path.basename(v)}": ${e.message}`); return e.message; }
    };
    const failed = [];
    for (const v of vods) { if (await runOnce(v)) failed.push(v); }
    // Failed VODs get one more try at the end of the run; only a second failure counts as a strike.
    const finalFails = [];
    if (failed.length) {
      log(`Retrying ${failed.length} failed VOD(s) once...`);
      for (const v of failed) { const err = await runOnce(v); if (err) finalFails.push({ v, err, n: recordFailure(v, err) }); }
    }
    log(`Manual run complete: ${tally.done.length} done, ${tally.held.length} held (below floor), ${tally.waiting.length} waiting (model down), ${tally.skipped.length} skipped, ${finalFails.length} failed.`);
    for (const f of finalFails) log(`  FAILED ${path.basename(f.v)} (strike ${f.n}/${MAX_FAILS}): ${f.err}`);
    await Promise.allSettled(PENDING_NOTES);
    process.exit(0);
  })();
} else if (require.main === module) {
  // Daemon mode only when run directly ("node longform.js"); require()-ing this file for a test or
  // a one-off no longer starts the sweep loop.
  tick();
  setInterval(tick, POLL_MS);
  pcloud.startSweeper();   // finished cuts parked on C: while P: was missing -> P: (lock-shared with the clipper)
}

module.exports = { processVod, listEligibleVods, buildLongformDescription, buildCreditDescription, creditTitle, creditLines, resolveOriginal, liftDescriptionLines,
  // cut building blocks (used by tests)
  keepSet, lengthRatioTrim, roomFloor, detectLoudness, detectWalkaway, subtractSpans, removalsFromSegs, runFfmpegCut, findFirst, findLast, CUES, makeClips };
