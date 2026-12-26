// titles.js — everything that writes or checks words for a post:
//   1. word fixes + censoring   — your spelling fixes (config.corrections), profanity/slur masks (captions, audio mutes)
//   2. descriptions             — caption + hub tag + random hashtags from the channel (+ link-back)
//   3. title ledger             — every title ever used (state\titles-ledger.json), so none repeats
//   4. model-written text       — ≤5-word summaries, description leads, thumbnail hooks, long-form
//                                 one-liners and whole-video titles
//   5. short titles             — generateTitle(): candidates per angle -> guards -> picker -> fallbacks
// The model connection itself (backends, timeouts, cleanup) lives in common.js.
//
// CLI:  node titles.js ledger seed [extra folders...] | ledger stats | ledger has "<title>"
const fs   = require("fs");
const path = require("path");
const config = require("./config");
const { BACKENDS, chat, sanitize, firstFromBackends, readJson } = require("./common");

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── 1. word fixes + censoring ────────────────────────────────────────────────
// config.corrections: { "heard wrong": "Right Spelling" }, for names and terms your recordings use.
const CORRECTIONS = config.corrections || {};

function applyCorrections(transcript) {
  if (!transcript) return transcript;
  let result = transcript;
  for (const [wrong, right] of Object.entries(CORRECTIONS)) {
    result = result.replace(new RegExp("\\b" + escapeRegex(wrong) + "\\b", "gi"), right);
  }
  return result;
}

// Mask each listed word as f**k (2-letter words fully). "-ing" entries also mask the dropped-g form
// ("fuckin", "fuckin'") so captions match the audio mute.
function censorProfanity(text, profanityList) {
  if (!text || !profanityList?.length) return text;
  let result = text;
  for (const word of profanityList) {
    if (!word || word.length < 2) continue;
    const alt = /ing$/i.test(word) ? "|" + escapeRegex(word.slice(0, -1)) + "'?" : "";
    result = result.replace(new RegExp("\\b(?:" + escapeRegex(word) + alt + ")(?![a-z])", "gi"),
      m => (m.length <= 2 ? "*".repeat(m.length) : m[0] + "*".repeat(m.length - 2) + m[m.length - 1]));
  }
  return result;
}

// Both lists are masked the same way; kept apart for clarity. Audio mutes (whisper.js) and text
// masks both use CENSOR_WORDS. Add entries lowercase.
const SLURS = [
  "retard", "retarded", "retards",
  "nigger", "niggers", "nigga", "niggas",
  "chink", "chinks",
  "faggot", "faggots",
];
const PROFANITY = [
  "shit", "fuck", "fucking", "fucked", "bitch", "cunt", "asshole",
  "dick", "pussy", "cock", "bastard", "motherfucker",
];
const CENSOR_WORDS = [...SLURS, ...PROFANITY];

// Words to SOFTEN in anything public (titles, file names, descriptions,
// captions, thumbnail text). "kill" -> "kl" (drop the i and one l), case kept: Kill -> Kl,
// killed -> kled, Kills -> Kls. Word-start only, so "skill" is untouched. Add pairs here.
const SOFTEN_WORDS = [
  [/\b(k)i(l)l/gi, "$1$2"],
];
function softenWords(text) {
  if (text == null) return text;
  let s = String(text);
  for (const [re, to] of SOFTEN_WORDS) s = s.replace(re, to);
  return s;
}

// ── 2. descriptions ──────────────────────────────────────────────────────────
// A description = lead line (model-written, else a random caption from config.descriptions[channel])
// + per-video extra lines (long-form) + the main hashtag and 2-3 random ones from the channel's list
// + the link-back line (only on a channel's second, third ... account).
const TAGS_MIN = 2, TAGS_MAX = 3;

const randomItem = arr => arr[Math.floor(Math.random() * arr.length)];
// n distinct random items from arr.
function pickRandom(arr, n) {
  const copy = arr.slice(), out = [];
  for (let i = 0; i < n && copy.length; i++) out.push(copy.splice(Math.floor(Math.random() * copy.length), 1)[0]);
  return out;
}

// channel: its id in config.channels; brandSlug: the account name. "" when the channel is unknown.
function buildDescription(channel, brandSlug, lead, opts = {}) {
  const cfg = config.descriptions?.[channel];
  if (!cfg) return "";
  const captions = Array.isArray(cfg.captions) ? cfg.captions.filter(Boolean) : [];
  const leadLine = String(lead || "").trim() || (captions.length ? randomItem(captions) : "");
  const pool = cfg.hashtags || [];
  const nTags = pool.length ? TAGS_MIN + Math.floor(Math.random() * (TAGS_MAX - TAGS_MIN + 1)) : 0;
  const tagLine = [cfg.hub || "", ...pickRandom(pool, Math.min(nTags, pool.length))].filter(Boolean).join(" ");
  const extra = Array.isArray(opts.extra) ? opts.extra.map(x => String(x || "").trim()).filter(Boolean) : [];
  // Link-back only on SECONDARY accounts (not the channel's first one).
  const isSecondary = cfg.mainBrand && brandSlug && brandSlug !== cfg.mainBrand;
  return [leadLine, extra.join(" "), tagLine, isSecondary ? cfg.linkBack : ""].filter(Boolean).join("\n\n");
}

