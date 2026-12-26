// tools.js — the clipper's hand tools. Run from this folder: node tools.js <command> ...
//
//   approve <channel|all> (--all | --list <file>) [--dry]
//       Promote reviewed clips from <channel>/_review into the live queue WITHOUT re-cutting. Uses the
//       real enqueue (routing, description, upload init, same-source replace). Reject a clip by
//       deleting it from _review (its subs are burned in; the leftover .json/.srt/.txt are disposable).
//   reroute <channel> (--list <file> | "name" ...) [--account <name>] [--dry]
//       Move already-processed clips into another channel: relocates every file sharing the clip's
//       name, rewrites routing, regenerates the description, resets the upload state. It does NOT
//       re-process: a clip that got the wrong channel's TREATMENT (e.g. background music it shouldn't have) must be
//       re-run from source:  node clipper.js run "<source clip>" <channel> --post
//   reroute --dupes
//       Read-only audit: every source that has more than one clip anywhere.
//   label <channel> "<from>" ["<to>"|now] [--dry]  |  label list  |  label undo
//       Label everything recorded in a time window as one channel, after the fact (see cmdLabel).
//   check
//       What is still missing in config.json, .env and the folders. Changes nothing. Run it after every config edit.
//   reserves
//       Read-only inventory per channel: queued (+ days of runway), held, raw source waiting.
const fs   = require("fs");
const path = require("path");
const config = require("./config");
const { die, dayKey, clock, channelOutputDir, readProfileLog, currentProfileWord, stampFromName, profileForClip, folderLabel, labelDirs } = require("./common");

const CHANNELS = Object.keys(config.channels);
const brandsIn = n => Object.keys(config.brands || {}).filter(k => config.brands[k] && config.brands[k].channel === n);

// Split args into flags and plain words; --list / --account take the next arg as their value.
function parseArgs(args) {
  const flags = {}, words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--list" || a === "--account") flags[a.slice(2)] = args[++i];
    else if (a === "--all" || a === "--dry" || a === "--dupes") flags[a.slice(2)] = true;
    else words.push(a);
  }
  return { flags, words };
}
// Clip names from a list file, one per line (an .mp4/.json extension is dropped).
function readNames(file) {
  try { return fs.readFileSync(file, "utf8").split(/\r?\n/).map(s => s.trim().replace(/\.(mp4|json)$/i, "")).filter(Boolean); }
  catch (e) { die(`could not read list "${file}": ${e.message}`); }
}
// Call fn(fullPath, name) for every file under dir, recursively. Unreadable folders are skipped.
function walkFiles(dir, fn) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, fn); else fn(full, e.name);
  }
}
const countMp4 = (dir, needSidecar) => {
  let ents; try { ents = fs.readdirSync(dir); } catch { return 0; }
  return ents.filter(f => f.toLowerCase().endsWith(".mp4") && (!needSidecar || fs.existsSync(path.join(dir, f.slice(0, -4) + ".json")))).length;
};

