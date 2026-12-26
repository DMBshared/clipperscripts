const { execFile, spawn } = require("child_process");
const http = require("http");
const path = require("path");
const fs   = require("fs");
const os   = require("os");

const config = require("./config");
const { applyCorrections, censorProfanity, CENSOR_WORDS, SLURS } = require("./titles");

// initial_prompt: a short NATURAL sentence — not a list of keywords. The
// keyword list was an attractor (whisper recited it); an empty prompt went too far the other
// way and cost accuracy on ordinary words ("closer" -> "clothes on"). A plain descriptive
// line primes whisper for casual conversational English WITHOUT being a list to recite, and
// being third-person description it's nothing you'd say verbatim, so the parroting guard
// below won't false-flag real speech. Spellings are fixed by config.corrections.
const INITIAL_PROMPT = config.whisper?.prompt || "A casual recording of people talking, joking and explaining what they are doing.";

// Ordered prompt vocabulary + every 4-word run in sequence. Used to spot Whisper
// reciting the prompt verbatim (a hallucination tell) vs. real speech that merely
// uses some of its words in its own order.
const PROMPT_RUN_LEN = 4;
const PROMPT_SEQ = INITIAL_PROMPT.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
const PROMPT_RUNS = new Set();
for (let i = 0; i + PROMPT_RUN_LEN <= PROMPT_SEQ.length; i++) {
  PROMPT_RUNS.add(PROMPT_SEQ.slice(i, i + PROMPT_RUN_LEN).join(" "));
}

// ── Audio bleep: scan word-level timings for censor words ──────────
// Reuses CENSOR_WORDS (slurs + profanity) from titles.js, the same
// list used to mask the subtitle text, so audio and subtitles stay in sync.
const BLEEP_PAD = 0.12; // seconds of padding each side of a flagged word
const CENSOR_SET = new Set(CENSOR_WORDS.map(w => w.toLowerCase()));
// Audio mutes + .srt masking cover SLURS only, for clips AND long-form (by
// choice: swears may stay in videos; titles still mask every swear via titlegen).
const SLUR_SET = new Set(SLURS.map(w => w.toLowerCase()));
const censorListFor = () => SLURS;
const censorSetFor  = () => SLUR_SET;