// ── 3. title ledger ──────────────────────────────────────────────────────────
// Every title used (shorts AND long-form), never cleared. "Used" = same words ignoring case and
// punctuation, OR a near-copy: same content words in the same order once filler is dropped (only
// checked with 2+ content words). A title used by the SAME source (a reprocess) is not a repeat.
// claim() is the only run-time way in: check + add under a lock file, so two processes can never
// take the same title at once.
const LEDGER = process.env.TITLE_LEDGER_PATH || path.join(__dirname, "state", "titles-ledger.json");   // env override for tests
const LOCK = LEDGER + ".lock";
const OLD_DIRS = [path.join(require("os").homedir(), "Videos/FullVideos")];
const FILLER = new Set(["a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "for", "with", "from", "into", "by",
  "is", "was", "are", "be", "been", "it", "its", "this", "that", "so", "just", "s", "re", "ll", "ve", "d", "m", "t"]);

const norm = t => String(t || "").toLowerCase().replace(/['\u2019]/g, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
// Content words in order, filler dropped, simple plural/possessive "s" folded. null under 2 words.
function nearKey(t) {
  const w = String(t || "").toLowerCase().replace(/['\u2019]s\b/g, "").replace(/['\u2019]/g, "").replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/).filter(x => x && !FILLER.has(x)).map(x => (x.length > 3 && x.endsWith("s") && !x.endsWith("ss")) ? x.slice(0, -1) : x);
  return w.length >= 2 ? w.join(" ") : null;
}

function loadLedger() {
  const j = readJson(LEDGER, null);
  return j && typeof j === "object" && j.titles && typeof j.titles === "object" ? j : { titles: {} };
}
function saveLedger(j) {
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  const tmp = LEDGER + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(j, null, 1), "utf8");
  fs.renameSync(tmp, LEDGER);   // atomic: a crash mid-write never leaves half a ledger
}

// Every entry that uses this title: the exact one and any near-copies.
function findUses(j, title) {
  const k = norm(title);
  if (!k) return [];
  const out = j.titles[k] ? [j.titles[k]] : [];
  const nk = nearKey(title);
  if (nk) for (const e of Object.values(j.titles)) if (e !== j.titles[k] && nearKey(e.title) === nk) out.push(e);
  return out;
}
const srcsOf = e => new Set([...(e.sources || []), e.source].filter(Boolean).map(s => String(s).toLowerCase()));
// Ours only if EVERY recorded user is this same source (an unknown user counts as someone else).
const sameSource = (e, source) => { const s = srcsOf(e); return !!source && s.size > 0 && [...s].every(x => x === String(source).toLowerCase()); };
const usedByOther = (j, title, source) => findUses(j, title).some(e => !sameSource(e, source));

// true when the title (or a near-copy) is already used by a DIFFERENT source.
const hasTitle = (title, source) => usedByOther(loadLedger(), title, source);

// Lock: create-exclusive lock file; one older than 15 s is stale (crashed process) and is taken over.
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLock(fn) {
  const deadline = Date.now() + 10000;
  for (;;) {
    try { fs.closeSync(fs.openSync(LOCK, "wx")); break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 15000) { fs.unlinkSync(LOCK); continue; } } catch {}
      if (Date.now() > deadline) throw new Error("title ledger is locked (another process?)");
      sleepMs(50);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(LOCK); } catch {} }
}

// Check + add in one locked step. true = the title is ours (new, or already ours); false = taken.
function claimTitle(title, info = {}) {
  const k = norm(title);
  if (!k) return false;
  return withLock(() => {
    const j = loadLedger();
    if (usedByOther(j, title, info.source)) return false;
    if (j.titles[k] || findUses(j, title).length) return true;   // already ours (exact or near-copy)
    j.titles[k] = { title: String(title), source: info.source || null, kind: info.kind || null, at: new Date().toISOString() };
    saveLedger(j);
    return true;
  });
}

// For callers that must not fail: a title nobody else has used, claimed. Adds the source's recording
// date "(Nov 21)", then a counter, until it is unique.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function uniqueTitle(title, source, kind) {
  const base = String(title || "").trim();
  if (base && claimTitle(base, { source, kind })) return base;
  const m = String(source || "").match(/(\d{4})-(\d{2})-(\d{2})/);
  const date = m ? `${MONTHS[parseInt(m[2], 10) - 1]} ${parseInt(m[3], 10)}` : new Date().toISOString().slice(0, 10);
  for (let n = 1; n < 1000; n++) {
    const tag = n === 1 ? ` (${date})` : ` (${date}, ${n})`;
    const t = (base || "Untitled").slice(0, 100 - tag.length).trim() + tag;
    if (claimTitle(t, { source, kind })) { console.log(`[titleledger] "${base}" already used - using "${t}"`); return t; }
  }
  return base;   // unreachable in practice
}

