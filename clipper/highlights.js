// highlights.js — long-form highlight tools:
//   1. signal scorer   — audio / motion / speech / excitement words / replay flags -> scored 3 s bins,
//                        target length on an anchor curve, segment selection (config.longform.scorer)
//   2. cold-open reel  — top front/middle peaks cut into a short montage (config.longform.reel)
//   3. jump-cuts       — facecam punch-ins on scored peaks, held to the end of the sentence
//                        (config.longform.jumpcut)
//   4. block caps      — the model picks the best ~1-minute blocks up to a target length:
//                        capBlocks, steered by what each channel is about and looks for
//   5. clips          — every long VOD's scored blocks also become clips (scoreBlocks once, then
//                        capBlocks + pickClips)
//
// CLI (prototypes, write files next to the VOD, post nothing):
//   node highlights.js reel    "<vod.mp4>" [--transcribe] [--no-motion]
//   node highlights.js jumpcut "<vod.mp4>" [--full] [--no-transcribe] [--no-motion]
const fs   = require("fs");
const os   = require("os");
const path = require("path");
const config = require("./config");
const { VIDEO_ENC, execFile, execFileSync, sumTerms, posNum, BACKENDS, chat } = require("./common");

const L = config.longform || {};
const SCORER = L.scorer || {};
const FFMPEG  = config.ffmpeg || config.ffmpegPath || "ffmpeg";
const FFPROBE = config.ffprobePath || config.ffprobe || "ffprobe";
const WATCH_PATH = L.watchPath || (config.watchPaths || []).find(p => /Horizontal/i.test(p)) || "";

const nonNeg = (v, fallback) => (Number(v) >= 0 ? Number(v) : fallback);
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const sumLen = segs => segs.reduce((a, [s, e]) => a + (e - s), 0);
const probeDuration = v => parseFloat(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", v]).toString().trim()) || 0;
// Run ffmpeg with a filter graph; rejects with the tail of stderr.
function runFfmpeg(args, maxBuffer = 64 * 1024 * 1024) {
  return new Promise((res, rej) => execFile(FFMPEG, args, { maxBuffer }, (err, _o, stderr) => (err ? rej(new Error(stderr ? String(stderr) : err.message)) : res())));
}
const ENC = VIDEO_ENC;

// ── 1. signal scorer ─────────────────────────────────────────────────────────
// Cheap OFFLINE signals, no setup per kind of video: audio energy (ebur128 envelope), visual motion (signalstats
// YDIF), speech density + excitement words (wordData), and replay-clip timestamps (strongest keeps).
const EXCITEMENT = new Set(("no way omg wow holy insane crazy clutch nasty dude bro lets go got him " +
  "get wait what how oh yeah damn hell sheesh bruh gg unreal ridiculous disgusting filthy " +
  "actually bro chat huge massive").split(/\s+/));

// Target length from an anchor curve of [inputMin, targetMin] points (smooth, capped at both ends).
function targetSeconds(durationSec, anchors) {
  const d = durationSec / 60;
  const pts = (anchors || []).filter(p => Array.isArray(p) && p.length === 2).sort((a, b) => a[0] - b[0]);
  if (!pts.length) return durationSec;
  if (d <= pts[0][0]) return pts[0][1] * 60;
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length && d < last[0]; i++) {
    if (d <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return (y0 + (d - x0) / (x1 - x0) * (y1 - y0)) * 60;
    }
  }
  return last[1] * 60;
}

const pct = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a.length ? a[Math.floor(p * (a.length - 1))] : 0; };

// ebur128 momentary-loudness envelope: [[t, lufs], ...].
function detectLoudness(input) {
  return new Promise((resolve) => {
    execFile(FFMPEG, ["-hide_banner", "-nostats", "-vn", "-i", input, "-af", "ebur128", "-f", "null", "-"], { maxBuffer: 256 * 1024 * 1024 }, (err, _o, stderr) => {
      const env = [];
      for (const line of String(stderr || "").split(/\r?\n/)) {
        const m = line.match(/t:\s*([0-9.]+).*?M:\s*(-?[0-9.]+)/);
        if (m) { const t = parseFloat(m[1]), v = parseFloat(m[2]); if (isFinite(t) && isFinite(v)) env.push([t, v]); }
      }
      resolve(env);
    });
  });
}

// Visual motion: frame-to-frame luma diff sampled at fps. [[t, ydif], ...]; [] on failure.
function detectMotion(ffmpeg, input, fps) {
  return new Promise((resolve) => {
    const args = ["-hide_banner", "-nostats", "-i", input, "-vf", `fps=${fps || 2},signalstats,metadata=mode=print`, "-an", "-f", "null", "-"];
    execFile(ffmpeg, args, { maxBuffer: 512 * 1024 * 1024 }, (err, _o, stderr) => {
      const out = []; let t = null;
      for (const line of String(stderr || "").split(/\r?\n/)) {
        const tm = line.match(/pts_time:([0-9.]+)/);
        if (tm) { t = parseFloat(tm[1]); continue; }
        const y = line.match(/YDIF=([0-9.]+)/);
        if (y && t != null) { out.push([t, parseFloat(y[1])]); t = null; }
      }
      resolve(out);
    });
  });
}