function normalizeWord(w) {
  return (w || "").toLowerCase().replace(/[^a-z']/g, "");
}

// True when a transcribed word is (or contains, as a hyphen-joined part) a CENSOR_WORDS entry.
// Catches "bitch-ass", "fuckin'"/"fuckin" (dropped g of a listed "-ing" word) and surrounding
// punctuation/quotes, which the old exact match let through unmuted. The word LIST is unchanged.
function isCensored(raw, set = CENSOR_SET) {
  const w = String(raw || "").toLowerCase().replace(/[^a-z'\-]/g, "");
  const parts = [w.replace(/-/g, ""), ...w.split("-")];
  for (let p of parts) {
    p = p.replace(/^'+|'+$/g, "").replace(/'s$/, "");
    if (!p) continue;
    if (set.has(p)) return true;
    if (p.endsWith("in") && set.has(p + "g")) return true;
  }
  return false;
}

// wordData: [[start, end, text], ...] from the whisper word_timestamps pass.
// Returns merged [[start, end], ...] intervals (padded) for flagged words.
function buildBleepIntervals(wordData, pad, set = CENSOR_SET) {
  if (!Array.isArray(wordData)) return [];
  const hits = [];
  for (const entry of wordData) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const [start, end, raw] = entry;
    if (typeof start !== "number" || typeof end !== "number") continue;
    if (isCensored(raw, set)) {
      hits.push([Math.max(0, start - pad), end + pad]);
    }
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a[0] - b[0]);
  const merged = [hits[0].slice()];
  for (let i = 1; i < hits.length; i++) {
    const last = merged[merged.length - 1];
    if (hits[i][0] <= last[1]) {
      last[1] = Math.max(last[1], hits[i][1]);
    } else {
      merged.push(hits[i].slice());
    }
  }
  return merged.map(([s, e]) => [Number(s.toFixed(3)), Number(e.toFixed(3))]);
}

// Pull the spoken words out of an .srt (drop index lines + timestamps), normalized
// to lowercase alphanumerics. Returns null if there's no srt, [] if it has no text.
function readSrtWords(srtPath) {
  if (!fs.existsSync(srtPath)) return null;
  const raw = fs.readFileSync(srtPath, "utf8");
  const textLines = raw.split("\n").filter(line =>
    line.trim() && !/^\d+$/.test(line.trim()) && !line.includes("-->")
  );
  const transcript = textLines.join(" ").trim();
  if (!transcript) return [];
  return transcript.toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z0-9']/g, "")).filter(Boolean);
}

// PROMPT PARROTING (true hallucination): when a clip has little real speech,
// Whisper can recite the initial_prompt vocabulary in its original order
// ("Haze Vindicta McGinnis Yamato"). Real speech never reproduces a 4-word run of
// the prompt in sequence, so a verbatim run is a reliable hallucination tell.
// Suppresses BOTH subtitles and title — the cues are garbage.
function isPromptParroting(words) {
  if (!words || words.length < PROMPT_RUN_LEN) return false;
  for (let i = 0; i + PROMPT_RUN_LEN <= words.length; i++) {
    const gram = words.slice(i, i + PROMPT_RUN_LEN).join(" ");
    if (PROMPT_RUNS.has(gram)) {
      console.log(`[whisper] Prompt parroting detected ("${gram}…") — suppressing subtitles + title`);
      return true;
    }
  }
  return false;
}

// LOW-CONTENT for TITLE: empty, or dominated by repetition (a repeated callout
// like "B B B RUSHING B"). Real but repetitive — subtitles still burn, only the
// title is skipped.
const TITLE_MAX_DOMINANT_RATIO = 0.5;  // one token making up >=50% of words
const TITLE_MIN_UNIQUE_RATIO   = 0.45; // <45% unique words = too repetitive
const TITLE_MAX_WORDS_FOR_RATIO = 300; // variety check applies only below this (clips, not VODs)

// Start of the final contiguous speech run (words separated by <= LAST_BLOCK_GAP).
// Some recordings are mostly silent, then explained at the end, so the last block is the
// explanation - lets the trim cut past the song/spam straight to their voice.
const LAST_BLOCK_GAP = 2.0;
function lastSpeechBlockStart(wordData, gap) {
  if (!Array.isArray(wordData) || wordData.length === 0) return null;
  let blockStart = wordData[0][0];
  for (let i = 1; i < wordData.length; i++) {
    if (wordData[i][0] - wordData[i - 1][1] > gap) blockStart = wordData[i][0];
  }
  return blockStart;
}
function isLowContentTranscript(words) {
  if (!words || words.length === 0) return true;

  const freq = {};
  let maxFreq = 0;
  for (const w of words) {
    freq[w] = (freq[w] || 0) + 1;
    if (freq[w] > maxFreq) maxFreq = freq[w];
  }

  if (maxFreq / words.length >= TITLE_MAX_DOMINANT_RATIO) {
    console.log(`[whisper] Low-content transcript (one token ${maxFreq}/${words.length}) — skipping for title`);
    return true;
  }
  // The variety check only makes sense for short clips. A long transcript naturally
  // repeats common words (the/and/i/you/gonna) and ALWAYS dips below the ratio, so a full
  // VOD would wrongly read as "low content" and fall back to the date-stub title. Cap it to
  // short transcripts; long ones are judged by the dominant-token check above only.
  if (words.length >= 4 && words.length <= TITLE_MAX_WORDS_FOR_RATIO) {
    const uniqueRatio = Object.keys(freq).length / words.length;
    if (uniqueRatio < TITLE_MIN_UNIQUE_RATIO) {
      console.log(`[whisper] Low-content transcript (variety ${uniqueRatio.toFixed(2)}) — skipping for title`);
      return true;
    }
  }
  return false;
}

async function transcribe(clipPath, opts = {}) {
  if (!config.whisper?.enabled) {
    console.log("[whisper] Disabled — skipping.");
    return null;
  }
  try {
    const { srtPath, bleepIntervals, firstSpeech, lastSpeechStart, wordData } = await runWhisper(clipPath, opts);
    const txtPath = clipPath.replace(".mp4", ".txt");
    const words = readSrtWords(srtPath);
    // bleepIntervals always returned — bleeping is independent of transcript quality.
    const hallucinated = isPromptParroting(words);                      // suppress subtitles + title
    const lowContent   = hallucinated || isLowContentTranscript(words); // long-form: skip the title
    const noWords      = !words || words.length === 0;                  // truly nothing said
    // Repetitive = real speech that fails the variety check. Shorts still title from it and are
    // held in QC-hold (clipper.js); only noWords / hallucinated count as "no speech".
    const repetitive   = lowContent && !hallucinated && !noWords;
    return {
      srtPath,
      txtPath: (hallucinated || noWords) ? null : txtPath,
      hallucinated,
      lowContent,
      noWords,
      repetitive,
      bleepIntervals,
      firstSpeech: hallucinated ? null : firstSpeech,
      lastSpeechStart: hallucinated ? null : lastSpeechStart,
      wordData: hallucinated ? null : wordData,
    };
  } catch (err) {
    console.warn(`[whisper] Failed: ${err.message} — continuing without subtitles`);
    return null;
  }
}

// Word-data -> bleeps / first + last speech. Shared by a fresh run and a reused transcript.
function wordsResult(srtPath, wordsPath, keepWords, opts = {}) {
  let bleepIntervals = [];
  let firstSpeech = null;
  let lastSpeechStart = null;
  let capWords = null;
  try {
    if (fs.existsSync(wordsPath)) {
      const wordData = JSON.parse(fs.readFileSync(wordsPath, "utf8"));
      bleepIntervals = buildBleepIntervals(wordData, BLEEP_PAD, censorSetFor(opts));
      if (Array.isArray(wordData) && wordData.length && typeof wordData[0][0] === 'number') firstSpeech = wordData[0][0];
      if (Array.isArray(wordData) && wordData.length) lastSpeechStart = lastSpeechBlockStart(wordData, LAST_BLOCK_GAP);
      capWords = wordData;
      if (!keepWords) fs.unlinkSync(wordsPath);
      if (bleepIntervals.length) {
        console.log(`[whisper] ${bleepIntervals.length} bleep interval(s) flagged`);
      }
    }
  } catch (e) {
    console.warn(`[whisper] Bleep scan failed: ${e.message}`);
    bleepIntervals = [];
  }
  return { srtPath, bleepIntervals, firstSpeech, lastSpeechStart, wordData: capWords };
}

// ── shared Whisper service ──────────────────────────────────────────────────
// One long-lived whisper_service.py holds the model for BOTH pipelines (clipper + longform) and
// transcribes one file at a time. The first caller starts it; it exits by itself after
// config.whisper.idleMinutes (default 10) with nothing to do, freeing the memory. If it can't be
// started or reached, we fall back to the old one-process-per-clip run, so nothing is lost.
// config.whisper.service = false forces the old path. Port: config.whisper.servicePort (8788).
const SVC_PORT     = config.whisper.servicePort || 8788;
const SVC_IDLE_SEC = Math.max(60, (config.whisper.idleMinutes ?? 10) * 60);
const SVC_SCRIPT   = path.join(__dirname, "whisper_service.py");
const SVC_LOG      = path.join(__dirname, "logs", "whisper-service.log");

function svcCall(method, route, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: "127.0.0.1", port: SVC_PORT, path: route, method,
      headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {},
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (buf += c));
      res.on("end", () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error("bad service reply: " + buf.slice(0, 200))); } });
    });
    req.on("error", reject);
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error("service timeout")));
    if (data) req.write(data);
    req.end();
  });
}