// ── approve ───────────────────────────────────────────────────────────────────
async function cmdApprove(args) {
  const { flags, words } = parseArgs(args);
  const target = (words.shift() || "").toLowerCase();
  if ((target !== "all" && !CHANNELS.includes(target)) || (!flags.all && !flags.list)) die("usage: node tools.js approve <channel|all> (--all | --list <file>) [--dry]");
  const wanted = flags.list ? new Set(readNames(flags.list).map(s => s.toLowerCase())) : null;
  const DRY = !!flags.dry;
  const { enqueue } = require("./clipper");
  let approved = 0, skipped = 0;

  for (const channel of target === "all" ? CHANNELS : [target]) {
    const reviewDir = path.join(channelOutputDir(channel), "_review");
    let ents; try { ents = fs.readdirSync(reviewDir); } catch { continue; }
    for (const f of ents) {
      if (!f.toLowerCase().endsWith(".mp4")) continue;
      const name = f.slice(0, -4);
      if (wanted && !wanted.has(name.toLowerCase())) { skipped++; continue; }
      const mp4 = path.join(reviewDir, f);
      let sc = {}; try { sc = JSON.parse(fs.readFileSync(mp4.slice(0, -4) + ".json", "utf8")); } catch {}
      const title = sc.title || name;
      const clipChannel = sc.channel || channel;
      console.log(`  ${DRY ? "WOULD APPROVE" : "APPROVING"}  [${clipChannel}] "${title}"`);
      if (!DRY) {
        if (config.profiles && config.profiles[clipChannel]) config.activeProfile = clipChannel;   // route by its channel
        // enqueue moves the .mp4, writes the real sidecar and dedups (the raw stays until the clip is on every platform)
        try { await enqueue(mp4, title, { filePath: sc.source?.filePath || "", filename: sc.source?.filename || name }); }
        catch (e) { console.error(`  ! ${name}: ${e.message}`); continue; }
        for (const g of fs.readdirSync(reviewDir)) {           // leftover review sidecar/companions
          if (g.replace(/\.[^.]+$/, "") === name) { try { fs.unlinkSync(path.join(reviewDir, g)); } catch {} }
        }
      }
      approved++;
    }
  }
  console.log(`\n${DRY ? "[DRY] " : ""}${approved} ${DRY ? "to approve" : "approved -> queued"}, ${skipped} skipped.`);
  if (DRY) console.log("Nothing moved. Re-run without --dry to apply.");
}

// ── reroute ───────────────────────────────────────────────────────────────────
// Read-only audit: group clips by source.filename across every channel folder; report sources with
// more than one clip. Run it after reprocessing/rerouting to catch duplicates before they post.
function rerouteDupes() {
  const bySource = {};
  for (const n of CHANNELS) {
    const base = channelOutputDir(n);
    if (base && fs.existsSync(base)) walkFiles(base, (full, name) => {
      if (!name.toLowerCase().endsWith(".json") || !fs.existsSync(full.slice(0, -5) + ".mp4")) return;
      let sc; try { sc = JSON.parse(fs.readFileSync(full, "utf8")); } catch { return; }
      const src = sc.source && sc.source.filename;
      if (!src) return;
      const key = String(src).trim().toLowerCase();
      (bySource[key] = bySource[key] || []).push({ channel: (sc.routing && sc.routing.channel) || "?", name: name.slice(0, -5) });
    });
  }
  const dupes = Object.entries(bySource).filter(([, a]) => a.length > 1);
  if (!dupes.length) { console.log("No source-duplicates found — every source has exactly one clip."); return; }
  console.log(`${dupes.length} source(s) with more than one clip:`);
  console.log("");
  for (const [src, arr] of dupes) {
    console.log(`  source: ${src}  (${arr.length} clips)`);
    for (const c of arr) console.log(`     - [${c.channel}] "${c.name}"`);
  }
}

