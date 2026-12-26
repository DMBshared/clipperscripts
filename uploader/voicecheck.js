// voicecheck.js (uploader) - the voice gate: LISTENS to each clip for your real voice before
// it may post.
//
// A background worker in the poster runs voicegate_check.py (SpeechBrain ECAPA, CPU, below-normal
// priority) on the next few clips of every queue, one file at a time, and stores the result in the
// clip's sidecar as `voiceCheck`. TWO passes: windows every 1 s from 0.0 s and again from 0.5 s. A pass
// FAILS if any 3 s window scores >= hi or 2+ in a row score >= lo against the voice profile; the clip
// must pass both. A result made under another rule counts as not checked, so changing the rule
// re-checks everything.
//   status(): "pass" -> may post; "fail" -> qc.gate sends it to _review (never auto-released);
//             "pending" -> not checked yet, the lanes skip it for now.
// Every short and long-form is listened to; "voiceOk" in a sidecar is ignored. Only a file listed in
// voice-approved.json (source + exact size, see qc.js) may post after a fail.
// Settings: "voiceGate" in this folder's config.json (threads, hi, lo, lookahead*; python, script and
// profile default to the voicecheck folder beside this one). enabled:false turns the whole gate off. Enabled
// but python, script or profile not found: nothing is checked, so nothing posts (fails closed).
const fs   = require("fs");
const os   = require("os");
const path = require("path");
const { spawn } = require("child_process");

const VG = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8")).voiceGate || {}; } catch { return {}; } })();
const ENABLED  = VG.enabled !== false || process.env.VOICE_GATE === "on";   // the variable can only turn it on
const VDIR     = path.join(__dirname, "..", "voicecheck");   // setup guide: voicecheck\README.md
const PY       = VG.python || path.join(VDIR, "venv", "Scripts", "python.exe");
const SCRIPT   = VG.script || path.join(VDIR, "voicegate_check.py");
const PROFILE  = VG.profile || path.join(path.dirname(SCRIPT), "voice-profile.npz");   // your own; never committed
const THREADS  = Number(VG.threads) > 0 ? Number(VG.threads) : 4;
const AHEAD_SHORT = Number(VG.lookaheadShorts) > 0 ? Number(VG.lookaheadShorts) : 3;    // per brand queue
const AHEAD_LONG  = Number(VG.lookaheadLongform) > 0 ? Number(VG.lookaheadLongform) : 2; // per channel
const SWEEP_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 90 * 60 * 1000;
const MAX_ERRORS = 3;
const HI = Number(VG.hi) > 0 ? Number(VG.hi) : 0.35;
const LO = Number(VG.lo) > 0 ? Number(VG.lo) : 0.28;
const RULE = `2pass any>=${HI} or 2 in a row>=${LO}`;

const log = (m) => console.log(`[voicecheck] ${m}`);
function readJSON(p, fb) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } }
function writeJSON(p, o) { fs.writeFileSync(p, JSON.stringify(o, null, 2), "utf8"); }
function sig(videoPath) { try { return String(fs.statSync(videoPath).size); } catch { return null; } }

// "pass" | "fail" | "pending"
function status(sidecar, videoPath) {
  if (!ENABLED) return "pass";
  const v = sidecar && sidecar.voiceCheck;
  if (!v || !videoPath || v.sig !== sig(videoPath)) return "pending";
  if (!v.error && v.rule !== RULE) return "pending";
  if (v.error) return (v.errors || 0) >= MAX_ERRORS ? "fail" : "pending";
  return v.pass ? "pass" : "fail";
}
function failReason(sidecar) {
  const v = (sidecar && sidecar.voiceCheck) || {};
  if (v.error) return `voice check could not run (${String(v.error).slice(0, 120)})`;
  const at = (v.hits || []).slice(0, 5).map(([t, s]) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")} (${s})`).join(", ");
  return `real voice heard (peak ${v.max}${v.run >= 2 ? `, ${v.run} in a row` : ""}) at ${at || "?"}`;
}

// Runs the checker on one file. Read-only: returns its JSON result, writes nothing.
function runCheck(videoPath) {
  return new Promise((resolve) => {
    let out = "", done = false;
    const child = spawn(PY, [SCRIPT, videoPath, "--profile", PROFILE, "--threads", String(THREADS), "--hi", String(HI), "--lo", String(LO)], { windowsHide: true });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, error: "timed out" }); }, TIMEOUT_MS);
    function finish(r) { if (done) return; done = true; clearTimeout(timer); resolve(r); }
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", () => {});
    child.on("error", (e) => finish({ ok: false, error: e.message }));
    child.on("close", () => {
      const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || "";
      try { finish(JSON.parse(line)); } catch { finish({ ok: false, error: "no result" }); }
    });
  });
}