async function ensureService() {
  try { await svcCall("GET", "/health", null, 2000); return true; } catch (e) {}
  if (!fs.existsSync(SVC_SCRIPT)) return false;
  console.log("[whisper] Starting shared whisper service...");
  try {
    const fd = fs.openSync(SVC_LOG, "a");
    const child = spawn(config.whisper.pythonBin, [SVC_SCRIPT, String(SVC_PORT), String(SVC_IDLE_SEC)],
      { detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
    child.on("error", () => {});
    child.unref();
    fs.closeSync(fd);
  } catch (e) {
    console.warn(`[whisper] Could not start the service: ${e.message}`);
    return false;
  }
  for (let i = 0; i < 60; i++) {           // python start-up; the model itself loads on first use
    await new Promise((r) => setTimeout(r, 1000));
    try { await svcCall("GET", "/health", null, 2000); return true; } catch (e) {}
  }
  console.warn("[whisper] Service didn't come up within 60s (see logs\\whisper-service.log).");
  return false;
}

// Transcribe through the service. Returns true on success, false if the caller should use the
// one-shot fallback. Retries once if the service had just idled out between check and request.
async function viaService(job) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!(await ensureService())) return false;
    try {
      const r = await svcCall("POST", "/transcribe", job, 0);   // no timeout: a VOD can take 15+ min
      if (r && r.ok) return true;
      console.warn(`[whisper] Service error: ${(r && r.error) || "unknown"} - falling back to one-shot.`);
      return false;
    } catch (e) {
      console.warn(`[whisper] Service unreachable (${e.message})${attempt === 1 ? " - retrying" : " - falling back to one-shot"}.`);
    }
  }
  return false;
}

