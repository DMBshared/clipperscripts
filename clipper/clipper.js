// clipper.js — the short-form clipper: watches the capture folders for Replay clips, edits each one
// into a vertical short (trim, gap-compress, captions, bleeps, music bed, CTA, title card) and hands it
// to the poster by writing it into its brand's upload-queue. Nothing here posts.
//
// Sections:
//   1. routing        — which account a clip goes to (they take turns, or the channel's first one)
//   2. queue          — enqueue into <channel>/<brand>/upload-queue (+ sidecar), outputs of a source
//   3. edit tools     — front trim, gap compression, word-timed captions (long-form uses some of these)
//   4. processing     — one clip at a time, newest first; the ffmpeg encode
//   5. watcher        — new Replay clips in the capture roots (+ lane subfolders), burst dedup
//   6. clip pipeline  — dedup -> record-time profile -> transcribe -> title -> encode -> queue / hold
//   7. start          — profile from current-profile.txt (or a menu), then watch
//
//   node clipper.js                                       start (start-clipper.bat)
//   node clipper.js run [<clip|folder> ...] <channel> [--post]   manual run (review only unless --post)
const fs   = require("fs");
const os   = require("os");
const path = require("path");
const { execFile } = require("child_process");
const config = require("./config");
const { VIDEO_ENC, notify, sumTerms, readJson, writeJson, channelOutputDir, platformName, collectRunTargets,
  profileForClip, currentProfileWord, folderLabel } = require("./common");
const { generateTitle, describeClip, buildDescription, applyCorrections, censorProfanity, SLURS } = require("./titles");
const { transcribe } = require("./whisper");
const qc = require("./qc");
const pcloud = require("./pcloud");

const CHANNELS = Object.keys(config.channels || {});
const STATE_DIR = path.join(__dirname, "state");
const activeProfile = () => config.profiles?.[config.activeProfile] || null;
const activeChannel = () => activeProfile()?.channel || config.activeProfile;

// ── 1. routing ───────────────────────────────────────────────────────────────
// roundRobin holds a per-channel pointer to the LAST brand a clip went to; the next goes to (pointer + 1).
const ROTATION_PATH = path.join(STATE_DIR, "rotation.json");
const freshRotation = () => ({ roundRobin: {} });

function loadRotation() {
  if (!fs.existsSync(ROTATION_PATH)) { writeJson(ROTATION_PATH, freshRotation()); return freshRotation(); }
  const state = readJson(ROTATION_PATH, null);
  if (!state) {
    console.warn("[routing] Corrupt rotation.json - resetting");
    writeJson(ROTATION_PATH, freshRotation());
    return freshRotation();
  }
  if (!state.roundRobin || typeof state.roundRobin !== "object") state.roundRobin = {};
  return state;
}
const saveRotation = state => writeJson(ROTATION_PATH, state);

// A profile's channel (each channel has one profile of the same name).
const channelForProfile = (name, profile) => profile?.channel || name;
// Brands in a channel, in config order (stable round-robin order).
const brandsForChannel = channel => Object.entries(config.brands || {}).filter(([, b]) => b?.channel === channel).map(([slug, b]) => ({ slug, ...b }));

// { channel, brand, brandName, profile, youtubeLogin, platforms, destinations }. One clip goes to exactly
// ONE brand (= YouTube account) of its channel. With several accounts they take turns (config.channels.<channel>.rotate,
// default true); with rotate: false everything goes to the first account.
function decideRoute() {
  const name = config.activeProfile;
  const channel = channelForProfile(name, activeProfile());
  const brands = brandsForChannel(channel);
  if (!brands.length) {
    console.warn(`[routing] No brands defined for channel "${channel}" - shorts-only fallback`);
    return { channel, brand: null, profile: name, youtubeLogin: "shorts", platforms: ["youtube"], destinations: [] };
  }
  let chosen;
  if (config.channels?.[channel]?.rotate !== false) {
    const state = loadRotation();
    const prev = Number.isInteger(state.roundRobin[channel]) ? state.roundRobin[channel] : -1;
    state.roundRobin[channel] = (prev + 1) % brands.length;
    saveRotation(state);
    chosen = brands[state.roundRobin[channel]];
  } else {
    const main = config.descriptions?.[channel]?.mainBrand || null;
    chosen = brands.find(b => b.slug === main) || brands[0];
  }
  const destinations = Array.isArray(chosen.destinations) ? chosen.destinations : [];
  const platforms = [...new Set(destinations.map(platformName).filter(Boolean))];
  console.log(`[routing] ${channel} -> ${chosen.slug} [${platforms.join(", ")}]`);
  return {
    channel, brand: chosen.slug, brandName: chosen.name || chosen.slug, profile: name,
    youtubeLogin: destinations.find(d => d.service === "youtube")?.login || chosen.slug,
    platforms, destinations,
  };
}

// ── 2. queue ─────────────────────────────────────────────────────────────────
const sourceKey = name => String(name || "").trim().toLowerCase();
// Every sidecar (.json) in `dir` with its parsed contents.
function sidecarsIn(dir) {
  let ents; try { ents = fs.readdirSync(dir); } catch { return []; }
  return ents.filter(f => f.toLowerCase().endsWith(".json")).map(f => ({ f, json: path.join(dir, f), sc: readJson(path.join(dir, f), null) })).filter(x => x.sc);
}

// One source -> one queued clip: before a (re)processed clip is queued, move any OLDER clip from the SAME
// source out of the queues to <channel>/_replaced/ (recoverable), so the poster never picks the stale twin.
function removePriorFromSource(sourceFilename, keepMp4) {
  const key = sourceKey(sourceFilename);
  if (!key) return 0;
  const queues = [
    ...Object.entries(config.brands || {}).map(([slug, b]) => ({ channel: b.channel, dir: path.join(channelOutputDir(b.channel), slug, "upload-queue") })),
    ...CHANNELS.map(channel => ({ channel, dir: path.join(channelOutputDir(channel), "upload-queue") })),
  ];
  let moved = 0;
  for (const { channel, dir } of queues) {
    for (const { f, json, sc } of sidecarsIn(dir)) {
      if (sourceKey(sc.source?.filename) !== key || !sc.source?.filename) continue;
      if (keepMp4 && path.resolve(json.slice(0, -5) + ".mp4") === path.resolve(keepMp4)) continue;
      const nameBase = f.slice(0, -5);
      const replacedDir = path.join(channelOutputDir(channel), "_replaced");
      fs.mkdirSync(replacedDir, { recursive: true });
      for (const g of fs.readdirSync(dir)) {
        if (g.replace(/\.[^.]+$/, "") === nameBase) { try { fs.renameSync(path.join(dir, g), path.join(replacedDir, g)); } catch {} }
      }
      moved++;
    }
  }
  return moved;
}

// Every finished output made from a source replay, anywhere under the channel folders (root, upload-queue,
// <brand>/upload-queue, _review, _no-speech, QC-hold, _posted) and their C: pending mirrors.
// posted = archived in _posted or any upload already succeeded (can't be taken back).
function outputsFromSource(sourceFilename) {
  const key = sourceKey(sourceFilename);
  if (!key) return [];
  const finals = CHANNELS.map(channelOutputDir).filter(Boolean);
  const found = [];
  for (const root of new Set([...finals, ...finals.filter(pcloud.isFinal).map(pcloud.pendingPath)])) {
    let subs;
    try { subs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name)); } catch { continue; }
    for (const dir of [root, ...subs, ...subs.map(d => path.join(d, "upload-queue"))]) {
      for (const { json, sc } of sidecarsIn(dir)) {
        if (!sc.source?.filename || sourceKey(sc.source.filename) !== key) continue;
        const posted = path.basename(dir).toLowerCase() === "_posted" || Object.values(sc.uploads || {}).some(u => u && (u.status === "success" || u.videoId));
        found.push({ mp4: json.slice(0, -5) + ".mp4", json, sidecar: sc, posted });
      }
    }
  }
  return found;
}