function cmdReroute(args) {
  const { flags, words } = parseArgs(args);
  if (flags.dupes) return rerouteDupes();
  const targetChannel = (words.shift() || "").toLowerCase();
  if (!CHANNELS.includes(targetChannel)) die('usage: node tools.js reroute <channel> [--account <name>] (--list <file> | "name" ...) [--dry]');
  const wanted = [...words.map(s => s.trim().replace(/\.(mp4|json)$/i, "")).filter(Boolean), ...(flags.list ? readNames(flags.list) : [])];
  if (!wanted.length) die("no clip names given");
  const DRY = !!flags.dry;
  const { buildDescription } = require("./titles");
  const targetBrand = flags.account || config.descriptions?.[targetChannel]?.mainBrand || brandsIn(targetChannel)[0];
  if (!targetBrand) die(`no account set for channel "${targetChannel}"`);
  const targetDir = path.join(channelOutputDir(targetChannel), targetBrand, "upload-queue");

  // Every <name>.json (+ its .mp4) across all channel folders.
  const findClip = name => {
    const hits = [];
    for (const n of CHANNELS) {
      const base = channelOutputDir(n);
      if (base && fs.existsSync(base)) walkFiles(base, (file, f) => {
        if (f.toLowerCase() !== (name + ".json").toLowerCase()) return;
        const mp4 = file.replace(/\.json$/i, ".mp4");
        if (fs.existsSync(mp4)) hits.push({ json: file, mp4 });
      });
    }
    return hits;
  };

  let moved = 0, ok = 0, missing = 0, ambiguous = 0;
  if (!DRY) fs.mkdirSync(targetDir, { recursive: true });
  for (const name of wanted) {
    const hits = findClip(name);
    if (hits.length === 0) { console.log(`  MISSING    "${name}"`); missing++; continue; }
    if (hits.length > 1)   { console.log(`  AMBIGUOUS  "${name}" (${hits.length} matches) — skipped`); ambiguous++; continue; }
    const { json } = hits[0];
    const destJson = path.join(targetDir, name + ".json");
    if (path.resolve(json) === path.resolve(destJson)) { console.log(`  OK         "${name}" already in ${targetChannel}/${targetBrand}`); ok++; continue; }

    const sc = JSON.parse(fs.readFileSync(json, "utf8"));
    const from = `${sc.routing?.channel || "?"}/${sc.routing?.brand || "?"}`;
    sc.routing = Object.assign({}, sc.routing, {
      channel: targetChannel, brand: targetBrand, profile: targetChannel,
      youtubeLogin: targetBrand, platforms: ["youtube"],
      destinations: [{ service: "youtube", login: targetBrand }],
    });
    sc.description = buildDescription(targetChannel, targetBrand);
    sc.uploads = { youtube: { status: "pending", attempts: 0, lastError: null, videoId: null } };
    delete sc.countedTowardCap;
    sc.videoPath = path.join(targetDir, name + ".mp4").replace(/\\/g, "/");

    // Move EVERY file sharing this clip's basename (.mp4, .json, .srt/.txt/thumbnail ...). Only the
    // final extension is stripped, so dotted names like "Best. Win. Ever" still match exactly.
    const srcDir = path.dirname(json);
    const companions = fs.readdirSync(srcDir).filter(f => f.replace(/\.[^.]+$/, "") === name);
    const exts = companions.map(f => (f.match(/\.[^.]+$/) || [""])[0]).join(" ").trim();
    console.log(`  ${DRY ? "WOULD MOVE" : "MOVED"}  "${name}"  ${from} -> ${targetChannel}/${targetBrand}   [${exts}]`);
    if (!DRY) {
      fs.writeFileSync(json, JSON.stringify(sc, null, 2), "utf8");
      for (const f of companions) fs.renameSync(path.join(srcDir, f), path.join(targetDir, f));
    }
    moved++;
  }
  console.log(`\n${DRY ? "[DRY] " : ""}${moved} ${DRY ? "to move" : "moved"} -> ${targetChannel}/${targetBrand}, ${ok} already correct, ${missing} missing, ${ambiguous} ambiguous.`);
  if (DRY) console.log("Nothing changed. Re-run without --dry to apply.");
}

// ── label ─────────────────────────────────────────────────────────────────────
//   label channel-1 "2026-11-14 14:00" "2026-11-14 16:30"   everything recorded 14:00-16:30 -> channel-1
//   label channel-2 2026-11-15                              the whole day -> channel-2
//   label channel-1 "2026-11-16 19:00" now                  from 19:00 until now -> channel-1
//   label list / label undo                                last 25 switches / revert the last label
// Clips and VODs are routed by the profile active WHEN THEY WERE RECORDED (profile-log.txt, which the
// set-channel.bat appends to). This writes a switch to <channel> at the window start, removes switches
// inside the window, and writes a switch back to whatever was active at the end, so recordings
// outside it are untouched. Only unprocessed clips/VODs pick up the label; processed ones are counted
// (reroute / run.bat clipper / run.bat longform handle those). A file in a folder
// named after a channel is labeled by its folder instead, which beats this log.
const PROFILE_LOG = path.join(__dirname, "profile-log.txt");
const LABEL_UNDO  = path.join(__dirname, "state", "profile-log.before-label.txt");
const stampOf = d => `${dayKey(d)} ${clock(d).replace(/:/g, "-")}`;