async function checkOne(c) {
  const before = sig(c.videoPath);
  if (!before) return;
  const t0 = Date.now();
  const r = await runCheck(c.videoPath);
  const sidecar = readJSON(c.metaPath, null);            // re-read: the clip may have moved or changed
  if (!sidecar || sig(c.videoPath) !== before) return;
  const prev = sidecar.voiceCheck || {};
  if (r.ok) {
    sidecar.voiceCheck = { pass: !!r.pass, max: r.max, run: r.run, hits: r.hits, windows: r.windows, dur: r.dur,
                           passes: r.passes, rule: RULE, sig: before, at: new Date().toISOString() };
  } else {
    sidecar.voiceCheck = { error: r.error, errors: (prev.sig === before && prev.errors ? prev.errors : 0) + 1, sig: before, at: new Date().toISOString() };
  }
  writeJSON(c.metaPath, sidecar);
  const v = sidecar.voiceCheck;
  log(`${v.error ? `ERROR (${v.errors}/${MAX_ERRORS}) ${v.error}` : v.pass ? "pass" : "FAIL"} "${sidecar.title || path.basename(c.videoPath)}"` +
      `${v.error ? "" : ` max ${v.max} run ${v.run}`} (${Math.round((Date.now() - t0) / 1000)}s)`);
}

// The next few unchecked clips of every queue, nearest-to-posting first, interleaved across lanes.
// listQueues() -> [{ shorts, longs }] per channel, each clip { videoPath, metaPath, sidecar }, in posting order.
function candidates(listQueues) {
  const lanes = [];
  for (const q of listQueues()) lanes.push((q.shorts || []).slice(0, AHEAD_SHORT), (q.longs || []).slice(0, AHEAD_LONG));
  const out = [];
  for (let i = 0; lanes.some(l => i < l.length); i++)
    for (const l of lanes) if (i < l.length && status(l[i].sidecar, l[i].videoPath) === "pending") out.push(l[i]);
  return out;
}

let running = false;
async function sweep(listQueues) {
  if (!ENABLED || running) return;
  running = true;
  try {
    for (const c of candidates(listQueues)) {
      try { await checkOne(c); } catch (e) { log(`check failed: ${e.message}`); }
    }
  } catch (e) { log(`sweep failed: ${e.message}`); }
  finally { running = false; }
}
function startVoiceChecker(listQueues) {
  if (!ENABLED) { log("voice gate OFF (config.voiceGate.enabled false)"); return; }
  if (![PY, SCRIPT, PROFILE].every(p => fs.existsSync(p))) {
    log(`NOT STARTED: checker not set up (python "${PY}", script "${SCRIPT}", profile "${PROFILE}"); see voicecheck\\README.md. Clips stay unchecked, so nothing posts.`);
    return;
  }
  log(`rule: ${RULE}`);
  log(`started - CPU ${THREADS} threads, below-normal priority; next ${AHEAD_SHORT} shorts + ${AHEAD_LONG} long-forms per channel; every ${SWEEP_MS / 60000}m`);
  setTimeout(() => sweep(listQueues), 20 * 1000);
  setInterval(() => sweep(listQueues), SWEEP_MS);
}

module.exports = { status, failReason, startVoiceChecker, sweep, runCheck, checkOne, candidates, RULE, PY, SCRIPT };