// Add every title found in sidecars under the output folders (+ old folders + extras).
function seedLedger(extraDirs = []) {
  const roots = new Set();
  for (const n of Object.values(config.channels || {})) if (n?.outputDir) roots.add(n.outputDir);
  if (config.longform?.outputDir) roots.add(config.longform.outputDir);
  if (config.pcloud?.pendingDir) roots.add(config.pcloud.pendingDir);
  for (const d of [...OLD_DIRS, ...extraDirs]) roots.add(d);
  let found = 0, added = 0, extra = 0, total = 0;
  withLock(() => {
    const j = loadLedger();
    const walk = (dir) => {
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); continue; }
        if (!e.name.toLowerCase().endsWith(".json")) continue;
        const sc = readJson(p, null);
        const t = typeof sc?.title === "string" ? sc.title.trim() : "";
        if (!t || /^replay \d{4}-/i.test(t)) continue;   // raw replay names are not titles
        found++;
        const k = norm(t), src = sc.source?.filename || null;
        if (k && !j.titles[k]) {
          let at; try { at = fs.statSync(p).mtime.toISOString(); } catch {}
          j.titles[k] = { title: t, source: src, at: at || new Date().toISOString(), seeded: true };
          added++;
        } else if (k && src && !srcsOf(j.titles[k]).has(src.toLowerCase())) {
          j.titles[k].sources = [...new Set([...(j.titles[k].sources || []), src])];   // same title on another clip
          extra++;
        }
      }
    };
    for (const r of roots) walk(r);
    saveLedger(j);
    total = Object.keys(j.titles).length;
  });
  return { roots: [...roots], found, added, extra, total };
}

const titleLedger = { has: hasTitle, claim: claimTitle, add: claimTitle, uniqueTitle, seed: seedLedger, norm, nearKey, load: loadLedger, LEDGER };

// ── 4. model-written text ────────────────────────────────────────────────────
// chat() already returns cleaned text; clean() re-cleans in multiline mode, as before.
const clean = s => sanitize(s, { multiline: true });
const quoted = text => `"${String(text || "").trim() || "nothing was said"}"`;

// ≤5-word summary title. The 5-word cap is the PROMPT's job (no code truncation here). null when every
// backend fails: short-form drops the candidate, long-form holds the clip.
const SUMMARY_SYSTEM =
  "You write a very short title that summarizes what a video is about. " +
  "Reply with ONLY the title. Maximum 5 words. Ellipses and punctuation are allowed. " +
  "Summarize the topic in your own words — do not copy a sentence from the transcript verbatim. " +
  "No hashtags. No surrounding quotes. No explanation.";
function summarizeTitle(text, opts = {}) {
  const user = `Video transcript:\n${quoted(text)}\n\nTitle (max 5 words) summarizing what the video is about:`;
  return firstFromBackends("summarize", async (backend) => {
    const out = clean(await chat(backend, SUMMARY_SYSTEM, user, { temperature: opts.temperature ?? 0.4, maxTokens: 24 }));
    if (out && out.length >= 2) { console.log(`[summarize] ${backend.name}: "${out}"`); return out; }
    console.log(`[summarize] ${backend.name} returned empty — trying next.`);
    return null;
  });
}

// Keep at most `max` whitespace-separated words (the ceiling the model won't always respect).
function capWords(text, max = 5) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  return words.length <= max ? String(text || "").trim() : words.slice(0, max).join(" ");
}

// Description lead: ONE punchy sentence + ONE hook question. null -> the caller uses a canned caption.
const DESCRIBE_SYSTEM =
  "You write a short video description. Output exactly TWO sentences: first ONE punchy sentence " +
  "about what happens in the clip, then ONE short hook question to the viewer. Nothing else - no " +
  "hashtags, no emojis, no quotes, no preamble, no lists.";
function describeClip(text, opts = {}) {
  const user = `Transcript:\n${quoted(text)}\n\nDescription (one punchy sentence, then a hook question):`;
  return firstFromBackends("describe", async (backend) => {
    const out = clean(await chat(backend, DESCRIBE_SYSTEM, user, { temperature: opts.temperature ?? 0.6, maxTokens: 80, multiline: true }));
    if (!out || out.length < 5) return null;
    console.log(`[describe] ${backend.name}: "${out.slice(0, 80)}${out.length > 80 ? "..." : ""}"`);
    return out;
  });
}

// Thumbnail hook: 3-5 curiosity words that never reuse the title's content words. null -> the caller
// uses a real transcript line.
const THUMB_SYSTEM =
  "You write a SHORT thumbnail hook for a YouTube video - 3 to 5 words, punchy and curiosity-" +
  "driven, the kind of line that makes someone click. Reply with ONLY the hook. No hashtags, no " +
  "emojis, no quotes, no ending punctuation, no explanation.";