// Old path: one python process per file (loads the model every time). Fallback only.
function runOneShot(clipPath, srtPath, txtPath, wordsPath, model, device, maxWords, maxDur, vadThreshold, language) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(os.tmpdir(), `clipper_whisper_${process.pid}.py`);

    // Word-level timestamps -> short cues that appear when spoken,
    // disappear during gaps. Avoids long lines camping on screen.
    // vad_filter=True drops non-speech audio before transcription so the model
    // can't fall back on the initial_prompt vocabulary during silence. Word
    // timestamps are mapped back to the real audio timeline, so cue sync is unaffected.
    const script = [
      "import sys",
      "import json",
      "from faster_whisper import WhisperModel",
      "args = sys.argv",
      "model_size, device_type, clip, srt, txt_path, prompt = args[1], args[2], args[3], args[4], args[5], args[6]",
      "max_words = int(args[7])",
      "max_dur   = float(args[8])",
      "words_path = args[9]",
      "vad_thr = float(args[10])",
      "language = args[11] if len(args) > 11 and args[11] else None",
      "compute = 'int8' if device_type in ('cpu','auto') else 'float16'",
      "m = WhisperModel(model_size, device=device_type, compute_type=compute)",
      "segs, _ = m.transcribe(clip, language=language, beam_size=5, initial_prompt=prompt, word_timestamps=True, vad_filter=True, vad_parameters=dict(threshold=vad_thr), condition_on_previous_text=False, hallucination_silence_threshold=2.0)",
      "def fmt(t):",
      "    h=int(t//3600);mn=int((t%3600)//60);s=int(t%60);ms=int((t-int(t))*1000)",
      "    return f'{h:02}:{mn:02}:{s:02},{ms:03}'",
      "words = []",
      "seg_texts = []",
      "for seg in segs:",
      "    seg_texts.append(seg.text.strip())",
      "    if seg.words:",
      "        for w in seg.words:",
      "            txt = w.word.strip()",
      "            if txt:",
      "                words.append((w.start, w.end, txt))",
      "with open(words_path,'w',encoding='utf-8') as f:",
      "    json.dump([[round(s,3), round(e,3), t] for (s,e,t) in words], f)",
      "cues = []",
      "buf = []",
      "for start, end, txt in words:",
      "    if buf:",
      "        gap = start - buf[-1][1]",
      "        span = end - buf[0][0]",
      "        if len(buf) >= max_words or span > max_dur or gap > 0.6:",
      "            cues.append(buf)",
      "            buf = []",
      "    buf.append((start, end, txt))",
      "if buf: cues.append(buf)",
      "with open(srt,'w',encoding='utf-8') as f:",
      "    for i, cue in enumerate(cues, 1):",
      "        s = cue[0][0]",
      "        e = cue[-1][1]",
      "        text = ' '.join(w[2] for w in cue)",
      "        f.write(f'{i}\\n{fmt(s)} --> {fmt(e)}\\n{text}\\n\\n')",
      "print(f'wrote {len(cues)} cues')",
      "with open(txt_path,'w',encoding='utf-8') as f:",
      "    f.write(' '.join(seg_texts))",
      "print(f'wrote transcript to txt')",
    ].join("\n");

    fs.writeFileSync(scriptPath, script, "utf8");
    execFile(config.whisper.pythonBin,
      [scriptPath, model, device, clipPath, srtPath, txtPath, INITIAL_PROMPT, String(maxWords), String(maxDur), wordsPath, String(vadThreshold), language || ""],
      { maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        try { fs.unlinkSync(scriptPath); } catch (e) {}
        if (err) return reject(new Error(stderr || err.message));
        resolve();
      }
    );
  });
}