// Route the clip, write its sidecar next to the encode and place both into the brand's upload-queue
// (P: via pcloud; parked on C: while P: is missing). opts.hold = { code, reason }: same sidecar, but the
// clip goes to <channel>/QC-hold as a judgment hold (the poster moves it to _review). Raw kept when held.
async function enqueue(processedPath, title, meta, descLead, opts = {}) {
  const hold = opts.hold;
  const routing = decideRoute(meta);
  const { channel, brand } = routing;
  const queueDir = path.join(channelOutputDir(channel), ...(brand ? [brand] : []), "upload-queue");
  const dest = path.join(hold ? path.join(channelOutputDir(channel), "QC-hold") : queueDir, path.basename(processedPath));
  const replaced = hold ? 0 : removePriorFromSource(meta.filename, dest);
  if (replaced) console.log(`[queue] Replaced ${replaced} older clip(s) from the same source -> _replaced/`);

  const sidecar = {
    title,
    description: buildDescription(channel, brand, descLead),
    videoPath: dest.replace(/\\/g, "/"),
    source: { filePath: meta.filePath.replace(/\\/g, "/"), filename: meta.filename },
    routing: { channel, brand, profile: routing.profile, youtubeLogin: routing.youtubeLogin, platforms: routing.platforms, destinations: routing.destinations || [] },
    uploads: Object.fromEntries(routing.platforms.map(p => [p, { status: "pending", attempts: 0, lastError: null, videoId: null }])),
  };
  // Measured length after the encode: the poster's length gate reads it instead of running ffprobe.
  if (Number(opts.durationSec) > 0) sidecar.durationSec = Number(Number(opts.durationSec).toFixed(3));
  if (hold) {
    sidecar.qc = {
      held: true, kind: "short", code: hold.code, reason: hold.reason, fixable: false,
      from: queueDir.replace(/\\/g, "/"), brand: brand || null, channel, at: new Date().toISOString(),
    };
    try { qc.queueDigest({ event: "held", title, brand: brand || null, channel, reason: hold.reason }); } catch {}
  }
  // Sidecar beside the encode first so place() carries it (JSON last): the poster never sees a queue
  // .json before its .mp4 is complete.
  fs.writeFileSync(processedPath.replace(/\.mp4$/i, ".json"), JSON.stringify(sidecar, null, 2), "utf8");
  const placed = await pcloud.place(processedPath, dest);
  const parked = placed.final ? "" : ", parked on C: until P: is back";
  if (hold) {
    console.log(`[queue:${brand || channel}] Held in QC-hold (${hold.reason}): "${title}" -> ${placed.path}${placed.final ? "" : " (parked on C: until P: is back)"}`);
    return;
  }
  pcloud.afterPlaced(placed);   // raw -> Recycle Bin once the output is on P: (pending: the sweeper does it)
  let pending = "?"; try { pending = fs.readdirSync(path.dirname(placed.path)).filter(f => f.toLowerCase().endsWith(".mp4")).length; } catch {}
  console.log(`[queue:${brand || channel}] Queued: "${title}" -> ${routing.youtubeLogin} YT [${routing.platforms.join(", ")}] (${pending} in queue${parked})`);
}

// ── 3. edit tools ────────────────────────────────────────────────────────────
// Front trim: one offset drives video, SRT and bleeps so they stay in sync.
const pickLeadIn = (min, max) => min + Math.random() * (max - min);
// firstSpeech (s) -> trimStart >= 0 (0 = don't trim), leaving a random min..max lead-in.
function computeTrimStart(firstSpeech, opts = {}) {
  if (typeof firstSpeech !== "number" || firstSpeech <= 0) return 0;
  return Math.max(0, Number((firstSpeech - pickLeadIn(opts.min ?? 5, opts.max ?? 10)).toFixed(3)));
}
// Shorts must be LONGER than this (8 s; TikTok refused a 2.4 s short). A finished short at
// or under it is held, never queued; the replay trim fallback (planTrim) uses it too. config.minShortSeconds overrides.
// One rule, shared with the poster's gate (qc.js).
const MIN_SHORT_SEC = qc.MIN_SHORT_SEC;
// Scorer clips: cut by longform.js from a scored ~60-90 s block into longform.clips.outputDir. The block
// already starts at its setup and has no dead air, so the replay front trim must not touch it.
function isScorerClip(filePath) {
  const dir = config.longform?.clips?.outputDir;
  if (!dir || !filePath) return false;
  return path.resolve(String(filePath)).toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep);
}
// Front trim for one clip -> { trimStart, why }. Scorer clips: none (the
// "lastSpeech" anchor restarts at every 2 s pause, so on a talking block it kept only the last sentence:
// 60-89 s cuts became 5.8-9.6 s shorts). Replays: the profile anchor; if that would leave MIN_SHORT_SEC or
// less of the clip, fall back to the first-speech anchor, then to no trim.
function planTrim(profile, result, clipDur, scorer) {
  if (scorer) return { trimStart: 0, why: "scorer clip: whole block kept" };
  if (profile.trim === false || !result) return { trimStart: 0, why: "no trim" };
  const lastSpeech = (profile.trimAnchor || "first") === "lastSpeech";
  const lead = profile.trimLead || (lastSpeech ? [0.5, 1.5] : [5, 10]);
  const leaves = t => typeof clipDur !== "number" || clipDur - t > MIN_SHORT_SEC;
  let t = computeTrimStart(lastSpeech ? result.lastSpeechStart : result.firstSpeech, { min: lead[0], max: lead[1] });
  if (leaves(t)) return { trimStart: t, why: lastSpeech ? "last speech" : "first speech" };
  if (lastSpeech) {
    t = computeTrimStart(result.firstSpeech, { min: 5, max: 10 });
    if (leaves(t)) return { trimStart: t, why: "first speech (last-speech trim would leave too little)" };
  }
  return { trimStart: 0, why: "no trim (any trim would leave too little)" };
}
const SRT_TS = /(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})/;
const toMs = (h, m, s, ms) => ((+h) * 3600 + (+m) * 60 + (+s)) * 1000 + (+ms);
function fmtTs(t) {
  t = Math.max(0, t);
  const ms = Math.round(t % 1000); t = Math.floor(t / 1000);
  const s = t % 60; t = Math.floor(t / 60);
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return `${p(Math.floor(t / 60))}:${p(t % 60)}:${p(s)},${p(ms, 3)}`;
}
// Shift SRT cues earlier by offset seconds: cues ending before 0 dropped, straddling ones clamped, renumbered.
function shiftSrt(srtText, offset) {
  if (!offset) return srtText;
  const offMs = offset * 1000, out = [];
  for (const b of srtText.split(/\r?\n\r?\n/)) {
    const m = b.match(SRT_TS);
    if (!m) continue;
    const start = Math.max(0, toMs(m[1], m[2], m[3], m[4]) - offMs), end = toMs(m[5], m[6], m[7], m[8]) - offMs;
    if (end <= 0) continue;
    const lines = b.split(/\r?\n/);
    out.push(`${out.length + 1}\n${fmtTs(start)} --> ${fmtTs(end)}\n${lines.slice(lines.findIndex(l => SRT_TS.test(l)) + 1).join("\n")}`);
  }
  return out.join("\n\n") + (out.length ? "\n" : "");
}
// Shift bleep intervals earlier by offset; drop/clamp negatives.
function shiftBleeps(intervals, offset) {
  if (!offset || !Array.isArray(intervals)) return intervals || [];
  return intervals.filter(iv => iv[1] - offset > 0).map(iv => [Math.max(0, Number((iv[0] - offset).toFixed(3))), Number((iv[1] - offset).toFixed(3))]);
}