// "2026-11-14 14:00" | "2026-11-14 14:00:05" | "2026-11-14 14-00-05" | "2026-11-14" | "now"
function parseWhen(s, endOfDay) {
  s = String(s || "").trim();
  if (s.toLowerCase() === "now") return stampOf(new Date());
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T_]+(\d{1,2})[:\-](\d{2})(?:[:\-](\d{2}))?)?$/);
  if (!m) return null;
  if (m[4] == null) return `${m[1]}-${m[2]}-${m[3]} ${endOfDay ? "23-59-59" : "00-00-00"}`;
  return `${m[1]}-${m[2]}-${m[3]} ${String(m[4]).padStart(2, "0")}-${m[5]}-${m[6] || "00"}`;
}
const activeAt = (entries, stamp) => { let w = null; for (const e of entries) { if (e.stamp <= stamp) w = e.word; else break; } return w; };

// Unprocessed vs processed clips/VODs recorded in [from, to) that would follow the log.
function census(from, to, channels) {
  const roots = [...new Set([...(config.watchPaths || []), (config.longform || {}).watchPath].filter(Boolean))];
  const c = { clipsWaiting: 0, clipsDone: 0, vodsWaiting: 0, vodsDone: 0, folderLabeled: 0 };
  for (const root of roots) {
    let dirs = [];
    try { dirs = [root, ...fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name))]; } catch { continue; }
    for (const dir of dirs) {
      let files = []; try { files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!/\.mp4$/i.test(f)) continue;
        const st = stampFromName(f);
        if (!st || st < from || st >= to) continue;
        const full = path.join(dir, f);
        if (folderLabel(full, channels)) { c.folderLabeled++; continue; }
        if (/^replay/i.test(f)) fs.existsSync(full.replace(/\.mp4$/i, ".srt")) ? c.clipsDone++ : c.clipsWaiting++;
        else fs.existsSync(full.replace(/\.mp4$/i, ".longform.json")) ? c.vodsDone++ : c.vodsWaiting++;
      }
    }
  }
  return c;
}

function cmdLabel(args) {
  const { flags, words: pos } = parseArgs(args);
  const dry = !!flags.dry;
  const cmd = (pos[0] || "").toLowerCase();
  const channels = Object.keys(config.channels || {});
  if (!cmd || cmd === "help" || cmd === "-h") {
    console.log('usage: node tools.js label <channel> "<from>" ["<to>"|now] [--dry]   |   label list   |   label undo');
    console.log('  times: "2026-11-14 14:00", "2026-11-14 14:00:05", or a bare date "2026-11-14" (= the whole day)');
    return;
  }
  if (cmd === "list") {
    const e = readProfileLog();
    console.log(`profile-log.txt (${e.length} switches, last 25):`);
    for (const x of e.slice(-25)) console.log(`  ${x.stamp}  ${x.word}`);
    return;
  }
  if (cmd === "undo") {
    if (!fs.existsSync(LABEL_UNDO)) { console.log("Nothing to undo (no saved copy from a previous label)."); process.exit(1); }
    fs.copyFileSync(LABEL_UNDO, PROFILE_LOG); fs.unlinkSync(LABEL_UNDO);
    console.log("Restored profile-log.txt to how it was before the last label.");
    return;
  }

  const channel = cmd;
  if (!channels.includes(channel)) die(`Unknown channel "${pos[0]}". Use one of: ${channels.join(", ")}`);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(pos[1] || "").trim());
  const from = parseWhen(pos[1], false);
  const to = pos[2] ? parseWhen(pos[2], true) : (dateOnly ? parseWhen(pos[1], true) : null);
  if (!from || !to) die('Need a start and end, e.g. label channel-1 "2026-11-14 14:00" "2026-11-14 16:30" (or a bare date for a whole day).');
  if (to <= from) die(`End (${to}) must be after start (${from}).`);

  const entries = readProfileLog();
  // What applies right after the window: the switch active at `to` before any change; with nothing
  // logged yet, current-profile.txt, then config.activeProfile.
  const after = activeAt(entries, to) || currentProfileWord() || config.activeProfile;
  const inWindow = e => e.stamp >= from && e.stamp <= to;
  const removed = entries.filter(inWindow);
  const next = [...entries.filter(e => !inWindow(e)), { stamp: from, word: channel }];
  if (after && after !== channel) next.push({ stamp: to, word: after });
  next.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));

  const c = census(from, to, channels);
  console.log(`Label ${from} -> ${to} as "${channel}"${dry ? "  [DRY RUN - nothing written]" : ""}`);
  console.log(`  log: + ${from} ${channel}${after && after !== channel ? `, + ${to} ${after} (back to what was active)` : ""}${removed.length ? `, - ${removed.length} switch(es) inside the window: ${removed.map(e => `${e.stamp} ${e.word}`).join("; ")}` : ""}`);
  console.log(`  in this window: ${c.clipsWaiting} clip(s) + ${c.vodsWaiting} VOD(s) waiting -> will process as ${channel}`);
  if (c.clipsDone || c.vodsDone) console.log(`  already processed (NOT changed by this): ${c.clipsDone} clip(s), ${c.vodsDone} VOD(s) - use tools.js reroute / run.bat clipper / run.bat longform for those`);
  if (c.folderLabeled) console.log(`  ${c.folderLabeled} file(s) sit in a channel folder - their folder label wins over this`);
  if (!dry) {
    fs.mkdirSync(path.dirname(LABEL_UNDO), { recursive: true });
    if (fs.existsSync(PROFILE_LOG)) fs.copyFileSync(PROFILE_LOG, LABEL_UNDO);
    fs.writeFileSync(PROFILE_LOG, next.map(e => `${e.stamp} ${e.word}`).join("\r\n") + "\r\n", "utf8");
    console.log(`  written. (tools.js label undo puts it back)`);
  }
}