const plainWords = t => String(t || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
function thumbnailHook(text, title, opts = {}) {
  const banned = plainWords(title).filter(w => w.length >= 4);
  const bannedSet = new Set(banned);
  const ban = banned.length ? `\n\nDo NOT use any of these words (they are already in the title): ${banned.join(", ")}.` : "";
  const user = `Video transcript:\n${quoted(text)}${ban}\n\nThumbnail hook (3-5 words, must NOT repeat any title word):`;
  return firstFromBackends("thumb", async (backend) => {
    const out = clean(await chat(backend, THUMB_SYSTEM, user, { temperature: opts.temperature ?? 0.7, maxTokens: 20 }));
    if (!out) return null;
    const hookWords = plainWords(out);
    if (hookWords.some(w => w.length >= 4 && bannedSet.has(w))) { console.warn(`[thumb] ${backend.name} echoed the title ("${out}") - trying next.`); return null; }
    if (hookWords.length < 2 || hookWords.length > 6) { console.warn(`[thumb] ${backend.name} bad length ${hookWords.length} ("${out}") - trying next.`); return null; }
    console.log(`[thumb] ${backend.name}: "${out}"`);
    return out;
  });
}

// Long-form description line: ONE plain sentence, max 20 words (hard-capped), temperature 0 first.
// null when no backend gives a clean line (the description posts without it).
const ONE_LINE_SYSTEM =
  "Write ONE plain sentence, maximum 15 words, saying what happens in this video. " +
  "Start directly with the action or feeling - no subject at the start. " +
  "If people need mentioning, use we, us or our. NEVER use the words player, players, streamer, user or they. " +
  "Examples of the style: \"Pure frustration from broken parts, bad instructions and starting over.\" " +
  "\"Struggling with planning, teamwork and timing until we finally pull it off.\" " +
  "No question, no hashtags, no emojis, no quotes, no preamble.";
// Rejected lines (retried): banned words, or chat-style replies about the input instead of the video.
const ONE_LINE_BANNED = /\b(players?|streamers?|users?)\b/i;
const ONE_LINE_META = /\b(transcripts?|moment log|it seems|it appears|seems like|you(?:'|\u2019)?re sharing|you(?:'|\u2019)?ve shared|you shared|you provided|provided text|as an ai|i(?:'|\u2019)?m sorry|i can(?:'|\u2019)?t|i cannot|let me know|here(?:'|\u2019)?s a|this (?:video|clip|text|log) (?:is|seems|appears|shows))\b/i;
// Example exchanges shown as past turns so the model copies the pattern.
const ONE_LINE_EXAMPLES = [
  { role: "user", content: "Moment log of the whole video:\n\"[0:00] We unpack everything and the first part is already broken.\n[3:00] We argue about whether it's worth sending back.\n[6:00] The replacement doesn't fit either.\n[9:00] We give up on the instructions and start over.\"\n\nSentence:" },
  { role: "assistant", content: "Pure frustration from broken parts, bad instructions and starting over." },
  { role: "user", content: "Moment log of the whole video:\n\"[0:00] We keep doing things in a different order and nobody follows the plan.\n[3:00] We argue over who should go first.\n[6:00] We finally split the work and it starts coming together.\n[9:00] We finish with a minute to spare and celebrate.\"\n\nSentence:" },
  { role: "assistant", content: "Struggling with planning, teamwork and timing until we finally pull it off." },
];
// First sentence only; over 20 words -> cut at the last comma (6+ words kept), else "" (rejected).
function trimOneLine(out) {
  let s = out.split(/(?<=[.!?])\s+/)[0];
  const ws = s.split(/\s+/).filter(Boolean);
  if (ws.length > 20) {
    const head = ws.slice(0, 20).join(" "), cut = head.lastIndexOf(",");
    s = (cut > 0 && head.slice(0, cut).split(/\s+/).length >= 6) ? head.slice(0, cut) : "";
  }
  return s.replace(/[\s,;:-]+$/, "");
}
async function describeOneLine(text, opts = {}) {
  const user = `${opts.label || "Transcript"}:\n"${String(text || "").trim()}"\n\nSentence:`;
  for (const backend of BACKENDS) {
    for (const temperature of [0, 0.4, 0.7]) {   // 0 first (stable); higher only to retry a rejected line
      let out;
      try { out = clean(await chat(backend, ONE_LINE_SYSTEM, user, { temperature, maxTokens: 48, multiline: true, history: ONE_LINE_EXAMPLES })); }
      catch (err) { console.warn(`[describe] Backend ${backend.name} failed: ${err.message} - trying next.`); break; }   // down -> next backend
      const line = trimOneLine(out);
      if (!line && out.split(/(?<=[.!?])\s+/)[0].split(/\s+/).filter(Boolean).length > 20) { console.warn(`[describe] ${backend.name} ran past 20 words - retrying (no mid-sentence cuts).`); continue; }
      if (ONE_LINE_META.test(line)) { console.warn(`[describe] ${backend.name} replied about the input instead of describing it ("${line}") - retrying.`); continue; }
      if (ONE_LINE_BANNED.test(line)) { console.warn(`[describe] ${backend.name} used a banned word ("${line}") - retrying.`); continue; }
      if (line && line.split(/\s+/).length >= 4) {
        const done = /[.!?]$/.test(line) ? line : line + ".";
        console.log(`[describe] ${backend.name}: "${done}"`);
        return done;
      }
    }
  }
  return null;
}

// Whole-video long-form title, three local steps on one backend:
//  1) map: 3-minute transcript chunks -> one line each (the "moment log")
//  2) write: 3 hook-statement titles from the log, styled on the reference titles (over 60 chars dropped)
//  3) pick: a separate call chooses the best (unclear/failed pick -> option 1)
// Returns { title, log } (the log is reused for the description), or null (caller holds the VOD).
const WV_CHUNK_SEC = 180;
const WV_MAX_CHARS = 60;
const WV_EXAMPLES = [
  "The Reality of Chasing an Esports Dream for 14,000 Hours",
  "Taking Care Of A Cow Gone WRONG",
  "Hiding From A Monster Who Mimics Humans",
  "The Scariest Horror Game...",
  "How Out of Touch Am I With Grocery Prices?",
];
const wvMmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const wvLogSystem = kind =>
  `You summarize a piece of the transcript of ${kind}. ` +
  "In ONE short line, say what actually happens or what is being reacted to. Be specific, use details from the text. " +
  "Refer to the people as we. Never use the words streamer, player or players. No preamble.";
const wvTitleSystem = kind =>
  `You write YouTube titles for ${kind}. Each title is a HOOK STATEMENT that sums up the whole video's topic or arc. ` +
  "Examples of the style:\n" + WV_EXAMPLES.map(e => "- " + e).join("\n") + "\n" +
  "Rules: never use I, me or my. 'We', 'our' are allowed but not required. " +
  "Never say 'streamer'. " +
  "Never generic ('fun session', 'epic moments'). Max 60 characters. No hashtags, emojis or quotes. " +
  "Reply with exactly 3 titles numbered 1. 2. 3., nothing else.";
const WV_PICK_SYSTEM =
  "You pick the best YouTube title: the one most likely to make a viewer click while honestly matching the video. " +
  "Reply with ONLY the number of the best title (1, 2 or 3).";
// One parsed title: markdown asterisks and wrapping quotes removed (the model sometimes returns 1. **"Title"**).
const cleanTitle = t => String(t || "").replace(/\*+/g, "").replace(/^[\s"'`“”]+|[\s"'`“”]+$/g, "").replace(/\s{2,}/g, " ").trim();

function wholeVideoTitle(wordData, channel) {
  if (!Array.isArray(wordData) || !wordData.length) return Promise.resolve(null);
  const about = config.channels?.[channel]?.about;
  const kind = about ? `a full-length video about ${about}` : "a full-length video";
  const chunks = [];
  for (const w of wordData) (chunks[Math.floor(w[0] / WV_CHUNK_SEC)] ||= []).push(w[2]);
  return firstFromBackends("wvtitle", async (backend) => {
    const log = [];
    for (let i = 0; i < chunks.length; i++) {
      if (!chunks[i] || chunks[i].length < 15) continue;
      const at = wvMmss(i * WV_CHUNK_SEC);
      const line = clean(await chat(backend, wvLogSystem(kind),
        `Transcript (${at}-${wvMmss((i + 1) * WV_CHUNK_SEC)}):\n"${chunks[i].join(" ")}"\n\nOne line:`,
        { temperature: 0.3, maxTokens: 60, multiline: true }));
      if (line) log.push(`[${at}] ${line}`);
    }
    if (!log.length) { console.warn(`[wvtitle] ${backend.name}: empty moment log - trying next.`); return null; }
    // One attempt per backend: Lemonade returns the same output for the same input + temperature (tested 11/8).
    const raw = await chat(backend, wvTitleSystem(kind), `Moment log of the whole video:\n${log.join("\n")}\n\n3 titles:`,
      { temperature: 0.7, maxTokens: 120, multiline: true });
    const parsed = raw.split(/\s*\b[1-3][.)]\s+/).map(cleanTitle).filter(x => x.length >= 4).slice(0, 3);
    const tooLong = parsed.filter(t => t.length > WV_MAX_CHARS);
    const titles = parsed.filter(t => t.length <= WV_MAX_CHARS);
    if (tooLong.length) console.warn(`[wvtitle] ${backend.name}: dropped ${tooLong.length} title(s) over ${WV_MAX_CHARS} chars: ${tooLong.map(t => `"${t}" (${t.length})`).join(", ")}`);
    if (!titles.length) {
      console.warn(`[wvtitle] ${backend.name}: no usable title (attempt 1/1)`);
      console.warn(`[wvtitle] ${backend.name}: no title within ${WV_MAX_CHARS} chars - trying next.`);
      return null;
    }
    let pick = 0;
    if (titles.length > 1) {
      try {
        const ans = await chat(backend, WV_PICK_SYSTEM,
          `Video summary:\n${log.join("\n")}\n\nTitles:\n${titles.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n\nBest title number:`,
          { temperature: 0.2, maxTokens: 8 });
        const m = String(ans).match(/[1-3]/);
        if (m && +m[0] <= titles.length) pick = +m[0] - 1;
        else console.warn(`[wvtitle] ${backend.name}: unclear pick ("${ans}") - using option 1.`);
      } catch (e) { console.warn(`[wvtitle] ${backend.name}: pick failed (${e.message}) - using option 1.`); }
    }
    console.log(`[wvtitle] ${backend.name}: ${titles.map((t, i) => (i === pick ? "*" : "") + t).join(" | ")}`);
    return { title: titles[pick], log };
  });
}

// Titles never carry hashtags: tags at the start or end are removed whole, one in the middle keeps its
// word ("Can you #win this" -> "Can you win this"). "#1"-style numbers stay. Short + long-form titles.
function stripHashtags(t) {
  const isTag = w => /^#[A-Za-z][\w'-]*$/.test(w);
  const words = String(t || "").trim().split(/\s+/).filter(Boolean);
  while (words.length && isTag(words[0])) words.shift();
  while (words.length && isTag(words[words.length - 1])) words.pop();
  return words.map(w => (isTag(w) ? w.slice(1) : w)).join(" ");
}

// ── 5. short titles ──────────────────────────────────────────────────────────
// Per backend: one candidate per angle (+ the summary candidate) -> drop prompt echoes, prompt leaks
// and used titles -> code filter -> model picker. Then the keyword scrape, then canned lines. A clip
// always ends up with a title and is never held because of it.
const TG = config.titlegen || {};
const DEFAULT_ANGLES = [
  { label: "provocative", prompt: "Frame it as a bold, specific claim, a direct question to the viewer, or a contradiction that opens a curiosity loop." },
  { label: "searchable",  prompt: "Lead with a concrete result or clear value - the kind of specific words someone would actually search for." },
  { label: "contrast",    prompt: "Point out what changed or what went wrong, using a specific detail from the transcript." },
];
const ANGLES = Array.isArray(TG.angles) && TG.angles.length ? TG.angles : DEFAULT_ANGLES;
const angleText  = a => (typeof a === "string" ? a : a?.prompt || "");
const angleLabel = (a, i) => (typeof a === "string" ? `angle${i + 1}` : a?.label || `angle${i + 1}`);

// Leak guard: a candidate using a prompt word ("gap", "twist") the transcript doesn't contain.
const DEFAULT_LEAK_WORDS = ["gap", "gaps", "twist", "twists", "tension", "silence", "silent", "hook", "vibe", "vibes", "curiosity", "contradiction", "started", "ended"];
const LEAK_WORDS = new Set((Array.isArray(TG.leakWords) ? TG.leakWords : DEFAULT_LEAK_WORDS).map(w => String(w).toLowerCase()));
const wordSet = t => new Set(String(t || "").toLowerCase().replace(/['\u2019]/g, "").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean));
function leaksPrompt(c, transcriptWords = new Set()) {
  for (const w of wordSet(c)) if (LEAK_WORDS.has(w) && !transcriptWords.has(w)) return true;
  return false;
}

let currentSource = null;   // the clip being titled: its own earlier title is not a repeat
const isUsedTitle = t => { try { return hasTitle(t, currentSource); } catch { return false; } };
function claimShort(t, meta) {
  try { return claimTitle(t, { source: meta?.filename, kind: "short" }); }
  catch (e) { console.warn(`[titlegen] Title ledger unavailable (${e.message}) - title not checked for repeats.`); return true; }
}

// A candidate ending on a dangling word once capped to 5 words reads cut off; drop those unless none are left.
const DANGLING = new Set(["a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "for", "with", "from", "into", "by", "is", "was", "are", "my", "your", "his", "her", "their", "our"]);
const lastWord = t => String(t).toLowerCase().split(/\s+/).filter(Boolean).pop();
function dropDangling(cands) {
  const ok = cands.filter(c => { const w = lastWord(capWords(c, 5)); return w && !DANGLING.has(w); });
  if (ok.length < cands.length) console.log(`[titlegen] Dropped ${cands.length - ok.length} candidate(s) that end mid-phrase at 5 words`);
  return ok.length ? ok : cands;
}

const BANNED_WORDS = config.titlegen?.bannedWords || ["clip", "clips", "clipped", "clipping", "bro", "buddy", "folks", "friend"];
const SYSTEM_PROMPT =
  "You write social media captions for short video clips. " +
  "Reply with ONLY the caption. Maximum 5 words. No hashtags. No punctuation at end. " +
  "No explanation. Sound like a real person texting. " +
  "Never use the words: " + BANNED_WORDS.join(", ") + ".";
function stripBannedWords(text) {
  if (!text) return text;
  let result = text;
  for (const word of BANNED_WORDS) result = result.replace(new RegExp("\\b" + word + "\\b", "gi"), "");
  return result.replace(/\s{2,}/g, " ").trim().replace(/^[,.\s!]+|[,.\s!]+$/g, "").trim();
}
const ask = (backend, userMessage, temperature) => chat(backend, SYSTEM_PROMPT, userMessage, { temperature, maxTokens: backend.maxTokens || 20 });
const censorShort = t => censorProfanity(t, CENSOR_WORDS);

// Prompt-echo guard: a candidate repeating any 4 words in a row from the fixed prompt wording (not the
// transcript) is the model handing back its instructions; always removed.
const ECHO_RUN = 4;
const echoWords = t => String(t).toLowerCase().replace(/[^a-z0-9'\s]/g, " ").split(/\s+/).filter(Boolean);
const PROMPT_RUNS = new Set();
for (const t of [SYSTEM_PROMPT, "Short video transcript", "Write a 3-5 word caption, vibe not summary. Caption:", ...ANGLES.map(angleText)]) {
  const w = echoWords(t);
  for (let i = 0; i + ECHO_RUN <= w.length; i++) PROMPT_RUNS.add(w.slice(i, i + ECHO_RUN).join(" "));
}
function echoesPrompt(c) {
  const w = echoWords(c);
  for (let i = 0; i + ECHO_RUN <= w.length; i++) if (PROMPT_RUNS.has(w.slice(i, i + ECHO_RUN).join(" "))) return true;
  return false;
}

// Code-enforced picker rules: a trailing "?" is stripped; other trailing punctuation or a leading "I"
// drops the candidate (unless that drops all of them).
function codeFilter(cands) {
  const stripped = [...new Set(cands.map(c => String(c).trim().replace(/\?+$/, "").trim()).filter(Boolean))];
  const keep = stripped.filter(c => !/[.,!:;…\-—]$/.test(c) && !/^i\b/i.test(c));
  return keep.length ? keep : stripped;
}

// One backend's full attempt. Throws if the backend is down (first angle fails) or nothing survives.
async function generateOnBackend(backend, vibeInput, extraCandidates = [], ctx = {}) {
  const clip = vibeInput || "nothing was said";
  const avoid = ctx.avoid || [];
  const avoidNote = avoid.length ? ` Do not reuse any of these captions: ${avoid.map(a => `"${a}"`).join(", ")}.` : "";
  const TEMPS = [0.4, 0.7, 1.0];
  console.log(`[titlegen] ${backend.name}: generating ${ANGLES.length} candidate(s), one per angle...`);
  const cands = [];
  for (let i = 0; i < ANGLES.length; i++) {
    const label = angleLabel(ANGLES[i], i);
    const userMsg = `Short video transcript: "${clip}". ${angleText(ANGLES[i])} Write a 3-5 word caption, vibe not summary.${avoidNote} Caption:`;
    try {
      const t = await ask(backend, userMsg, TEMPS[i % TEMPS.length]);
      if (t) { cands.push(t); console.log(`[titlegen] ${backend.name} #${i + 1} (${label}): "${t}"`); }
    } catch (e) {
      if (i === 0) throw e;   // first call failing = backend likely down -> next backend
      console.warn(`[titlegen] ${backend.name} angle #${i + 1} (${label}) failed: ${e.message} - skipping.`);
    }
  }
  if (!cands.length) throw new Error("all angle candidates failed");

  const raw = [...cands, ...extraCandidates.filter(x => x && x.length >= 2)].map(stripHashtags).filter(x => x.length >= 2);
  const all = raw.filter(c => !echoesPrompt(c));
  if (all.length < raw.length) console.log(`[titlegen] Dropped ${raw.length - all.length} prompt-echo candidate(s): ${raw.filter(echoesPrompt).map(x => `"${x}"`).join(", ")}`);
  if (!all.length) throw new Error("every candidate echoed the prompt");
  const fresh = all.filter(c => !leaksPrompt(c, ctx.transcriptWords) && !isUsedTitle(c));
  if (fresh.length < all.length) console.log(`[titlegen] Dropped ${all.length - fresh.length} leaked/already-used candidate(s): ${all.filter(c => !fresh.includes(c)).map(x => `"${x}"`).join(", ")}`);
  if (!fresh.length) {
    if (ctx.retried) throw new Error("every candidate leaked the prompt or was already used");
    console.log(`[titlegen] ${backend.name}: every candidate leaked or was already used - one retry with an avoid list.`);
    return generateOnBackend(backend, vibeInput, extraCandidates, { ...ctx, retried: true, avoid: [...avoid, ...all] });
  }
  if (all.length > cands.length) console.log(`[titlegen] + summary candidate(s): ${all.slice(cands.length).map(x => `"${x}"`).join(", ")}`);
  const candidates = dropDangling(codeFilter(fresh));
  if (candidates.length < fresh.length) console.log(`[titlegen] Code filter: ${candidates.length} of ${fresh.length} candidate(s) left for the picker`);
  if (candidates.length === 1) return candidates[0];

  // A failed picker keeps the candidates: take the first one.
  const list = candidates.map((c, i) => `${i + 1}. ${c}`).join("\n");
  const pickerMsg = `Pick the best social media caption.\n\nTranscript: "${vibeInput}"\n\nOptions:\n${list}\n\nPick the one that is: shortest, most specific, most human, no filler words, no punctuation at end, does not start with I.\n\nReply with ONLY the winning caption exactly as written. Nothing else.`;
  let winner;
  try { winner = await ask(backend, pickerMsg, 0.2); }
  catch (e) { console.warn(`[titlegen] ${backend.name} picker failed (${e.message}) - using first candidate.`); return candidates[0]; }
  console.log(`[titlegen] ${backend.name} picker: "${winner}"`);
  const n = parseInt(winner.trim(), 10);
  const chosen = candidates.find(x => x.toLowerCase() === winner.toLowerCase()) || (n >= 1 && n <= candidates.length ? candidates[n - 1] : null);
  if (!chosen) console.log(`[titlegen] No exact match - falling back to first candidate`);
  return chosen || candidates[0];
}

// No-model keyword scrape (every backend down): the clip's most-mentioned dictionary term(s), multi-word
// names weighted double. null when the clip names nothing.
const DICT_SINGLE = new Map(), DICT_PHRASES = [];
for (const [k, v] of Object.entries(CORRECTIONS)) {
  const kt = k.toLowerCase().split(/\s+/).filter(Boolean);
  if (kt.length === 1) DICT_SINGLE.set(kt[0], v);
  else if (kt.length > 1) DICT_PHRASES.push({ tokens: kt, value: v });
}
function scraperTitle(transcript) {
  const toks = String(transcript || "").toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z0-9'-]/g, "")).filter(Boolean);
  if (!toks.length) return null;
  const counts = new Map();
  const bump = (v, by) => counts.set(v, (counts.get(v) || 0) + by);
  for (const ph of DICT_PHRASES) {
    for (let i = 0; i + ph.tokens.length <= toks.length; i++) {
      if (ph.tokens.every((t, j) => toks[i + j] === t)) bump(ph.value, 2);
    }
  }
  for (const t of toks) if (DICT_SINGLE.has(t)) bump(DICT_SINGLE.get(t), 1);
  if (!counts.size) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(e => e[0]).join(" ") || null;
}

async function generateTitle(meta, transcript = "") {
  const fullTranscript = String(transcript || "");
  const ctx = { transcriptWords: wordSet(fullTranscript) };
  currentSource = meta?.filename || null;
  // Vibe candidates use the last ~20 words; the summary candidate gets the full transcript.
  const vibeInput = fullTranscript.split(/\s+/).filter(Boolean).slice(-20).join(" ");
  let summaryCand = null;
  try { summaryCand = await summarizeTitle(fullTranscript, { maxWords: 5 }); } catch {}
  const extra = summaryCand ? [summaryCand] : [];

  // 1) each model backend, in order
  for (const backend of BACKENDS) {
    try {
      const title = stripBannedWords(await generateOnBackend(backend, vibeInput, extra, ctx));
      if (!title || title.length < 2) { console.log(`[titlegen] ${backend.name} returned empty after filtering — trying next.`); continue; }
      const censored = capWords(censorShort(title), 5);
      if (isUsedTitle(censored) || !claimShort(censored, meta)) { console.log(`[titlegen] ${backend.name} winner "${censored}" is already used - trying next.`); continue; }
      console.log(`[titlegen] Winner (${backend.name}): "${censored}"`);
      return censored;
    } catch (err) {
      console.warn(`[titlegen] Backend ${backend.name} failed: ${err.message} — trying next.`);
    }
  }

  // 2) keyword scrape
  const scraped = stripBannedWords(scraperTitle(fullTranscript) || "");
  if (scraped && scraped.length >= 2) {
    const censored = censorShort(scraped);
    if (!leaksPrompt(censored, ctx.transcriptWords) && !isUsedTitle(censored) && claimShort(censored, meta)) {
      console.log(`[titlegen] Scraper fallback: "${censored}"`);
      return censored;
    }
    console.log(`[titlegen] Scraper title "${censored}" already used - canned fallback.`);
  }

  // 3) canned
  console.warn("[titlegen] All backends + scraper failed — canned fallback.");
  return fallback(fullTranscript, meta);
}

// Last resort, never a repeat: an unused canned line; else 4 words actually said (windows from the end);
// else the ledger adds the clip's date (+ a counter) to a canned line.
function fallback(transcript = "", meta = {}) {
  const options = ["caught this", "wait for it", "no way", "had to save this"];
  for (const o of options.filter(x => !isUsedTitle(x)).sort(() => Math.random() - 0.5)) if (claimShort(o, meta)) return o;
  const words = String(transcript).split(/\s+/).filter(Boolean);
  for (let end = words.length; end >= 4; end--) {
    const w = stripBannedWords(censorShort(words.slice(end - 4, end).join(" "))).replace(/^[.,!?;:"]+|[.,!?;:"]+$/g, "");
    if (!w || w.length < 2 || DANGLING.has(w.toLowerCase().split(/\s+/).pop())) continue;
    if (!isUsedTitle(w) && claimShort(w, meta)) return w;
  }
  try { return uniqueTitle(options[0], meta?.filename, "short"); } catch { return options[0]; }
}

module.exports = {
  CORRECTIONS, applyCorrections, censorProfanity, SLURS, PROFANITY, CENSOR_WORDS, SOFTEN_WORDS, softenWords,
  buildDescription,
  titleLedger,
  summarizeTitle, capWords, describeClip, thumbnailHook, describeOneLine, wholeVideoTitle, stripHashtags,
  generateTitle,
};

// ── CLI: node titles.js ledger seed [folders...] | ledger stats | ledger has "<title>" ──
if (require.main === module) {
  const [group, cmd, ...rest] = process.argv.slice(2);
  if (group === "ledger" && cmd === "seed") {
    const r = seedLedger(rest);
    console.log(`Seeded from:\n  ${r.roots.join("\n  ")}\nTitles found: ${r.found}, newly added: ${r.added}, extra users of a title: ${r.extra}, ledger total: ${r.total}`);
  } else if (group === "ledger" && cmd === "stats") {
    console.log(`Ledger: ${Object.keys(loadLedger().titles).length} titles (${LEDGER})`);
  } else if (group === "ledger" && cmd === "has") {
    const e = findUses(loadLedger(), rest.join(" "))[0];
    console.log(e ? `USED by ${e.source || "?"} as "${e.title}"` : "not used");
  } else {
    console.log('usage: node titles.js ledger seed [extra folders...] | ledger stats | ledger has "<title>"');
  }
}