// Gap compression: cut the middle out of long silent gaps between words, keeping a buffer of footage on
// each side. Computed on the ORIGINAL timeline; the removals drive the cut and the caption/bleep remap.
const mergeSpans = spans => {
  const merged = [];
  for (const r of spans.slice().sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
};
// opts: { trimStart, gapThreshold (3), buffer (1), leadBuffer, trailBuffer, minCut (0.75) }
function computeRemovals(wordData, opts = {}) {
  const gapThreshold = opts.gapThreshold ?? 3.0, buffer = opts.buffer ?? 1.0;
  const leadBuffer = opts.leadBuffer ?? buffer, trailBuffer = opts.trailBuffer ?? buffer, minCut = opts.minCut ?? 0.75;
  const removals = opts.trimStart > 0 ? [[0, opts.trimStart]] : [];
  const words = (wordData || []).filter(w => Array.isArray(w) && typeof w[0] === "number" && typeof w[1] === "number");
  for (let i = 1; i < words.length; i++) {
    if (words[i][0] - words[i - 1][1] <= gapThreshold) continue;
    const cutStart = words[i - 1][1] + leadBuffer, cutEnd = words[i][0] - trailBuffer;
    if (cutEnd - cutStart >= minCut) removals.push([cutStart, cutEnd]);
  }
  return mergeSpans(removals);
}
// Original time -> compressed time (removed duration before t subtracted).
function remapTime(t, removals) {
  let removed = 0;
  for (const [s, e] of removals) {
    if (t >= e) removed += e - s;
    else { if (t > s) removed += t - s; break; }
  }
  return Math.max(0, Number((t - removed).toFixed(3)));
}
const remapWordData = (wordData, removals) => (wordData || []).map(w => (Array.isArray(w) && w.length >= 3 ? [remapTime(w[0], removals), remapTime(w[1], removals), w[2]] : w));
const remapBleeps = (intervals, removals) => (intervals || []).map(iv => [remapTime(iv[0], removals), remapTime(iv[1], removals)]).filter(iv => iv[1] > iv[0]);
const totalRemoved = removals => (removals || []).reduce((a, r) => a + (r[1] - r[0]), 0);
// Keep only the parts of each removal that overlap measured silence (>= minCut), so loud non-verbal
// footage inside a word gap survives.
function gateBySilence(removals, silence, minCut) {
  minCut = minCut ?? 0.5;
  const sil = (silence || []).slice().sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [rs, re] of (removals || [])) {
    for (const [ss, se] of sil) {
      if (se <= rs) continue;
      if (ss >= re) break;
      const s = Math.max(rs, ss), e = Math.min(re, se);
      if (e - s >= minCut) out.push([s, e]);
    }
  }
  return mergeSpans(out);
}
// Long-form: cut a gap only if it holds no SUSTAINED energy (>= minReaction s) above its local median
// loudness + spikeMargin (a real reaction stays; flat ambient, silence or a one-frame transient goes).
// Empty envelope -> cuts nothing.
function gateByEnergy(candidates, envelope, opts = {}) {
  const margin = opts.spikeMargin ?? 6, localWin = opts.localWindow ?? 30, pct = opts.baselinePct ?? 0.5;
  const minReact = opts.minReaction ?? 0.4, minCut = opts.minCut ?? 0.5;
  const env = (envelope || []).filter(p => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number" && isFinite(p[1]));
  if (env.length < 2) return [];
  const dt = Math.max(0.02, (env[env.length - 1][0] - env[0][0]) / (env.length - 1));
  const out = [];
  for (const [cs, ce] of (candidates || [])) {
    if (ce - cs < minCut) continue;
    const local = env.filter(p => p[0] >= cs - localWin && p[0] <= ce + localWin).map(p => p[1]).sort((a, b) => a - b);
    if (local.length) {
      const thresh = local[Math.floor(pct * (local.length - 1))] + margin;
      const above = env.filter(p => p[0] >= cs && p[0] <= ce && p[1] > thresh).length;
      if (above * dt >= minReact) continue;   // sustained reaction -> keep the gap
    }
    out.push([cs, ce]);
  }
  return out;
}

// Word-timed ASS captions: the current word lights up against the rest of its line. Slurs masked (matching
// the clip's audio mutes); colours are inline overrides so the burn's force_style keeps position/outline.
const toAss = hex => { const h = String(hex || "FFFFFF").replace(/^#/, ""); return ("&H00" + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2) + "&").toUpperCase(); };
function assTime(t) {
  t = Math.max(0, t);
  const cs = Math.round((t - Math.floor(t)) * 100);
  let s = Math.floor(t);
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const p = n => String(n).padStart(2, "0");
  return `${h}:${p(m)}:${p(s)}.${p(cs)}`;
}
function groupLines(words, maxWords, maxDur, gapBreak) {
  const lines = [];
  let buf = [];
  for (const w of words) {
    if (buf.length && (buf.length >= maxWords || w.end - buf[0].start > maxDur || w.start - buf[buf.length - 1].end > gapBreak)) { lines.push(buf); buf = []; }
    buf.push(w);
  }
  if (buf.length) lines.push(buf);
  return lines;
}
function buildAss(wordData, opts = {}) {
  const trimStart = opts.trimStart || 0;
  const base = toAss(opts.base || "FF2E9F"), hl = toAss(opts.highlight || "FFE23D");
  const words = [];
  for (const entry of (wordData || [])) {
    if (!Array.isArray(entry) || entry.length < 3 || typeof entry[0] !== "number" || typeof entry[1] !== "number") continue;
    const end = entry[1] - trimStart;
    if (end <= 0) continue;
    const text = censorProfanity(applyCorrections(String(entry[2])), SLURS).trim();
    if (text) words.push({ start: Math.max(0, entry[0] - trimStart), end, text });
  }
  if (!words.length) return "";
  const header = [
    "[Script Info]", "ScriptType: v4.00+", "WrapStyle: 2", "ScaledBorderAndShadow: yes", "PlayResX: 1080", "PlayResY: 1920", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${opts.font || "Arial Black"},${opts.fontSize || 48},${base},&H000000FF&,&H00000000&,&H00000000&,1,0,0,0,100,100,0,0,1,${opts.outline ?? 4},${opts.shadow ?? 2},2,40,40,${opts.marginV ?? 440},1`,
    "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const events = [];
  for (const line of groupLines(words, opts.maxWords || 3, opts.maxDur || 1.5, opts.gapBreak || 0.6)) {
    line.forEach((w, i) => {
      const e = i + 1 < line.length ? line[i + 1].start : w.end;
      if (e <= w.start) return;
      const text = line.map((x, j) => `{\\c${j === i ? hl : base}}${x.text.replace(/\{/g, "(").replace(/\}/g, ")")}`).join(" ");
      events.push(`Dialogue: 0,${assTime(w.start)},${assTime(e)},Default,,0,0,0,,${text}`);
    });
  }
  return header.concat(events).join("\n") + "\n";
}

// ── 4. processing ────────────────────────────────────────────────────────────
const FFMPEG  = config.ffmpegPath || "ffmpeg";
const FFPROBE = config.ffprobePath || FFMPEG.replace(/ffmpeg(\.exe)?$/i, (m, ext) => "ffprobe" + (ext || ""));
const TMP = os.tmpdir();
const tmpFile = (name, ext = ".mp4") => path.join(TMP, `${name}_${process.pid}${ext}`);
const ENC = VIDEO_ENC;   // config.videoEncoder
// Burn style for both caption paths; force_style overrides the .ass Default style. config.captions.
const CAP = config.captions || {};
const SUBTITLE_STYLE = "PlayResX=1080,PlayResY=1920,MarginL=120,MarginR=120,Alignment=2," +
  `FontSize=${CAP.fontSize || 48},PrimaryColour=&HFFFFFF,OutlineColour=&H000000,Outline=${CAP.outline ?? 2},Bold=1,MarginV=${CAP.marginV ?? 400}`;

// One clip at a time, newest capture first (older clips wait as the reserve, never starved).
let processing = false;
const clipQueue = [];
const captureMs = meta => qc.parseClipTs(meta?.filename) ?? (() => { try { return fs.statSync(meta.filePath).mtimeMs; } catch { return 0; } })();
function receiveClip(meta, onReady) {
  clipQueue.push({ meta, onReady });
  console.log(`[processor] Queued: ${meta.filename} (${clipQueue.length} waiting)`);
  drainQueue();
}
async function drainQueue() {
  if (processing) return;
  while (clipQueue.length) {
    processing = true;
    let idx = 0;
    for (let i = 1; i < clipQueue.length; i++) if (captureMs(clipQueue[i].meta) > captureMs(clipQueue[idx].meta)) idx = i;
    const { meta, onReady } = clipQueue.splice(idx, 1)[0];
    console.log(`[processor] Handing off: ${meta.filename} (${clipQueue.length} remaining)`);
    try { await onReady(meta); }
    catch (err) {
      console.error(`[processor] Failed: ${meta.filename} — ${err.message}`);
      notify.failureThrottled("shortform-process", `Short-form processing failed: ${meta.filename}: ${err.message}`);
    }
  }
  processing = false;
}

const sanitizeFilename = title => title.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim().replace(/\.+$/, "").slice(0, 100);
// The clean title is the filename; " (2)", " (3)"... only when that name is already taken in any folder a
// finished clip can move into (lane root, upload-queue, <brand>/upload-queue, _review, _no-speech).
function buildOutputName(title, fallback, outputDir) {
  const base = (sanitizeFilename(title || "") || sanitizeFilename(fallback || "") || "clip").slice(0, 100).trim() || "clip";
  let subdirs = [];
  try { subdirs = fs.readdirSync(outputDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(outputDir, d.name)); } catch {}
  const dirs = [outputDir, ...["upload-queue", "_review", "_no-speech"].map(s => path.join(outputDir, s)), ...subdirs.map(d => path.join(d, "upload-queue"))];
  const taken = name => dirs.some(d => fs.existsSync(path.join(d, name + ".mp4")));
  if (!taken(base)) return base;
  let n = 2;
  while (taken(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}
const escapeSrtPath = p => p.replace(/\\/g, "/").replace(/:/g, "\\:");

function getMediaDuration(filePath) {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const dur = parseFloat(stdout.trim());
      if (isNaN(dur)) return reject(new Error("Could not parse duration"));
      resolve(dur);
    });
  });
}
// A random file from `dir` with one of `exts`, or null.
function pickRandomFile(dir, exts) {
  if (!dir || !fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter(f => exts.includes(path.extname(f).toLowerCase()));
  return files.length ? path.join(dir, files[Math.floor(Math.random() * files.length)]) : null;
}
function detectOrientation(inputPath) {
  return new Promise((resolve) => {
    execFile(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", inputPath], { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) { console.warn(`[processor] ffprobe failed — assuming vertical`); return resolve({ orientation: "vertical", width: 0, height: 0 }); }
      const [w, h] = stdout.trim().split(",").map(Number);
      if (!w || !h) return resolve({ orientation: "vertical", width: 0, height: 0 });
      const orientation = w > h ? "horizontal" : "vertical";
      console.log(`[processor] ${w}x${h} → ${orientation}`);
      resolve({ orientation, width: w, height: h });
    });
  });
}
// Hard cap per ffmpeg call so a hung encode can't wedge the queue; clips are short.
const FFMPEG_TIMEOUT_MS = 300000;
function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, args, { maxBuffer: 100 * 1024 * 1024, timeout: FFMPEG_TIMEOUT_MS, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      if (err) return reject(new Error(err.killed ? `ffmpeg timed out after ${FFMPEG_TIMEOUT_MS / 1000}s` : (stderr?.slice(-400) || err.message)));
      resolve();
    });
  });
}
// Silent spans [[start, end], ...] on the original timeline (audio only).
function detectSilence(filePath, noiseDb, minDur) {
  return new Promise((resolve) => {
    execFile(FFMPEG, ["-hide_banner", "-nostats", "-vn", "-i", filePath, "-af", `silencedetect=noise=${noiseDb ?? -32}dB:d=${minDur ?? 0.3}`, "-f", "null", "-"],
      { maxBuffer: 32 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
        const intervals = [];
        let curStart = null;
        for (const m of ((stderr || "") + (stdout || "")).matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
          if (m[1] === "start") curStart = parseFloat(m[2]);
          else if (curStart != null) { intervals.push([curStart, parseFloat(m[2])]); curStart = null; }
        }
        resolve(intervals);
      });
  });
}

// 16:9 -> 9:16: blurred background, the recording in the middle band, your facecam on top (config.facecam: where it
// sits in a 1920x1080 recording, as { x, y, w, h }; none = left out), optional second crop at the bottom (profile bottomVideo), subtitles burned last.
function buildHorizontalFilter(srtPath, bottomVideo = null) {
  const cam = config.facecam?.w > 0 && config.facecam?.h > 0 ? config.facecam : null;
  const outW = 1080, outH = 1920, topH = 462, botH = 462, fgH = 607;
  const fgY = topH + Math.floor((outH - topH - botH - fgH) / 2);
  const filters = [
    // Quarter-res blur, upscaled: the old full-res boxblur look at a fraction of the CPU.
    `[0:v]scale=${outW / 4}:${outH / 4},boxblur=5:5,scale=${outW}:${outH}[bg]`,
    `[0:v]scale=${outW}:${fgH}[fg]`,
    `[bg][fg]overlay=0:${fgY}[${cam ? "base" : "composited"}]`,
  ];
  if (cam) {
    const camScaledH = Math.round((cam.h / cam.w) * outW);
    const camOutY = Math.max(0, Math.floor((topH - camScaledH) / 2));
    filters.push(`[0:v]crop=${cam.w}:${cam.h}:${cam.x || 0}:${cam.y || 0}[cam_raw]`, `[cam_raw]scale=${outW}:${camScaledH}[cam]`, `[base][cam]overlay=0:${camOutY}[composited]`);
  }
  let composited = "composited";
  if (bottomVideo?.crop) {
    const c = bottomVideo.crop;
    const bandH = bottomVideo.bandHeight || Math.round((c.h / c.w) * outW);
    filters.push(`[0:v]crop=${c.w}:${c.h}:${c.x}:${c.y}[rvid_raw]`, `[rvid_raw]scale=${outW}:${bandH}[rvid]`, `[composited][rvid]overlay=0:${outH - bandH}[withrvid]`);
    composited = "withrvid";
  }
  if (srtPath && fs.existsSync(srtPath)) {
    filters.push(`[${composited}]setsar=1:1[preout]`, `[preout]subtitles='${escapeSrtPath(srtPath)}':force_style='${SUBTITLE_STYLE.replace(/,/g, "\\,")}'[vout]`);
  } else {
    filters.push(`[${composited}]setsar=1:1[vout]`);
  }
  return filters;
}

// Title card: font path escaped for drawtext, text sanitised, wrapped to 2 lines.
const tcFont = p => String(p).replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1\\:");
const tcText = s => String(s).toUpperCase().replace(/'/g, "\u2019").replace(/[:\\%"]/g, "").trim();
function tcWrap(title, perLine) {
  const words = tcText(title).split(/\s+/).filter(Boolean);
  if (words.length <= perLine) return words.join(" ");
  const mid = Math.ceil(words.length / 2);
  return words.slice(0, mid).join(" ") + "\n" + words.slice(mid).join(" ");
}

// Fallback only (when the combined encode failed): one extra pass over the finished clip, skipped cleanly
// on failure.
async function separatePass(tmpName, args, outputPath, label, okText) {
  const tmp = tmpFile(tmpName);
  try {
    await runFFmpeg([...args, tmp]);
    fs.copyFileSync(tmp, outputPath);
    fs.unlinkSync(tmp);
    console.log(`[processor] ${label} (separate pass): ${okText}`);
  } catch (err) {
    console.warn(`[processor] ${label} skipped: ${err.message}`);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

async function processClip(meta, srtPath, title, bleepIntervals = [], trimStart = 0, wordData = null) {
  // The profile is resolved per clip: the pipeline sets config.activeProfile to the clip's record-time lane.
  const profile = activeProfile();
  const outputDir = channelOutputDir(activeChannel());
  // A pCloud outputDir (P:) is only the final home: the encode runs in the C: work mirror.
  if (!pcloud.isFinal(outputDir) && !fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  let inputPath = meta.filePath;
  let inputSeek = 0;   // lead-in trim as an input seek on the main encode (no separate pass)
  let capWordData = wordData, capTrimStart = trimStart;

  if (profile?.gapCompress && Array.isArray(wordData) && wordData.length) {
    // Gap compression: front dead air + the middles of long silent gaps, in one pass.
    const cp = config.compress || {};
    let removals = computeRemovals(wordData, { trimStart, gapThreshold: cp.gapThreshold, leadBuffer: cp.leadBuffer, trailBuffer: cp.trailBuffer, buffer: cp.buffer, minCut: cp.minCut });
    // Only cut what is ACTUALLY quiet, so audible sound inside a speech gap survives. The front trim is exempt.
    if (cp.silenceGate !== false && removals.length) {
      const front = (removals[0]?.[0] === 0 && trimStart > 0) ? [removals.shift()] : [];
      if (removals.length) {
        removals = gateBySilence(removals, await detectSilence(meta.filePath, cp.silenceDb, cp.silenceMinDur), cp.silenceMinCut);
        console.log(`[processor] Silence-gated to ${removals.length} cut region(s) (kept audible sound)`);
      }
      removals = front.concat(removals).sort((a, b) => a[0] - b[0]);
    }
    if (removals.length) {
      const out = tmpFile("clipcompress");
      const keep = "not(" + sumTerms(removals.map(r => "between(t," + r[0] + "," + r[1] + ")")) + ")";
      await runFFmpeg(["-i", meta.filePath, "-vf", "select='" + keep + "',setpts=N/FRAME_RATE/TB", "-af", "aselect='" + keep + "',asetpts=N/SR/TB", ...ENC, "-c:a", "aac", "-b:a", "160k", "-y", out]);
      inputPath = out;
      bleepIntervals = remapBleeps(bleepIntervals, removals);
      capWordData = remapWordData(wordData, removals);
      capTrimStart = 0;
      console.log(`[processor] Compressed ${totalRemoved(removals).toFixed(2)}s (${removals.length} cut region(s))`);
    }
  } else if (trimStart > 0) {
    // Trim as an input seek (-ss before -i, frame-accurate when re-encoding): one encode, not two.
    inputSeek = trimStart;
    bleepIntervals = shiftBleeps(bleepIntervals, trimStart);
    console.log(`[processor] Trimmed ${trimStart.toFixed(2)}s of lead-in`);
  }

  const { orientation } = await detectOrientation(inputPath);
  const safeName = buildOutputName(title, meta.filename, outputDir);
  const outputPath = pcloud.workPath(path.join(outputDir, safeName + ".mp4"));
  console.log(`[processor] Output: ${safeName}.mp4`);

  // Captions: word-timed .ass when word data exists, else the .srt shifted by the trim.
  if (srtPath && fs.existsSync(srtPath)) {
    const ass = config.captions?.enabled && Array.isArray(wordData) && wordData.length ? buildAss(capWordData, { trimStart: capTrimStart, ...config.captions }) : "";
    if (ass) {
      srtPath = tmpFile("clipcap", ".ass");
      fs.writeFileSync(srtPath, ass, "utf8");
    } else {
      const subTmp = tmpFile("clipsub", ".srt");
      if (capTrimStart > 0) fs.writeFileSync(subTmp, shiftSrt(fs.readFileSync(srtPath, "utf8"), capTrimStart), "utf8");
      else fs.copyFileSync(srtPath, subTmp);
      srtPath = subTmp;
    }
  }
  const hasSubs = !!(srtPath && fs.existsSync(srtPath));

  // Music bed (profile musicBed) at a random point of a random song, and the clip duration bleeps need.
  const musicInputArgs = [];
  const hasBleep = Array.isArray(bleepIntervals) && bleepIntervals.length > 0;
  let hasMusicInput = false, clipDur = null;
  const songPath = (profile ? profile.musicBed === true : true) ? pickRandomFile(config.music?.dir, [".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a"]) : null;
  if (songPath) {
    try {
      clipDur = (await getMediaDuration(inputPath)) - inputSeek;
      const randomStart = Math.random() * Math.max(0, (await getMediaDuration(songPath)) - clipDur);
      musicInputArgs.push("-ss", randomStart.toFixed(2), "-t", clipDur.toFixed(2), "-i", songPath);
      hasMusicInput = true;
      console.log(`[processor] Music: ${path.basename(songPath)} @ ${randomStart.toFixed(1)}s (vol: ${config.music.volume})`);
    } catch (err) {
      console.warn(`[processor] Music skipped: ${err.message}`);
    }
  }
  if (hasBleep && clipDur == null) {
    try { clipDur = (await getMediaDuration(inputPath)) - inputSeek; }
    catch (err) { console.warn(`[processor] Bleep skipped (no duration): ${err.message}`); }
  }
  const bleepOn = hasBleep && clipDur != null;

  // Audio: mute swear spans (dip to 0) -> music mix (normalize=0 keeps full levels) -> limiter at ~-1 dBFS.
  const audioFilters = [];
  let voiceLabel = "0:a";
  if (bleepOn) {
    audioFilters.push(`[0:a]volume=enable='${sumTerms(bleepIntervals.map(([s, e]) => `between(t,${s},${e})`))}':volume=0[vmuted]`);
    voiceLabel = "vmuted";
    console.log(`[processor] Muting ${bleepIntervals.length} swear span(s)`);
  }
  if (hasMusicInput) {
    audioFilters.push(`[1:a]volume=${config.music?.volume ?? 0.15}[music]`, `[${voiceLabel}][music]amix=inputs=2:duration=first:normalize=0[mixed]`, `[mixed]alimiter=limit=0.891:level=0[aout]`);
  } else if (bleepOn) {
    audioFilters.push(`[${voiceLabel}]alimiter=limit=0.891:level=0[aout]`);
  }
  const hasAudioOut = hasMusicInput || bleepOn;

  // CTA (like & subscribe GIF, low centre for a few seconds) and title card (big title text for the first
  // seconds), folded into the main encode. If that combined encode fails, the main pass runs alone and each
  // extra runs as its own fallback pass.
  const cta = config.cta || {};
  const ctaGif = cta.enabled && (profile ? profile.cta !== false : true) ? pickRandomFile(cta.dir, [".gif"]) : null;
  const cw = cta.width || 420, cs = cta.start ?? 2.5, cd = cta.duration ?? 4, cm = cta.bottomMargin ?? 70;
  const ctaEnable = `between(t,${cs},${(cs + cd).toFixed(2)})`;
  let tcDraw = null;
  if (config.titleCard?.enabled && title && (profile ? profile.titleCard !== false : true)) {
    const tc = config.titleCard;
    const font = tcFont(tc.font || "C:/Windows/Fonts/impact.ttf"), size = tc.fontSize || 64, yPos = tc.y || "h*0.13";
    tcDraw = tcWrap(title, tc.wrapWords || 4).split("\n").map((ln, i) => `drawtext=fontfile='${font}':text='${ln}':fontcolor=white:fontsize=${size}:borderw=5:bordercolor=black:shadowx=3:shadowy=3:shadowcolor=black@0.6:x=(w-text_w)/2:y=${yPos}+${i * (size + 14)}:enable='between(t,0,${tc.seconds ?? 2.5})'`).join(",");
  }

  const buildArgs = (withExtras) => {
    const useGif = !!(withExtras && ctaGif), useTc = !!(withExtras && tcDraw);
    const a = [...(inputSeek > 0 ? ["-ss", inputSeek.toFixed(3)] : []), "-i", inputPath, ...musicInputArgs];
    const VCOPY = inputSeek > 0 ? ENC : ["-c:v", "copy"];   // stream copy can't start mid-GOP: a seeked input is re-encoded
    if (useGif) a.push("-ignore_loop", "0", "-i", ctaGif);
    // CTA + title card chained after `inLabel`.
    const extras = (inLabel) => {
      const f = [];
      let cur = inLabel;
      if (useGif) {
        f.push(`[${hasMusicInput ? 2 : 1}:v]scale=${cw}:-2[cta]`, `[${cur}][cta]overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-${cm}:enable='${ctaEnable}':shortest=1[vcta]`);
        cur = "vcta";
      }
      if (useTc) { f.push(`[${cur}]${tcDraw}[vtc]`); cur = "vtc"; }
      return { f, out: cur };
    };
    const audioMap = hasAudioOut ? "[aout]" : "0:a?";
    if (orientation === "horizontal") {
      const x = extras("vout");
      a.push("-filter_complex", [...buildHorizontalFilter(srtPath, profile?.bottomVideo || null), ...x.f, ...audioFilters].join(";"));
      a.push("-map", `[${x.out}]`, "-map", hasAudioOut ? "[aout]" : "0:a", ...ENC);
    } else if (hasSubs) {
      const sub = `subtitles='${escapeSrtPath(srtPath)}':force_style='${SUBTITLE_STYLE}'`;
      if (hasAudioOut || useGif || useTc) {
        const x = extras("vout");
        a.push("-filter_complex", [`[0:v]${sub}[vout]`, ...x.f, ...audioFilters].join(";"), "-map", `[${x.out}]`, "-map", audioMap);
      } else {
        a.push("-vf", sub);
      }
      a.push(...ENC);
    } else if (useGif || useTc) {
      const x = extras("0:v");
      a.push("-filter_complex", [...x.f, ...audioFilters].join(";"), "-map", `[${x.out}]`, "-map", audioMap, ...ENC);
    } else if (hasAudioOut) {
      a.push("-filter_complex", audioFilters.join(";"), "-map", "0:v", "-map", "[aout]", ...VCOPY);
    } else {
      a.push(...VCOPY);
    }
    a.push("-c:a", "aac", "-b:a", "128k", "-y", outputPath);
    return a;
  };

  console.log(orientation === "horizontal" ? "[processor] Transcoding 16:9 → 9:16..." : hasSubs ? "[processor] Burning subtitles (vertical)..." : "[processor] Vertical, no subtitles");
  let merged = !!(ctaGif || tcDraw);
  const start = Date.now();
  try {
    await runFFmpeg(buildArgs(merged));
  } catch (err) {
    if (!merged) throw err;
    console.warn(`[processor] One-pass encode with CTA/title card failed (${String(err.message).slice(-200)}) - retrying as separate passes.`);
    merged = false;
    await runFFmpeg(buildArgs(false));
  }
  console.log(`[processor] Done in ${((Date.now() - start) / 1000).toFixed(1)}s -> ${outputPath}`);
  if (merged) {
    if (ctaGif) console.log(`[processor] CTA overlay: ${path.basename(ctaGif)}`);
    if (tcDraw) console.log(`[processor] Title card: "${title}"`);
  } else {
    if (ctaGif) await separatePass("clipcta", ["-i", outputPath, "-ignore_loop", "0", "-i", ctaGif, "-filter_complex",
      `[1:v]scale=${cw}:-2[cta];[0:v][cta]overlay=x=(main_w-overlay_w)/2:y=main_h-overlay_h-${cm}:enable='${ctaEnable}'[v]`,
      "-map", "[v]", "-map", "0:a?", "-c:a", "copy", ...ENC, "-shortest", "-y"], outputPath, "CTA overlay", path.basename(ctaGif));
    if (tcDraw) await separatePass("cliptitle", ["-i", outputPath, "-vf", tcDraw, "-c:a", "copy", ...ENC, "-y"], outputPath, "Title card", `"${title}"`);
  }
  return outputPath;
}

// ── 5. watcher ───────────────────────────────────────────────────────────────
// Replay clips in the capture roots and their lane subfolders (depth 1). Clips within the dedup window
// (by mtime) are one burst: the LAST one taken wins, earlier ones go to the Recycle Bin. A clip landing in
// a root is first sorted into its record-time lane subfolder ("unsorted" if that fails).
const STABILITY_POLL_MS = 500, STABILITY_PASSES = 4;
const DEDUP_WINDOW_MS = (Number(config.dedup?.windowSeconds) > 0 ? Number(config.dedup.windowSeconds) : 10) * 1000;
const normPath = p => path.resolve(p).toLowerCase();

function waitForStableFile(filePath) {
  return new Promise((resolve, reject) => {
    let lastSize = -1, stable = 0;
    const check = () => fs.stat(filePath, (err, stats) => {
      if (err) return reject(err);
      if (stats.size === lastSize) stable++;
      else { stable = 0; lastSize = stats.size; }
      if (stable >= STABILITY_PASSES) resolve();
      else setTimeout(check, STABILITY_POLL_MS);
    });
    setTimeout(check, STABILITY_POLL_MS);
  });
}
// Recycle without blocking the watcher (qc.recycleToBin waits for PowerShell).
function recycleAsync(filePath) {
  const esc = filePath.replace(/'/g, "''");
  execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command",
    `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${esc}', 'OnlyErrorDialogs', 'SendToRecycleBin')`],
    (err) => { if (err) console.error(`[watcher] Could not recycle ${path.basename(filePath)}: ${err.message}`); });
}
// Move a clip + its .srt/.txt into targetDir; throws only if the .mp4 can't move. Returns the new .mp4 path.
function moveGroup(fromDir, base, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const ext of [".mp4", ".srt", ".txt"]) {
    const from = path.join(fromDir, base + ext);
    if (!fs.existsSync(from)) continue;
    try { fs.renameSync(from, path.join(targetDir, base + ext)); } catch (e) { if (ext === ".mp4") throw e; }
  }
  return path.join(targetDir, base + ".mp4");
}
// Sort a clip sitting in a capture ROOT into its lane folder; clips already in a subfolder stay put.
function sortIntoLane(meta, roots, selfMoved) {
  const dir = path.dirname(meta.filePath);
  if (!roots.has(normPath(dir))) return meta;
  const base = path.basename(meta.filePath, ".mp4");
  const moveTo = (sub) => {
    const target = path.join(dir, sub);
    selfMoved.add(normPath(path.join(target, base + ".mp4")));
    meta.filePath = moveGroup(dir, base, target);
    meta.sourceDir = target.replace(/\\/g, "/");
  };
  const lane = profileForClip(meta.filename, currentProfileWord() || config.activeProfile);
  try {
    if (!lane) throw new Error("no lane resolved");
    moveTo(lane);
    console.log(`[watcher] Sorted "${meta.filename}" -> ${lane}/`);
  } catch (e) {
    console.error(`[watcher] Could not sort "${meta.filename}" (${e.message}) — routing to unsorted/`);
    try { moveTo("unsorted"); console.log(`[watcher] Routed "${meta.filename}" -> unsorted/ for manual diagnosis`); }
    catch (e2) { console.error(`[watcher] Could not move "${meta.filename}" to unsorted (${e2.message}) — leaving in place`); }
  }
  return meta;
}

function startWatcher(onNewClip) {
  const valid = (Array.isArray(config.watchPaths) ? config.watchPaths : [config.watchPaths]).filter(p => {
    if (fs.existsSync(p)) return true;
    console.warn(`[watcher] Path not found, skipping: ${p}`);
    return false;
  });
  if (!valid.length) { console.error(`[watcher] No valid watch paths configured. Exiting.`); process.exit(1); }
  for (const p of valid) console.log(`[watcher] Watching: ${p} (+ its channel subfolders: ${CHANNELS.join(", ")})`);
  const roots = new Set(valid.map(normPath));
  const selfMoved = new Set();   // our own root -> lane moves: ignore their "add"
  const seen = new Set();        // every clip already handed on (never queued twice)

  // Burst dedup: a clip waits DEDUP_WINDOW_MS as "pending"; a newer same-burst clip replaces it (older one
  // recycled); otherwise it's accepted.
  let pending = null, pendingTimer = null;
  const flushPending = () => {
    if (!pending) return;
    const winner = pending;
    pending = null;
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    sortIntoLane(winner.meta, roots, selfMoved);
    winner.meta.label = folderLabel(winner.meta.filePath, CHANNELS);   // a channel-named folder is a label
    onNewClip(winner.meta);
  };
  const armFlush = () => { if (pendingTimer) clearTimeout(pendingTimer); pendingTimer = setTimeout(flushPending, DEDUP_WINDOW_MS); };
  const considerClip = (clip) => {
    if (pending && Math.abs(clip.mtimeMs - pending.mtimeMs) <= DEDUP_WINDOW_MS) {
      const [winner, loser] = clip.mtimeMs >= pending.mtimeMs ? [clip, pending] : [pending, clip];
      recycleAsync(loser.filePath);
      console.log(`[watcher] Duplicate within ${DEDUP_WINDOW_MS / 1000}s — binned "${loser.meta.filename}", keeping "${winner.meta.filename}"`);
      pending = winner;
    } else {
      flushPending();
      pending = clip;
    }
    armFlush();
  };

  // ignoreInitial:false picks up clips that piled up while the app was off (roots + lane folders).
  const watcher = require("chokidar").watch(valid, { persistent: true, ignoreInitial: false, depth: 1 });
  watcher.on("add", async (filePath) => {
    if (path.extname(filePath).toLowerCase() !== ".mp4") return;
    const key = normPath(filePath);
    if (selfMoved.has(key)) { selfMoved.delete(key); return; }
    if (seen.has(key)) return;
    // Only Replay clips: date-only VODs belong to long-form.
    if (!path.basename(filePath).toLowerCase().startsWith("replay")) {
      if (roots.has(normPath(path.dirname(filePath)))) console.log(`[watcher] Skip (not a Replay clip): ${path.basename(filePath)}`);
      return;
    }
    // Already processed (.srt beside it): skip BEFORE the burst dedup so old clips are never recycled.
    if (fs.existsSync(filePath.replace(/\.mp4$/i, ".srt"))) return;
    seen.add(key);
    console.log(`[watcher] Detected: ${path.relative(path.dirname(path.dirname(filePath)), filePath)}`);
    try {
      await waitForStableFile(filePath);
      const sourceDir = path.dirname(filePath).replace(/\\/g, "/");
      considerClip({ filePath, mtimeMs: fs.statSync(filePath).mtimeMs, meta: { filePath, filename: path.basename(filePath, ".mp4"), sourceDir } });
    } catch (err) {
      console.error(`[watcher] Error: ${err.message}`);
    }
  });
  watcher.on("error", err => console.error(`[watcher] ${err.message}`));
}

// ── 6. clip pipeline ─────────────────────────────────────────────────────────
// A real .srt has at least one cue; empty / no-speech ones don't.
const srtHasCues = p => { try { return fs.readFileSync(p, "utf8").includes("-->"); } catch { return false; } };
// Recycle a file plus every sibling sharing its basename (.mp4/.json/.srt/.txt/...).
function recycleWithSiblings(filePath) {
  const dir = path.dirname(filePath), base = path.basename(filePath).replace(/\.[^.]+$/, "");
  let ents = [];
  try { ents = fs.readdirSync(dir); } catch { return; }
  for (const f of ents) if (f.replace(/\.[^.]+$/, "") === base) qc.recycleToBin(path.join(dir, f));
}
// Park a finished clip (sidecar beside it) in <channel>/<sub>/ instead of the queue. Raw kept.
async function parkClip(processedPath, sub, sidecar) {
  const channel = activeChannel();
  const dir = path.join(config.channels?.[channel]?.outputDir || path.dirname(processedPath), sub);
  fs.writeFileSync(processedPath.replace(/\.mp4$/i, ".json"), JSON.stringify({ title: sidecar.title, channel, ...sidecar.rest }, null, 2), "utf8");
  return pcloud.place(processedPath, path.join(dir, path.basename(processedPath)));
}

async function onClipReady(meta, opts) {
  console.log(`\n--- New clip: ${meta.filename} ---`);
  const manual = !!opts;
  // Already processed: a .srt beside the source means transcription already ran.
  if (fs.existsSync(meta.filePath.replace(".mp4", ".srt"))) { console.log(`[index] Skip (already processed, .srt present): ${meta.filename}`); return; }

  // Ingestion dedup: the same replay is never cut twice, however many folder copies exist.
  if (qc.isSourceProcessed(meta.filename)) {
    console.log(`[index] Skip (source already processed): ${meta.filename}`);
    if (!manual) qc.recycleToBin(meta.filePath);   // the daemon recycles the copy; manual runs leave it
    return;
  }

  // Proximity dedup: a double-triggered replay under a different timestamp. Within the window the LAST clip
  // wins: a later kept one -> recycle this copy; only earlier ones -> their outputs + sources go to the Recycle
  // Bin and this one replaces them, unless one already posted (can't be undone). Manual runs never delete.
  const near = qc.nearDuplicates(meta.filename);
  if (near.length) {
    const newer = near.find(n => n.ts > qc.parseClipTs(meta.filename));
    const outs = newer ? [] : near.map(n => ({ n, outputs: outputsFromSource(n.filename) }));
    const posted = outs.find(o => o.outputs.some(x => x.posted));
    if (newer || posted || manual) {
      const why = newer ? `newer clip ${newer.filename} already kept`
        : posted ? `earlier clip ${posted.n.filename} already posted`
        : `near-duplicate of ${near[0].filename}; manual run leaves existing outputs alone`;
      console.log(`[index] Skip (${why}): ${meta.filename}`);
      if (!manual) qc.recycleToBin(meta.filePath);
      return;
    }
    for (const { n, outputs } of outs) {
      for (const o of outputs) {
        recycleWithSiblings(o.mp4);
        if (o.sidecar?.source?.filePath) recycleWithSiblings(o.sidecar.source.filePath);
      }
      qc.forgetSource(n.filename);
      console.log(`[index] Replacing earlier near-duplicate ${n.filename} (${n.deltaSec}s earlier, ${outputs.length} output(s) -> Recycle Bin) with ${meta.filename}`);
    }
  }

  // Record-time profile, so layout, captions, bleeps, music and routing match the clip. Processing is
  // strictly sequential, so setting it globally can't race. Priority: manual channel > drop-folder label >
  // profile log at record time > current-profile.txt > config.activeProfile.
  const clipProfileName = opts?.override || meta.label || profileForClip(meta.filename, currentProfileWord() || config.activeProfile);
  if (config.profiles?.[clipProfileName]) config.activeProfile = clipProfileName;
  console.log(`[index] ${opts?.override ? "Manual channel" : meta.label ? "Folder label" : "Record-time profile"}: ${config.activeProfile}`);

  const result = await transcribe(meta.filePath);
  // Nothing said (whisper ran, no real words): nothing to caption or title. Its .srt stays, so no re-run.
  if (result && !(Array.isArray(result.wordData) && result.wordData.length)) { console.log(`[index] Skip (nothing said — no speech in clip): ${meta.filename}`); return; }

  // Subtitles burn when the .srt has cues and the transcript isn't a prompt-parroting hallucination.
  let srtPath = null, transcript = "";
  if (result) {
    if (result.srtPath && srtHasCues(result.srtPath) && !result.hallucinated) srtPath = result.srtPath;
    if (!result.hallucinated && result.txtPath && fs.existsSync(result.txtPath)) {
      transcript = fs.readFileSync(result.txtPath, "utf8").trim();
      console.log(`[index] Transcript for titlegen (full): ${transcript.split(/\s+/).filter(Boolean).length} words${result.repetitive ? " (repetitive: titled anyway, held in QC-hold)" : ""}`);
    } else if (result.hallucinated) {
      console.log(`[index] Prompt-parroting hallucination — suppressing subtitles + title`);
    } else if (result.lowContent) {
      console.log(`[index] Low-content transcript — ${srtPath ? "burning subtitles + bleep" : "no cues"}, empty transcript for title`);
    }
  }

  // Per-profile switches default ON; only an explicit false turns one off.
  const profile = activeProfile() || {};
  if (profile.subtitles === false) srtPath = null;
  // Caption A/B: skip the burn on a share of clips to compare captioned vs clean.
  const ab = config.captions?.abTest;
  if (ab?.enabled && srtPath && Math.random() * 100 >= (ab.burnPercent ?? 50)) srtPath = null;
  const captioned = !!srtPath && !!config.captions?.enabled;
  const bleepIntervals = profile.bleep === false ? [] : (result?.bleepIntervals || []);
  // Front trim: anchors on the first speech with a 5-10 s lead; shorts.startAt "lastSpeech" anchors on the last
  // talking block with a ~1 s lead. Scorer clips keep the whole block (planTrim).
  let clipDur = null;
  try { clipDur = await getMediaDuration(meta.filePath); } catch {}
  const trim = planTrim(profile, result, clipDur, isScorerClip(meta.filePath));
  const trimStart = trim.trimStart;
  if (trimStart > 0 || trim.why !== "no trim") console.log(`[index] Front trim ${trimStart.toFixed(2)}s (${trim.why})`);

  const title = require("./titles").softenWords(await generateTitle(meta, transcript));   // "kill" -> "kl" (titles, so file names too)
  if (ab?.enabled) {
    try {
      const abPath = path.join(STATE_DIR, "captions-ab.json");
      writeJson(abPath, [...readJson(abPath, []), { at: new Date().toISOString(), channel: activeChannel(), title, captioned, filename: meta.filename }]);
    } catch {}
    console.log(`[index] Caption A/B: ${captioned ? "CAPTIONED" : "clean"} - "${title}"`);
  }
  // Description lead written WHILE the video encodes (model on the NPU, encode on the GPU). null when there's
  // no transcript, on review runs, or with the model down -> a canned caption.
  const descPromise = transcript && !opts?.review ? describeClip(transcript).catch(() => null) : Promise.resolve(null);
  const processedPath = await processClip(meta, srtPath, title, bleepIntervals, trimStart, result?.wordData || null);
  const source = { filePath: meta.filePath, filename: meta.filename };

  // Hard length check: a short of MIN_SHORT_SEC or less (or one that can't be measured) is held, never
  // queued, whatever the run mode. Raw kept.
  let outSec = null;
  try { outSec = await getMediaDuration(processedPath); } catch {}
  const reason = qc.shortLengthProblem(outSec);
  if (reason) {
    if (opts?.review) {
      const placed = await parkClip(processedPath, "_review", { title, rest: { source, reason, reviewed: false, at: new Date().toISOString() } });
      console.log(`--- Review (not queued, ${reason}): "${title}" -> ${placed.path} ---\n`);
      return;
    }
    await enqueue(processedPath, title, meta, await descPromise, { hold: { code: "too-short", reason }, durationSec: outSec });
    qc.recordSourceProcessed(meta.filename, { filename: meta.filename });
    console.log(`--- Held in QC-hold (${reason}): "${title}" ---\n`);
    return;
  }

  // Review (default for manual runs): processed into <channel>/_review/, not queued; rerun with --post to queue.
  if (opts?.review) {
    const placed = await parkClip(processedPath, "_review", { title, rest: { source, reviewed: false, at: new Date().toISOString() } });
    console.log(`--- Review (not queued): "${title}" -> ${placed.path} ---\n`);
    return;
  }

  // Repetitive transcript (real speech, little variety): titled + routed, but held in QC-hold.
  const whisperFailed = !result;
  if (!whisperFailed && result.repetitive && !opts?.override) {
    await enqueue(processedPath, title, meta, await descPromise, { hold: { code: "repetitive", reason: "repetitive transcript" }, durationSec: outSec });
    qc.recordSourceProcessed(meta.filename, { filename: meta.filename });
    console.log(`--- Held in QC-hold (repetitive transcript): "${title}" ---\n`);
    return;
  }
  // No real speech (whisper failed, no words, or a hallucination): parked in <channel>/_no-speech/, never
  // auto-posted. Manual --post with a channel bypasses it.
  if ((whisperFailed || result.noWords || result.hallucinated) && !opts?.override) {
    const reason = whisperFailed ? "whisper returned no result (likely failed to run)" : result.hallucinated ? "hallucinated transcript" : "no speech detected";
    if (whisperFailed) {
      console.warn("[index] WHISPER FAILURE: no transcript for " + meta.filename + " - transcription failed, not an empty clip. Check whisper is running.");
      notify.failureThrottled("shortform-whisper", "Whisper failure (short-form): no transcript for " + meta.filename + " - check whisper (config.whisper.pythonBin) is working.");
    }
    await parkClip(processedPath, "_no-speech", { title, rest: { source, reason, heldAt: new Date().toISOString() } });
    qc.recordSourceProcessed(meta.filename, { filename: meta.filename });
    console.log(`--- Held (${reason}): "${title}" ---\n`);
    return;
  }

  await enqueue(processedPath, title, meta, await descPromise, { durationSec: outSec });   // places onto P: (raw kept until posted everywhere)
  qc.recordSourceProcessed(meta.filename, { filename: meta.filename });   // a later copy of this replay is skipped
  console.log(`--- Queued: "${title}" ---\n`);
}

// Manual run: push clips (files and/or folders) through as an EXPLICIT channel — for backlog clips the
// watcher never tagged. Review only unless --post. Newest capture first (mtime fallback).
async function manualRun(args) {
  const { channel, doPost, files } = await collectRunTargets(args, { usage: "usage: node clipper.js run [<clip.mp4> ... | <folder>] <channel> [--post]", what: "clip" });
  const ts = f => qc.parseClipTs(path.basename(f)) ?? (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0);
  const clips = files.sort((a, b) => ts(b) - ts(a));
  console.log(`Manual clipper run: ${clips.length} clip(s) as "${channel}"${doPost ? " [WILL QUEUE for posting]" : " [review only: processed, not queued]"}.`);
  let ok = 0, fail = 0;
  for (const c of clips) {
    const meta = { filename: path.basename(c, ".mp4"), filePath: c };
    try { await onClipReady(meta, { override: channel, review: !doPost }); ok++; }
    catch (e) { fail++; console.error(`Error on "${meta.filename}": ${e.message}`); }
  }
  console.log(`Manual clipper run complete: ${ok} done, ${fail} failed.`);
  process.exit(0);
}

// ── 7. start ─────────────────────────────────────────────────────────────────
// Recordings that aren't in a channel folder go to the channel named in current-profile.txt (set-channel.bat
// writes it; long-form reads it too). Missing/invalid -> a menu.
function syncProfile(name) {
  config.activeProfile = name;
  try { if (currentProfileWord() !== name) fs.writeFileSync(path.join(__dirname, "current-profile.txt"), name + "\n", "utf8"); } catch {}
}
function watch() {
  console.log("clipper starting...");
  startWatcher(m => receiveClip(m, onClipReady));
  pcloud.startSweeper();   // finished outputs parked on C: while P: was missing -> P:
}
function start() {
  const boot = (name) => { syncProfile(name); console.log("\n>> Starting clipper - channel: " + name + "\n"); watch(); };
  const fromFile = currentProfileWord();
  if (CHANNELS.includes(fromFile)) return boot(fromFile);
  if (CHANNELS.length === 1) return boot(CHANNELS[0]);
  if (fromFile) console.log(`\ncurrent-profile.txt = "${fromFile}" isn't a channel in config.json - pick one:`);
  const rl = require("readline").createInterface({ input: process.stdin, output: process.stdout });
  console.log("\nWhich channel are you recording for?");
  CHANNELS.forEach((c, i) => console.log(`  ${i + 1}) ${c}`));
  rl.question(`\nChannel [1-${CHANNELS.length}, or Enter for ${CHANNELS[0]}]: `, (ans) => {
    rl.close();
    boot(CHANNELS[parseInt(String(ans).trim(), 10) - 1] || CHANNELS[0]);
  });
}

module.exports = {
  decideRoute, loadRotation, saveRotation, brandsForChannel, channelForProfile,
  enqueue, removePriorFromSource, outputsFromSource,
  computeTrimStart, shiftSrt, shiftBleeps, pickLeadIn, planTrim, isScorerClip, MIN_SHORT_SEC,
  computeRemovals, gateBySilence, gateByEnergy, remapTime, remapWordData, remapBleeps, totalRemoved,
  buildAss,
  receiveClip, processClip, onClipReady,
  startWatcher,
};

if (require.main === module) {
  if (process.argv[2] === "run") manualRun(process.argv.slice(3));
  else start();
}