// ── reserves ──────────────────────────────────────────────────────────────────
// Read-only: per channel, clips queued & ready (+ days of runway at its cadence), clips held, and
// RAW source still waiting (attributed to a channel via the profile log).
function cmdReserves() {
  const SCHED = config.scheduler || {};
  const brandDailyMax = b => config.brands[b]?.overrides?.dailyMax || SCHED.dailyMax || 5;

  console.log("=== POSTABLE (queued & ready to post) ===");
  const runway = {};
  for (const channel of CHANNELS) {
    for (const b of brandsIn(channel)) {
      const q = countMp4(path.join(channelOutputDir(channel), b, "upload-queue"), true);
      const dmax = brandDailyMax(b);
      runway[b] = { channel, q, days: q / dmax, dmax };
      console.log(`  ${b.padEnd(18)} ${String(q).padStart(4)} clips   ~${(q / dmax).toFixed(1)} days @ ${dmax}/day`);
    }
  }

  console.log("\n=== HELD (won't post as-is) ===");
  for (const channel of CHANNELS) {
    const base = channelOutputDir(channel);
    const parts = [];
    for (const sub of ["_no-speech", "_review", "QC-hold"]) { const n = countMp4(path.join(base, sub)); if (n) parts.push(`${n} ${sub}`); }
    const loose = countMp4(base); if (loose) parts.push(`${loose} loose in root`);
    console.log(`  ${channel.padEnd(12)} ${parts.length ? parts.join(", ") : "none"}`);
  }

  console.log("\n=== RAW replays waiting to process (by channel) ===");
    const captureRoots = [...new Set([...(config.watchPaths || []), config.longform?.watchPath].filter(Boolean).map(p => path.resolve(p)))]
    .filter(d => fs.existsSync(d));
  const raw = Object.fromEntries([...CHANNELS, "?"].map(c => [c, 0]));
  for (const root of captureRoots) walkFiles(root, (full, name) => {
    if (!name.startsWith("Replay ") || !name.toLowerCase().endsWith(".mp4")) return;
    const p = folderLabel(full, CHANNELS) || profileForClip(name, null);
    raw[CHANNELS.includes(p) ? p : "?"]++;
  });
  for (const n of CHANNELS) console.log(`  ${n.padEnd(12)} ${raw[n]} raw replays`);
  if (raw["?"]) console.log(`  unattributed: ${raw["?"]} (recorded before a profile was logged)`);

  console.log("\n=== LONGFORM VODs ===");
  const vodRoot = config.longform?.watchPath || "";
  let vDone = 0, vPending = 0;
  try {
    for (const dir of labelDirs(vodRoot, CHANNELS))
      for (const f of fs.readdirSync(dir)) {
        if (!f.toLowerCase().endsWith(".mp4") || f.startsWith("Replay ") || f.includes(".PROTO.")) continue;
        fs.existsSync(path.join(dir, f.slice(0, -4) + ".longform.json")) ? vDone++ : vPending++;
      }
  } catch {}
  console.log(`  ${vPending} waiting to cut, ${vDone} already processed`);

  console.log("\n=== FOCUS (fewest days of runway first) ===");
  Object.entries(runway).sort((a, b) => a[1].days - b[1].days).forEach(([b, r]) =>
    console.log(`  ${b.padEnd(18)} ${r.days.toFixed(1)} days queued  +${raw[r.channel]} raw ${r.channel} in the pipe`));
}