// Replay flags -> keep windows on the VOD timeline. A replay saved at S covers ~[S - bufLen, S]; the VOD
// name is its own start time and both share OBS's clock.
function stampToEpoch(s) {
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2}) (\d{2})-(\d{2})-(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
}
function replayWindows(vodBasename, watchDir, bufLenSec, duration) {
  const vodStart = stampToEpoch(vodBasename);
  if (vodStart == null) return [];
  let files = [];
  try { files = fs.readdirSync(watchDir); } catch { return []; }
  const wins = [];
  for (const f of files) {
    if (!/^replay/i.test(f) || path.extname(f).toLowerCase() !== ".mp4") continue;
    const stamp = stampToEpoch(f);
    if (stamp == null) continue;
    const flag = (stamp - vodStart) / 1000;
    const s = Math.max(0, flag - (bufLenSec || 60)), e = Math.min(duration, flag);
    if (e > s) wins.push([s, e]);
  }
  return wins;
}

// Bin the VOD and score each bin from the signals.
function scoreVOD({ duration, binSize, envelope, motion, wordData, replays, weights }) {
  binSize = binSize || 3;
  const w = weights || {};
  const wA = w.audio ?? 1, wM = w.motion ?? 1, wS = w.speech ?? 0.6, wE = w.excitement ?? 2, wR = w.replay ?? 5;
  const n = Math.max(1, Math.ceil(duration / binSize));
  const bins = Array.from({ length: n }, (_, i) => ({ start: i * binSize, end: Math.min(duration, (i + 1) * binSize), score: 0 }));
  const binOf = t => Math.min(n - 1, Math.max(0, Math.floor(t / binSize)));

  const envV = (envelope || []).map(p => p[1]).filter(isFinite);
  const aBase = envV.length ? pct(envV, 0.5) : 0;                                  // median loudness
  const motV = (motion || []).map(p => p[1]).filter(isFinite);
  const mBase = motV.length ? pct(motV, 0.5) : 0, mHi = motV.length ? pct(motV, 0.9) : 1;
  const mRange = Math.max(1e-6, mHi - mBase);

  const aMax = new Array(n).fill(-Infinity);
  for (const [t, v] of (envelope || [])) if (isFinite(v)) { const b = binOf(t); if (v > aMax[b]) aMax[b] = v; }
  for (let i = 0; i < n; i++) if (aMax[i] > -Infinity) bins[i].score += wA * Math.max(0, (aMax[i] - aBase) / 6);

  const mSum = new Array(n).fill(0), mCnt = new Array(n).fill(0);
  for (const [t, v] of (motion || [])) if (isFinite(v)) { const b = binOf(t); mSum[b] += v; mCnt[b]++; }
  for (let i = 0; i < n; i++) if (mCnt[i]) bins[i].score += wM * Math.max(0, ((mSum[i] / mCnt[i]) - mBase) / mRange);

  for (const wd of (wordData || [])) {
    if (!Array.isArray(wd)) continue;
    const b = binOf(wd[0]);
    bins[b].score += wS * 0.15;                                                    // speech density
    if (EXCITEMENT.has(String(wd[2] || "").toLowerCase().replace(/[^a-z0-9']/g, ""))) bins[b].score += wE;
  }
  for (const [s, e] of (replays || [])) for (let i = binOf(s); i <= binOf(e); i++) bins[i].score += wR;
  return bins;
}

// Keep the highest-scoring bins up to the target (never padding with zero-score bins), then merge +
// pad into whole segments, so runtimes end on natural boundaries.
function selectSegments(bins, binSize, targetSec, opts = {}) {
  const pad = opts.pad ?? 2, mergeGap = opts.mergeGap ?? 4, minSeg = opts.minSeg ?? 2;
  const order = bins.map((b, i) => i).sort((a, b) => bins[b].score - bins[a].score);
  const keep = new Set(); let kept = 0;
  for (const i of order) {
    if (kept >= targetSec || bins[i].score <= 0) break;
    keep.add(i); kept += bins[i].end - bins[i].start;
  }
  const segs = [];
  for (const i of [...keep].sort((a, b) => a - b)) {
    const last = segs[segs.length - 1];
    if (last && bins[i].start - last[1] <= mergeGap) last[1] = bins[i].end;
    else segs.push([bins[i].start, bins[i].end]);
  }
  const dur = bins.length ? bins[bins.length - 1].end : 0;
  const merged = [];
  for (const seg of segs.map(([s, e]) => [Math.max(0, s - pad), Math.min(dur, e + pad)]).filter(([s, e]) => e - s >= minSeg).sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && seg[0] <= last[1]) last[1] = Math.max(last[1], seg[1]);
    else merged.push([seg[0], seg[1]]);
  }
  return merged;
}

// Score a file with the configured bin size and weights.
const scoreBins = (duration, { envelope = [], motion = [], wordData = [], replays = [] }) =>
  scoreVOD({ duration, binSize: SCORER.binSize || 3, envelope, motion, wordData, replays, weights: SCORER.weights });

// CLI: scan every signal for a file (loudness always; motion/transcribe optional; replays when watched).
async function scanSignals(file, basename, duration, { motion = true, transcribe = false } = {}) {
  console.log("scan: loudness...");
  const s = { envelope: await detectLoudness(file), motion: [], wordData: [], replays: [] };
  if (motion) { console.log("scan: motion..."); s.motion = await detectMotion(FFMPEG, file, SCORER.motionFps || 2); }
  if (transcribe) {
    console.log("scan: transcribe...");
    try { s.wordData = (await require("./whisper").transcribe(file))?.wordData || []; } catch (e) { console.warn("  transcribe failed: " + e.message); }
  }
  if (WATCH_PATH) s.replays = replayWindows(basename, WATCH_PATH, SCORER.replayBufferSec || 60, duration);
  console.log(`signals -> loudness:${s.envelope.length} motion:${s.motion.length} words:${s.wordData.length} replays:${s.replays.length}`);
  return s;
}

// ── 2. cold-open reel ────────────────────────────────────────────────────────
// Top peaks from the FRONT/MIDDLE only (the last protectTailPct can't spoil the ending). Fewer than
// `peaks` strong peaks -> no reel (fail-safe).
const R = L.reel || {};
const PEAKS        = posNum(R.peaks, 5);
const SLICE        = posNum(R.sliceSec, 3);
const PROTECT_TAIL = nonNeg(R.protectTailPct, 0.25);
const REEL_GAP     = posNum(R.minGapSec, 20);
const REEL_MIN     = nonNeg(R.minScore, 0.5);
const ORDER        = R.order || "chrono";   // "chrono" (time order) | "score" (punchiest first)

// Top PEAKS bins before the protected tail, score >= minScore, spaced >= minGap apart.
function pickPeaks(bins, duration) {
  const cutoff = duration * (1 - PROTECT_TAIL);
  const picks = [];
  for (const b of bins.filter(b => b.start < cutoff && b.score >= REEL_MIN).sort((a, b) => b.score - a.score)) {
    if (picks.length >= PEAKS) break;
    const center = (b.start + b.end) / 2;
    if (!picks.some(p => Math.abs(p.center - center) < REEL_GAP)) picks.push({ center, start: b.start, end: b.end, score: b.score });
  }
  return picks;
}
const orderPicks = picks => (ORDER === "score" ? picks.slice() : picks.slice().sort((a, b) => a.center - b.center));

// Trim a SLICE-second window around each pick and concat them (one ffmpeg pass).
async function buildReel(vod, picks, duration, outPath) {
  const slices = picks.map(p => {
    const s = Math.max(0, Math.min(duration, p.center + SLICE / 2) - SLICE);
    return [s, Math.min(duration, s + SLICE)];
  });
  const parts = [], labels = [];
  slices.forEach(([s, e], i) => {
    parts.push(`[0:v]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${i}]`, `[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[a${i}]`);
    labels.push(`[v${i}][a${i}]`);
  });
  const script = path.join(os.tmpdir(), `reel_${Date.now()}.txt`);
  fs.writeFileSync(script, parts.join(";") + ";" + labels.join("") + `concat=n=${slices.length}:v=1:a=1[outv][outa]`, "utf8");
  try {
    await runFfmpeg(["-y", "-i", vod, "-filter_complex_script", script, "-map", "[outv]", "-map", "[outa]", ...ENC, "-c:a", "aac", outPath]);
  } catch (e) {
    throw new Error(String(e.message).slice(-400));
  } finally {
    try { fs.unlinkSync(script); } catch {}
  }
  return slices;
}

// Cold-open montage FROM a finished cut (loudness + motion only). outPath, or null without enough peaks.
async function coldOpenFromCut(input, outPath) {
  const duration = probeDuration(input);
  const envelope = await detectLoudness(input);
  const motion = await detectMotion(FFMPEG, input, SCORER.motionFps || 2);
  const picks = pickPeaks(scoreBins(duration, { envelope, motion }), duration);
  if (picks.length < PEAKS) return null;
  await buildReel(input, orderPicks(picks), duration, outPath);
  return outPath;
}

async function reelCli(args) {
  const vod = args.find(a => !a.startsWith("--"));
  if (!vod || !fs.existsSync(vod)) { console.error('usage: node highlights.js reel "<vod.mp4>" [--transcribe] [--no-motion]'); process.exit(1); }
  const basename = path.basename(vod).replace(/\.mp4$/i, "");
  const duration = probeDuration(vod);
  console.log(`VOD: ${basename}  (${(duration / 60).toFixed(1)} min)`);
  console.log(`Reel: ${PEAKS} peaks x ${SLICE}s | protect last ${Math.round(PROTECT_TAIL * 100)}% | min-gap ${REEL_GAP}s | min-score ${REEL_MIN} | order ${ORDER}`);
  const picks = pickPeaks(scoreBins(duration, await scanSignals(vod, basename, duration, { motion: !args.includes("--no-motion"), transcribe: args.includes("--transcribe") })), duration);
  if (picks.length < PEAKS) {
    console.log(`\nFAIL-SAFE: only ${picks.length} strong peak(s) found (need ${PEAKS}) — no reel would be posted for this VOD.`);
    if (!picks.length) return;
    console.log("(building a partial reel anyway so you can see what it found)");
  }
  console.log("\nPicked peaks:");
  for (const p of picks.slice().sort((a, b) => a.center - b.center)) console.log(`  ${mmss(p.center)}   score ${p.score.toFixed(2)}`);
  const chosen = orderPicks(picks), outPath = vod.replace(/\.mp4$/i, ".reel.mp4");
  console.log(`\nBuilding ${chosen.length * SLICE}s reel -> ${path.basename(outPath)} ...`);
  const slices = await buildReel(vod, chosen, duration, outPath);
  console.log("Slices (s): " + slices.map(([s, e]) => `${s.toFixed(1)}-${e.toFixed(1)}`).join(", "));
  console.log("DONE -> " + outPath);
}

// ── 3. jump-cuts ─────────────────────────────────────────────────────────────
// Hard punch-ins on scored peaks, centred on the facecam, held until the next real pause.
const J = L.jumpcut || {};
const ZOOM      = Number(J.zoom) > 1 ? Number(J.zoom) : 4;
const HOLD      = posNum(J.holdSec, 2.5);       // fallback hold when no word data
const HOLD_MIN  = posNum(J.holdMinSec, 1.5);
const HOLD_MAX  = posNum(J.holdMaxSec, 6);
const PAUSE_GAP = posNum(J.pauseGapSec, 0.6);
const JUMP_GAP  = posNum(J.minGapSec, 35);
const JUMP_MIN  = nonNeg(J.minScore, 1.0);
const LEAD      = nonNeg(J.leadSec, 0.3);
const PREVIEW   = posNum(J.previewSec, 180);
const FCX = nonNeg(J.facecam?.x, 300);
const FCY = nonNeg(J.facecam?.y, 440);

function dims(v) {
  const o = execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate", "-of", "csv=p=0", v]).toString().trim().split(",");
  const fr = String(o[2] || "30/1").split("/");
  return { w: +o[0], h: +o[1], fps: Math.round((+fr[0]) / (+(fr[1] || 1))) || 30 };
}

// Jump times: score >= minScore, spaced >= minGap, chosen highest first, returned in time order.
function pickJumps(bins) {
  const picks = [];
  for (const b of bins.filter(b => b.score >= JUMP_MIN).sort((a, b) => b.score - a.score)) {
    const center = (b.start + b.end) / 2;
    if (!picks.some(p => Math.abs(p.center - center) < JUMP_GAP)) picks.push({ center, score: b.score });
  }
  return picks.sort((a, b) => a.center - b.center);
}

// End of the speech burst at/after t (through words until a gap >= pauseGap). null without word data.
function speechEndAfter(t, wordData) {
  if (!Array.isArray(wordData) || !wordData.length) return null;
  const i = wordData.findIndex(w => w[1] >= t);
  if (i < 0) return null;
  let end = wordData[i][1];
  for (let j = i + 1; j < wordData.length && wordData[j][0] - wordData[j - 1][1] < PAUSE_GAP; j++) end = wordData[j][1];
  return end;
}

// A jump's window: from LEAD before the peak until you stop talking, clamped to [holdMin, holdMax].
function jumpWindow(center, wordData, d) {
  const start = Math.max(0, center - LEAD);
  const se = speechEndAfter(center, wordData);
  const end = Math.max(start + HOLD_MIN, Math.min(se ?? start + HOLD, start + HOLD_MAX));
  return { start, end: Math.min(end, d) };
}

// Filter-graph fragment: the facecam region (W/ZOOM x H/ZOOM around facecam x,y, clamped) cropped,
// upscaled with lanczos and overlaid only inside the windows (instant step = jump cut). "" without windows.
function zoomGraph(inLabel, outLabel, windows, W, H) {
  if (!Array.isArray(windows) || !windows.length) return "";
  const cw = Math.max(2, Math.round(W / ZOOM / 2) * 2), ch = Math.max(2, Math.round(H / ZOOM / 2) * 2);
  const cx = Math.min(Math.max(0, Math.round(FCX - cw / 2)), W - cw);
  const cy = Math.min(Math.max(0, Math.round(FCY - ch / 2)), H - ch);
  const en = sumTerms(windows.map(w => `between(t,${Number(w.start).toFixed(2)},${Number(w.end).toFixed(2)})`));
  return `[${inLabel}]split=2[jcbase][jcsrc];[jcsrc]crop=${cw}:${ch}:${cx}:${cy},scale=${W}:${H}:flags=lanczos,setsar=1[jczoom];` +
         `[jcbase][jczoom]overlay=0:0:enable='${en}'[${outLabel}]`;
}

const renderJumps = (input, windows, W, H, outPath) => runFfmpeg(["-y", "-hide_banner", "-loglevel", "error", "-i", input,
  "-filter_complex", zoomGraph("0:v", "vout", windows, W, H), "-map", "[vout]", "-map", "0:a?", ...ENC, "-c:a", "aac", "-b:a", "192k", outPath]);

// Punch-ins on an existing file, windows ALREADY on its timeline. outPath, or null without windows.
async function applyJumpCuts(input, windows, outPath) {
  if (!Array.isArray(windows) || !windows.length) return null;
  const { w, h } = dims(input);
  await renderJumps(input, windows, w, h, outPath);
  return outPath;
}

async function jumpcutCli(args) {
  const vod = args.find(a => !a.startsWith("--"));
  const full = args.includes("--full");
  if (!vod || !fs.existsSync(vod)) { console.error('usage: node highlights.js jumpcut "<vod.mp4>" [--full] [--no-transcribe] [--no-motion]'); process.exit(1); }
  const origBase = path.basename(vod).replace(/\.mp4$/i, "");
  let work = vod;
  if (!full) {
    work = path.join(os.tmpdir(), `jc_preview_${Date.now()}.mp4`);
    execFileSync(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-ss", "0", "-t", String(PREVIEW), "-i", vod, "-c", "copy", work]);
  }
  try {
    const d = probeDuration(work);
    const { w: W, h: H, fps } = dims(work);
    console.log(`${origBase} — ${full ? "FULL" : "PREVIEW"} ${(d / 60).toFixed(1)}min @ ${W}x${H}/${fps}fps`);
    console.log(`Jump-cut: ${ZOOM}x, hold ${HOLD_MIN}-${HOLD_MAX}s (to end of speech), min-gap ${JUMP_GAP}s, min-score ${JUMP_MIN}, lead ${LEAD}s, facecam (${FCX},${FCY})`);
    const sig = await scanSignals(work, origBase, d, { motion: !args.includes("--no-motion"), transcribe: !args.includes("--no-transcribe") });
    const windows = pickJumps(scoreBins(d, sig)).map(p => ({ ...jumpWindow(p.center, sig.wordData, d), score: p.score, center: p.center }));
    console.log(`\n${windows.length} jump(s):`);
    for (const w of windows) console.log(`  ${mmss(w.center)}   hold ${(w.end - w.start).toFixed(1)}s   score ${w.score.toFixed(2)}`);
    if (!windows.length) { console.log("no peaks cleared min-score — lower config.longform.jumpcut.minScore."); return; }
    const outPath = vod.replace(/\.mp4$/i, full ? ".jumpcut.mp4" : ".jumpcut-preview.mp4");
    console.log(`\nrendering -> ${path.basename(outPath)} ...`);
    await renderJumps(work, windows, W, H, outPath);
    console.log("DONE -> " + outPath);
  } finally {
    if (!full) { try { fs.unlinkSync(work); } catch {} }
  }
}

// ── 4. block caps ────────────────────────────────────────────────────────────
// Runs on the long-form edit after walk-away removal:
//   1. Split into ~blockSec (60) s blocks of kept time, each ending at a pause >= 0.6 s or a sentence end.
//   2. Gate: one yes/no call per block; "no" = cut outright (never filler). An unusable reply keeps it.
//   3. Score each remaining block 1-100 (fresh context per call, temperature 0.2).
//   4. Keep the highest scores that fit targetSec (870 = 14:30), in recording order. A tied score that
//      doesn't all fit is ranked by an extra call; groups over 8 in batches, then one final call.
// ONE backend only (config.longform.scoring.backend, default the first enabled one), no fallback: a failed call throws
// ModelDownError and longform.js holds the VOD for a later pass.
// Prompts were picked by testing; change them with care.
class ModelDownError extends Error {}

// The prompts for one channel, written from its own settings: "about" (what it's about) and "lookFor" (what
// counts as a good moment). Both are optional; without "about" nothing is cut for being off topic.
const LOOK_FOR = "a funny line, a strong reaction, an interesting story, or a useful tip or explanation";
const SCORE_FORM = "Reply in exactly this form: <score from 1-100>|<one short line saying why>. Nothing else.";
function capFor(channel) {
  const ch = config.channels?.[channel];
  if (!ch) throw new Error(`no channel "${channel}" in config.json`);
  const about = ch.about || "", lookFor = ch.lookFor || LOOK_FOR;
  const what = `a long recording${about ? ` for a YouTube channel about ${about}` : ""}`;
  return {
    logTag: channel, title: channel, what: channel, tieTitle: channel, gateNote: ", topic check on", canGate: !!about,
    quiet: "(no talking in this piece)", cutWhy: "(off topic)",
    GATE_SYSTEM:
      `You are helping edit ${what}. You will see one roughly one-minute piece of the transcript. ` +
      `Does this piece fit a channel about ${about}? Doing it, talking about it and reacting to it all count. Reply with only yes or no.`,
    SYSTEM:
      `You are helping edit ${what} down to its best parts. You will see one roughly one-minute piece of the transcript. ` +
      `What we are looking for: ${lookFor}. Any one of these is enough. ` +
      `Rate how strong this piece is, from 1 (nothing we are looking for) to 100 (a must-keep). ` + SCORE_FORM,
    TIE_SYSTEM:
      `You are helping edit ${what} down to its best parts. You will see several pieces of the transcript, each with a letter. ` +
      `Order them from strongest to weakest. What we are looking for: ${lookFor}. ` +
      "Reply with only the letters in order, separated by commas (for example: C,A,B). Nothing else.",
    // Shorts only, when the channel's clips.scoreTwice is on: a second score beside the main one.
    CLIP_SYSTEM:
      `You are helping pick short clips (YouTube Shorts / TikTok) from ${what}. You will see one roughly one-minute piece of the transcript. ` +
      `Rate how well this piece would work as a standalone short clip: ${LOOK_FOR}; all count equally. 1 = nothing happens, 100 = a must-post clip. ` + SCORE_FORM,
  };
}
const TIE_MAX = 8, TIE_WORDS = 200, LETTERS = "ABCDEFGH";

function keptBetween(segs, a, b) {
  let k = 0;
  for (const [s, e] of segs) { const lo = Math.max(s, a), hi = Math.min(e, b); if (hi > lo) k += hi - lo; }
  return k;
}
function clipSegs(segs, a, b) {
  const out = [];
  for (const [s, e] of segs) { const lo = Math.max(s, a), hi = Math.min(e, b); if (hi - lo >= 0.05) out.push([lo, hi]); }
  return out;
}

// Blocks of ~BLOCK s kept time; boundaries sit between words (a pause >= 0.6 s or a word ending . ? !).
function buildBlocks(segs, words, BLOCK) {
  const start = segs[0][0], end = segs[segs.length - 1][1];
  const ws = words.filter(w => w[1] > start && w[0] < end);
  const cands = [];
  for (let i = 0; i + 1 < ws.length; i++) {
    if (ws[i + 1][0] - ws[i][1] >= 0.6 || /[.?!]["')]?$/.test(String(ws[i][2]).trim())) cands.push((ws[i][1] + ws[i + 1][0]) / 2);
  }
  const blocks = [];
  let b = start, ci = 0;
  while (b < end - 0.5) {
    while (ci < cands.length && cands[ci] <= b) ci++;
    let cut = null;
    for (let j = ci; j < cands.length; j++) {
      const k = keptBetween(segs, b, cands[j]);
      if (k >= BLOCK) { cut = cands[j]; break; }
      if (k >= BLOCK * 1.5) break;
    }
    if (cut == null) {
      if (keptBetween(segs, b, end) <= BLOCK * 1.5) cut = end;
      else { let t = b; while (keptBetween(segs, b, t) < BLOCK * 1.5) t += 1; cut = t; }
    }
    if (end - cut > 0 && keptBetween(segs, cut, end) < BLOCK / 3) cut = end;   // short tail merges back
    const bs = clipSegs(segs, b, cut);
    if (bs.length) {
      const text = ws.filter(w => { const m = (w[0] + w[1]) / 2; return m >= b && m < cut; }).map(w => w[2]).join(" ");
      blocks.push({ i: blocks.length + 1, from: b, to: cut, segs: bs, len: sumLen(bs), text });
    }
    b = cut;
  }
  return blocks;
}

// One question to the pinned backend: { value, raw, backend }; value null = replied but unusable
// (retried `attempts` times). A missing backend or a failed call throws ModelDownError.
async function askPinned(ctx, system, user, maxTokens, parse, what, attempts) {
  const backend = BACKENDS.find(b => b.name === ctx.backendName);
  if (!backend) throw new ModelDownError(`backend "${ctx.backendName}" not in config.titlegen.backends (or disabled)`);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let raw;
    try { raw = await chat(backend, system, user, { temperature: 0.2, maxTokens, multiline: true }); }
    catch (e) { throw new ModelDownError(`${backend.name} failed on ${what}: ${e.message}`); }
    const value = parse(raw);
    if (value != null) return { value, raw, backend: backend.name };
    ctx.log(`${what}: unusable reply from ${backend.name} ("${String(raw).slice(0, 60)}")${attempt < attempts ? " - retrying" : ""}`);
  }
  return { value: null, raw: null, backend: null };
}

const pieceText = (ctx, b) => (b.text.trim() ? `Transcript:\n"${b.text}"` : `Transcript: ${ctx.cap.quiet}`);

async function gateBlock(ctx, b) {
  const r = await askPinned(ctx, ctx.cap.GATE_SYSTEM, `${pieceText(ctx, b)}\n\nYes or no:`, 10,
    raw => String(raw).match(/\b(yes|no)\b/i)?.[1].toLowerCase() ?? null, `${ctx.cap.what}: gate #${b.i}`, 2);
  return { gate: r.value === "no" ? "cut" : "keep", gateAns: r.value };   // unusable -> keep (never cuts content)
}

async function scoreBlock(ctx, b, total, system = ctx.cap.SYSTEM) {
  const user = `Piece ${b.i} of ${total} (at ${mmss(b.from)} in the recording).\n${pieceText(ctx, b)}\n\nScore|why:`;
  const r = await askPinned(ctx, system, user, 60, raw => {
    const m = String(raw).match(/\b(100|[1-9][0-9]?)\b\s*\|?\s*(.*)/s);
    return m && +m[1] <= 100 ? { score: +m[1], why: m[2].replace(/\s+/g, " ").trim() } : null;
  }, `${ctx.cap.what}: score #${b.i}`, 2);
  return r.value ? { ...r.value, backend: r.backend } : { score: 0, why: "(no usable reply)", backend: null };
}

async function rankTies(ctx, group, label) {
  const user = group.map((b, k) => `Piece ${LETTERS[k]}:\n"${b.text.split(/\s+/).slice(0, TIE_WORDS).join(" ")}"`).join("\n\n") + "\n\nOrder:";
  const detail = `tie-break (score ${group[0].score}${label ? ", " + label : ""})`;
  const r = await askPinned(ctx, ctx.cap.TIE_SYSTEM, user, 40, raw => {
    const seen = [];
    for (const ch of String(raw).toUpperCase().match(/\b[A-H]\b/g) || []) { const k = LETTERS.indexOf(ch); if (k < group.length && !seen.includes(k)) seen.push(k); }
    return seen.length ? seen : null;
  }, `${ctx.cap.what}: ${detail}`, 1);
  const order = r.value ? [...r.value, ...group.map((_, k) => k).filter(k => !r.value.includes(k))].map(k => group[k]) : group;   // unnamed -> after, earliest first
  ctx.tieLog.push({ score: group[0].score, label, blocks: group.map(b => b.i), order: order.map(b => b.i), raw: r.raw });
  ctx.log(r.value
    ? `${ctx.cap.tieTitle}: ${detail}: ${group.map(b => "#" + b.i).join(" ")} -> ${order.map(b => "#" + b.i).join(" ")}`
    : `${ctx.cap.tieTitle}: ${detail}: no usable reply - earliest first.`);
  return order;
}

// Big ties (> TIE_MAX): batches of <= TIE_MAX, then ONE final call on just the blocks that could still
// change places across batches: each batch's top kHi (could be in the overall top) or bottom (n - kLo)
// (could be dropped), whichever set is smaller and <= TIE_MAX. Neither -> batch rankings interleaved.
async function rankTiesBatched(ctx, group, room) {
  const n = group.length;
  const fitCount = (lens) => { let t = 0, c = 0; for (const x of lens) { if (t + x > room) break; t += x; c++; } return c; };
  const lens = group.map(b => b.len);
  const kHi = fitCount(lens.slice().sort((a, b) => a - b));
  const kLo = fitCount(lens.slice().sort((a, b) => b - a));
  const size = Math.ceil(n / Math.ceil(n / TIE_MAX));
  const batches = [];
  for (let s = 0; s < n; s += size) batches.push(group.slice(s, s + size));
  const ranked = [];
  for (let j = 0; j < batches.length; j++) ranked.push(await rankTies(ctx, batches[j], `batch ${j + 1}/${batches.length}`));
  const merged = [];
  for (let r = 0; merged.length < n; r++) for (const rk of ranked) if (rk[r]) merged.push(rk[r]);
  const top = ranked.flatMap(rk => rk.slice(0, kHi));
  const bottom = ranked.flatMap(rk => rk.slice(Math.max(0, rk.length - (n - kLo))));
  if (top.length < n && top.length <= TIE_MAX && top.length <= bottom.length) {
    return [...await rankTies(ctx, top, "final (top of each batch)"), ...merged.filter(b => !top.includes(b))];
  }
  if (bottom.length < n && bottom.length <= TIE_MAX) {
    return [...merged.filter(b => !bottom.includes(b)), ...await rankTies(ctx, bottom, "final (bottom of each batch)")];
  }
  ctx.log(`${ctx.cap.tieTitle}: tie-break (score ${group[0].score}): final round would need > ${TIE_MAX} blocks - batch rankings interleaved.`);
  return merged;
}

async function pick(ctx, blocks, target, ties) {
  for (const b of blocks) if (b.gate === "cut") b.kept = false;
  const ranked = blocks.filter(b => b.gate !== "cut").sort((a, b) => (b.score - a.score) || (a.i - b.i));
  const groups = [];
  for (const bl of ranked) { const g = groups[groups.length - 1]; if (g && g[0].score === bl.score) g.push(bl); else groups.push([bl]); }
  let total = 0;
  for (let group of groups) {
    const groupLen = group.reduce((a, b) => a + b.len, 0);
    if (ties === "llm" && group.length > 1 && total + groupLen > target && group.some(b => total + b.len <= target)) {
      group = group.length <= TIE_MAX ? await rankTies(ctx, group, "") : await rankTiesBatched(ctx, group, target - total);
    }
    for (const bl of group) {
      bl.kept = total + bl.len <= target;
      if (bl.kept) total += bl.len;
    }
  }
  return total;
}

// Gate + score every ~1-min block of the edit ONCE. The result feeds both the long-form caps (capBlocks,
// via opts.scored) and the clips (pickClips), so no block is ever scored twice.
// segs = the edit ([[start, end], ...] in recording time), words = whisper wordData.
// Returns { channel, ctx, blocks, liveSec }. Throws ModelDownError if the model is down.
async function scoreBlocks(channel, segs, words, opts = {}) {
  const cap = capFor(channel);
  const ctx = { cap, backendName: opts.backend || L.scoring?.backend || BACKENDS[0]?.name, tieLog: [], log: opts.log || (m => console.log(`[${cap.logTag}] ${m}`)) };
  const gateOn = opts.gate !== false && cap.canGate;
  const liveSec = sumLen(segs);
  const blocks = buildBlocks(segs, words, opts.blockSec ?? 60);
  ctx.log(`${cap.title}: scoring a ${mmss(liveSec)} edit - ${blocks.length} block(s)${gateOn ? cap.gateNote : ""}.`);
  if (gateOn) {
    for (const b of blocks) Object.assign(b, await gateBlock(ctx, b));
    if (blocks.length && blocks.every(b => b.gate === "cut")) {   // a different kind of video than usual: judge it on its own
      for (const b of blocks) b.gate = "keep";
      ctx.log(`${cap.title}: nothing here matches "about" in config.json - topic check ignored for this video.`);
    }
  }
  for (const b of blocks) {
    if (b.gate === "cut") { Object.assign(b, { score: 0, why: cap.cutWhy }); ctx.log(`  #${b.i} ${mmss(b.from)} ${Math.round(b.len)}s -> off topic (cut)`); continue; }
    Object.assign(b, await scoreBlock(ctx, b, blocks.length));
    ctx.log(`  #${b.i} ${mmss(b.from)} ${Math.round(b.len)}s -> ${b.score} ${b.why}`);
  }
  return { channel, ctx, blocks, liveSec };
}

// Long-form cap: keep the best blocks that fit opts.targetSec. Uses opts.scored if given, else scores now.
// Returns { capped, segs, liveSec, capSec, blocks, tieLog }. Throws ModelDownError if the model is down.
async function capBlocks(channel, segs, words, opts = {}) {
  const sc = opts.scored || await scoreBlocks(channel, segs, words, opts);
  const { ctx, blocks, liveSec } = sc, cap = ctx.cap;
  const target = opts.targetSec ?? 870;
  ctx.log(`${cap.title}: edit ${mmss(liveSec)}, target ${mmss(target)} - ${blocks.length} block(s).`);
  const capSec = await pick(ctx, blocks, target, opts.ties || "llm");
  const kept = blocks.filter(b => b.kept);
  ctx.log(`${cap.title}: kept ${kept.length}/${blocks.length} blocks = ${mmss(capSec)} (blocks ${kept.map(b => "#" + b.i).join(" ") || "none"}).`);
  return { capped: true, segs: kept.flatMap(b => b.segs).sort((a, b) => a[0] - b[0]), liveSec, capSec, blocks, tieLog: ctx.tieLog };
}

// Clips: every scored block becomes a clip candidate as-is (same ~60-90 s blocks the
// long-form scores). Picked: every block scoring >= minScore, never fewer than minClips (topped up by score
// from gate-passed blocks, then from gated-out blocks, scored now; a tie on the last slot is ranked by the
// model). An edit with fewer blocks than minClips gives every block. Returns the picks in recording order.
async function pickClips(sc, opts = {}) {
  const { ctx, blocks } = sc;
  const minClips = opts.minClips ?? 3, minScore = opts.minScore ?? 80;
  const passed = blocks.filter(b => b.gate !== "cut");
  const picks = passed.filter(b => b.score >= minScore);
  const topUp = async (pool, label) => {
    const need = minClips - picks.length;
    if (need <= 0 || !pool.length) return;
    let ranked = pool.slice().sort((a, b) => (b.score - a.score) || (a.i - b.i));
    if (ranked.length > need) {
      const edge = ranked[need - 1].score;
      const group = ranked.filter(b => b.score === edge);
      const inCount = ranked.slice(0, need).filter(b => b.score === edge).length;
      if (group.length > inCount && group.length <= TIE_MAX) {
        const order = await rankTies(ctx, group, `clip top-up${label}`);
        ranked = [...ranked.filter(b => b.score > edge), ...order, ...ranked.filter(b => b.score < edge)];
      }
    }
    for (const b of ranked.slice(0, need)) { b.topUp = label ? label.trim() : "below cutoff"; picks.push(b); }
  };
  await topUp(passed.filter(b => b.score < minScore), "");
  if (picks.length < minClips) {
    const gated = blocks.filter(b => b.gate === "cut");
    for (const b of gated) { Object.assign(b, await scoreBlock(ctx, b, blocks.length)); ctx.log(`  #${b.i} (gated out, scored for a clip) -> ${b.score} ${b.why}`); }
    await topUp(gated, " (gated out)");
  }
  picks.sort((a, b) => a.from - b.from);
  ctx.log(`Clips: ${picks.length} picked (${picks.filter(b => !b.topUp).length} at >= ${minScore}): ${picks.map(b => `#${b.i}=${b.score}`).join(" ") || "none"}.`);
  return picks;
}

// clips.scoreTwice: every block gets BOTH scores, the channel's own ("lookFor") and how well it stands alone as
// a clip, even if it was off topic; the higher one counts. The blocks themselves are never changed (copies are returned), so the
// long-form cap still sees only the topic check and the main score.
// chooseClips (no model calls) picks:
//   1. every block >= minScore with >= minWords words (no maximum)
//   2. below minClips: blocks >= fillScore with >= minWords words, best first
//   3. still below: blocks >= fillScore with fewer words, most words first
//   4. still below: the best of the rest, so a VOD always gives minClips (or every block, if it has fewer)
const wordCount = (b) => String(b.text || "").split(/\s+/).filter(Boolean).length;
function chooseClips(blocks, opts = {}) {
  const minClips = opts.minClips ?? 5, minScore = opts.minScore ?? 75, fillScore = opts.fillScore ?? 60, minWords = opts.minWords ?? 60;
  const all = blocks.map(b => {
    const clip = b.clipScore >= b.mainScore;
    return { ...b, words: wordCount(b), score: clip ? b.clipScore : b.mainScore, why: clip ? b.clipWhy : b.mainWhy, scoredAs: clip ? "clippable" : "main" };
  });
  const byScore = (a, b) => (b.score - a.score) || (b.words - a.words) || (a.i - b.i);
  const byWords = (a, b) => (b.words - a.words) || (b.score - a.score) || (a.i - b.i);
  const picks = all.filter(b => b.score >= minScore && b.words >= minWords);
  const fill = (test, order, label) => {
    const need = minClips - picks.length;
    if (need > 0) for (const b of all.filter(b => !picks.includes(b) && test(b)).sort(order).slice(0, need)) { b.topUp = label; picks.push(b); }
  };
  fill(b => b.score >= fillScore && b.words >= minWords, byScore, `${fillScore}+`);
  fill(b => b.score >= fillScore, byWords, `${fillScore}+, under ${minWords} words`);
  fill(() => true, byScore, `below ${fillScore}`);
  return picks.sort((a, b) => a.from - b.from);
}
async function pickBestClips(sc, opts = {}) {
  const { ctx, blocks } = sc;
  const scored = [];
  for (const b of blocks) {
    const main = b.gate === "cut" ? await scoreBlock(ctx, b, blocks.length) : b;   // gated out: not scored yet
    const clip = await scoreBlock(ctx, b, blocks.length, ctx.cap.CLIP_SYSTEM);
    scored.push({ ...b, mainScore: main.score, mainWhy: main.why, clipScore: clip.score, clipWhy: clip.why });
    ctx.log(`  clip #${b.i} ${mmss(b.from)} ${wordCount(b)} words -> main ${main.score}, clippable ${clip.score} (${clip.why})`);
  }
  const picks = chooseClips(scored, opts);
  ctx.log(`Clips: ${picks.length} picked (${picks.filter(b => !b.topUp).length} at >= ${opts.minScore ?? 75}): ${picks.map(b => `#${b.i}=${b.score}${b.topUp ? "*" : ""}`).join(" ") || "none"}.`);
  return picks;
}

module.exports = {
  targetSeconds, detectLoudness, detectMotion, replayWindows, scoreVOD, selectSegments,
  pickPeaks, buildReel, coldOpenFromCut,
  pickJumps, speechEndAfter, jumpWindow, zoomGraph, applyJumpCuts, dims,
  capBlocks, capFor, ModelDownError, buildBlocks,
  scoreBlocks, pickClips, pickBestClips, chooseClips,
};

if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  const run = { reel: reelCli, jumpcut: jumpcutCli }[cmd];
  if (!run) { console.error('usage: node highlights.js reel "<vod.mp4>" [--transcribe] [--no-motion] | jumpcut "<vod.mp4>" [--full] [--no-transcribe] [--no-motion]'); process.exit(1); }
  run(args).catch(e => { console.error(`${cmd} error: ${e.message}`); process.exit(1); });
}
