// config.js — loads config.json and turns its channel list into what the rest of the code reads. Every
// program uses require("./config"); only this file knows the layout of config.json.
//
// config.channels is open-ended: one block per channel, any id you like ("channel-1", "cooking", ...).
// Each block's options are listed in the README. This file adds the defaults and derives:
//   channels[id]      the block + outputDir / rotate
//   brands[name]      one entry per YouTube account (the code calls an account a "brand"): { name, channel, class, overrides, highlightReel, destinations }
//   profiles[id]      how that channel's shorts are edited
//   descriptions[id]  the text and hashtags under its posts
//   youtube.byChannel[id]  { categoryId, tags }
// "~/" at the start of any path means your Windows user folder. A "(... here)" placeholder counts as empty
// wherever empty is allowed.
const fs   = require("fs");
const os   = require("os");
const path = require("path");

const isPlaceholder = s => /^#?\s*\((your|what|another)\b.*\)$/i.test(String(s || "").trim());
const filled = s => (typeof s === "string" && s.trim() && !isPlaceholder(s) ? s.trim() : "");
const list   = v => (Array.isArray(v) ? v : v ? [v] : []);
const expandHome = v =>
  typeof v === "string" ? (/^~[\\/]/.test(v) ? path.join(os.homedir(), v.slice(2)).replace(/\\/g, "/") : v)
  : Array.isArray(v) ? v.map(expandHome)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandHome(x)]))
  : v;

function expand(raw) {
  const c = expandHome(raw);
  const ids = Object.keys(c.channels || {});
  if (!ids.length) throw new Error('config.json: add at least one channel under "channels"');
  const root = c.pcloud?.root || path.join(os.homedir(), "Videos/Clipper Output").replace(/\\/g, "/");
  const out = { ...c, ffmpegPath: c.ffmpegPath || "ffmpeg", ffprobePath: c.ffprobePath || (c.ffmpegPath || "ffmpeg").replace(/ffmpeg(\.exe)?$/i, "ffprobe$1"), pcloud: { ...c.pcloud, root }, channels: {}, brands: {}, profiles: {}, descriptions: {}, youtube: { ...c.youtube, byChannel: {} } };
  out.outputDir = c.outputDir || `${root}/shorts`;
  out.longform = { ...c.longform, outputDir: c.longform?.outputDir || `${root}/longform` };

  for (const id of ids) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || /-nocam$/.test(id) || ["all", "list", "undo", "help", "now"].includes(id))
      throw new Error(`config.json: channel id "${id}" won't work. Use lowercase letters, numbers and dashes (it is also a folder name)`);
    const ch = c.channels[id], shorts = ch.shorts || {}, lf = ch.longform || {}, d = ch.description || {};
    if (lf.edit && !["tight", "light", "full"].includes(lf.edit)) throw new Error(`config.json: ${id}: longform.edit must be "tight", "light" or "full"`);
    const accounts = list(ch.accounts).map(a => (typeof a === "string" ? { name: a } : a)).filter(a => a?.name);
    out.channels[id] = {
      ...ch, about: filled(ch.about), lookFor: filled(ch.lookFor), accounts,
      outputDir: ch.outputDir || `${root}/shorts/${id}`,
      rotate: ch.rotate !== false,                        // several accounts: take turns (false = all to the first)
      longform: { edit: "tight", maxMinutes: null, onTopicOnly: true, creditOriginal: false, ...lf, clips: { ...c.longform?.clips, ...lf.clips } },
    };
    for (const { name, class: cls, highlightReel, ...overrides } of accounts) {
      if (out.brands[name]) throw new Error(`config.json: account "${name}" is listed twice; every account needs its own name`);
      out.brands[name] = { name, channel: id, class: cls || "new", highlightReel: !!highlightReel, overrides, destinations: [{ service: "youtube", login: name }] };
    }
    out.profiles[id] = {
      channel: id,
      musicBed: shorts.backgroundMusic === true,
      gapCompress: shorts.cutDeadAir !== false,
      subtitles: shorts.captions !== false,
      bleep: shorts.muteSlurs !== false,
      trimAnchor: shorts.startAt === "lastSpeech" ? "lastSpeech" : "first",
      ...(shorts.advanced || {}),
    };
    const main = accounts[0]?.name || null;
    out.descriptions[id] = {
      hub: isPlaceholder(d.mainHashtag) ? "" : d.mainHashtag || "",
      hashtags: list(d.hashtags).filter(t => /^#\S+$/.test(t)),
      captions: list(d.lines).filter(filled),
      mainBrand: main,
      linkBack: main && !isPlaceholder(main) ? `Main channel: ${main}` : "",
      takedownUrl: filled(d.takedownUrl),
    };
    out.youtube.byChannel[id] = { categoryId: ch.youtube?.categoryId, tags: list(ch.youtube?.tags).filter(filled) };
  }
  if (!out.channels[out.activeProfile]) out.activeProfile = ids[0];   // until current-profile.txt says otherwise
  return out;
}

const FILE = path.join(__dirname, "config.json");
function load(file = FILE) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (e) { throw new Error(`Can't read ${file}: ${e.message}. A missing comma or quote is the usual cause`); }
  return expand(raw);
}

module.exports = load();
// Helpers, hidden so a copy of the config doesn't carry them.
for (const [k, v] of Object.entries({ load, expand, isPlaceholder, filled })) Object.defineProperty(module.exports, k, { value: v });