// opts.reuse (long-form): keep <vod>.words.json next to the VOD, and if it + the .srt already
// exist, skip whisper entirely. A held/retried VOD no longer re-transcribes (16-45 min each).
async function runWhisper(clipPath, opts = {}) {
  const reuse = !!opts.reuse;
  const srtPath   = clipPath.replace(".mp4", ".srt");
  const txtPath   = clipPath.replace(".mp4", ".txt");
  const wordsPath = clipPath.replace(".mp4", ".words.json");
  if (reuse && fs.existsSync(srtPath) && fs.existsSync(wordsPath)) {
    // Only reuse a COMPLETE transcript: a run killed mid-write leaves a truncated words.json.
    let ok = false;
    try { const w = JSON.parse(fs.readFileSync(wordsPath, "utf8")); ok = Array.isArray(w); } catch (e) {}
    if (ok) {
      console.log("[whisper] Reusing saved transcript (" + path.basename(wordsPath) + ") - skipping transcription.");
      return wordsResult(srtPath, wordsPath, true, opts);
    }
    console.warn("[whisper] Saved transcript " + path.basename(wordsPath) + " is incomplete (interrupted run?) - transcribing again.");
    for (const f of [srtPath, wordsPath, txtPath]) { try { fs.unlinkSync(f); } catch (e) {} }
  }
  // Shorts use config.whisper.model (large-v3-turbo); long-form passes { longform: true } and uses
  // config.whisper.longformModel (large-v2) if set. The shared service reloads when the model changes.
  const model        = (opts.longform && config.whisper.longformModel) || config.whisper.model || "large-v2";
  const device       = config.whisper.device || "auto";
  const vadThreshold = config.whisper.vadThreshold ?? 0.3;
  const maxWords     = config.whisper.maxWordsPerCue || 3;
  const maxDur       = config.whisper.maxCueDuration || 1.5;
  // Spoken language: config.whisper.language ("en"); empty/missing = let Whisper auto-detect.
  const language     = config.whisper.language || "";

  console.log(`[whisper] Transcribing (${!opts.longform && config.whisper.clipBackend === "npu" ? "NPU large-v3-turbo, CPU " + model + " fallback" : "model: " + model})...`);
  const start = Date.now();
  const job = { clip: clipPath, srt: srtPath, txt: txtPath, words: wordsPath, model, device,
    prompt: INITIAL_PROMPT, maxWords, maxDur, vadThreshold, language };
  // Clips: NPU (whisper.cpp large-v3-turbo + DTW) when config.whisper.clipBackend = "npu".
  // The service falls back to the CPU model above if the NPU fails. Long-form stays on CPU.
  if (!opts.longform && config.whisper.clipBackend === "npu" && config.whisper.npu) {
    job.backend = "npu";
    job.npu = config.whisper.npu;
    job.ffmpeg = config.ffmpegPath || "ffmpeg";
  }
  const served = config.whisper.service !== false && await viaService(job);
  if (!served) await runOneShot(clipPath, srtPath, txtPath, wordsPath, model, device, maxWords, maxDur, vadThreshold, language);
  if (!fs.existsSync(srtPath)) throw new Error(".srt not found after transcription");

  // Apply dictionary corrections + profanity/slur censor to the .srt
  try {
    const raw     = fs.readFileSync(srtPath, "utf8");
    let   updated = applyCorrections(raw);
    updated       = censorProfanity(updated, censorListFor(opts));
    if (updated !== raw) {
      fs.writeFileSync(srtPath, updated, "utf8");
      console.log("[whisper] Corrections + censor applied");
    }
  } catch (e) {
    console.warn(`[whisper] Correction/censor pass failed: ${e.message}`);
  }

  const result = wordsResult(srtPath, wordsPath, reuse, opts);
  console.log(`[whisper] Done in ${((Date.now() - start) / 1000).toFixed(1)}s${served ? "" : " (one-shot)"}`);
  return result;
}

module.exports = { transcribe };