// ── check ─────────────────────────────────────────────────────────────────────
function cmdCheck() {
  const fix = [], ok = [], note = [];
  const runs = (bin, args) => { try { require("child_process").execFileSync(bin, args, { stdio: "pipe", timeout: 60000 }); return true; } catch { return false; } };
  const need = (good, yes, no) => (good ? ok.push(yes) : fix.push(no));
  need(runs(config.ffmpegPath || "ffmpeg", ["-version"]) && runs(config.ffprobePath || "ffprobe", ["-version"]), "ffmpeg and ffprobe run", "ffmpeg / ffprobe not found: install them, or set ffmpegPath and ffprobePath");
  need(runs(config.whisper?.pythonBin || "python", ["-c", "import faster_whisper"]), "Python has faster-whisper", "Python with faster-whisper not found: set whisper.pythonBin, then pip install faster-whisper in that Python");
  for (const d of new Set([...(config.watchPaths || []), config.longform?.watchPath].filter(Boolean))) need(fs.existsSync(d), `recording folder ${d}`, `recording folder missing: ${d}`);
  for (const [id, ch] of Object.entries(config.channels)) {
    const names = ch.accounts.map(a => a.name);
    need(names.length && !names.some(config.isPlaceholder), `${id}: posts to ${names.join(", ")}`, `${id}: put your YouTube channel's name under accounts`);
    if (!ch.about) note.push(`${id}: "about" is empty, so titles and clip scoring are generic`);
    for (const n of names) if (!config.isPlaceholder(n) && !fs.existsSync(path.join(__dirname, "..", "uploader", "state", `google-tokens-${n}.json`))) note.push(`${id}: not logged in to YouTube yet (in uploader: node tools.js auth-youtube "${n}")`);
  }
  const set = k => process.env[k] && !config.isPlaceholder(process.env[k]);
  if (!fs.existsSync(path.join(__dirname, ".env"))) fix.push("clipper\\.env missing: copy .env.example to .env");
  if (!set("YOUTUBE_CLIENT_ID") || !set("YOUTUBE_CLIENT_SECRET")) note.push("no YouTube keys in .env: you can edit videos, but not post them");
  if (!set("TELEGRAM_BOT_TOKEN")) note.push("no Telegram bot in .env: no phone alerts");
  if (!config.facecam) note.push("facecam not set: shorts are made without a webcam box");
  for (const m of ok)   console.log(`  ok    ${m}`);
  for (const m of note) console.log(`  note  ${m}`);
  for (const m of fix)  console.log(`  FIX   ${m}`);
  console.log(fix.length ? `\n${fix.length} thing(s) to fix before you start.` : "\nReady to start.");
}

// ── start ─────────────────────────────────────────────────────────────────────
const COMMANDS = { approve: cmdApprove, reroute: cmdReroute, label: cmdLabel, reserves: cmdReserves, check: cmdCheck };
if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  const run = COMMANDS[String(cmd || "").toLowerCase()];
  if (!run) die("usage: node tools.js <check|approve|reroute|label|reserves> ...  (see the top of tools.js)");
  Promise.resolve(run(args)).catch(e => { console.error(e); process.exit(1); });
}

module.exports = { parseWhen, census };
