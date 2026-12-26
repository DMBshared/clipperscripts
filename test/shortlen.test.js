// Shorts length: every short must be LONGER than 8 s, and scorer clips keep their whole block.
// Run from the repo root: node --test test/
const sb = require("./helpers/sandbox");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs   = require("fs");
const path = require("path");

const qc = require("../clipper/qc");
const clipper = require("../clipper/clipper");
after(sb.cleanup);

// Math.random fixed at 0.5, so the random lead-in is the middle of its range (5-10 s -> 7.5 s).
function midRandom(fn) {
  const r = Math.random;
  Math.random = () => 0.5;
  try { return fn(); } finally { Math.random = r; }
}
// A queued short's sidecar with no YouTube destination (so the token check doesn't run first).
const shortSidecar = (extra = {}) => ({
  title: "short", source: { filePath: "", filename: `Replay 2026-12-15 10-00-${String(Math.floor(Math.random() * 60)).padStart(2, "0")}-${Math.random()}` },
  routing: { channel: "channel-1", brand: "brand-a", platforms: ["youtube"], destinations: [] },
  uploads: { youtube: { status: "pending", attempts: 0, lastError: null, videoId: null } }, ...extra,
});

test("the minimum is 8 s, and a short must be longer than it", () => {
  assert.equal(qc.MIN_SHORT_SEC, 8);
  assert.equal(clipper.MIN_SHORT_SEC, 8);
  assert.match(qc.shortLengthProblem(7), /too short: 7\.00 s/);
  assert.match(qc.shortLengthProblem(8), /too short: 8\.00 s/);
  assert.equal(qc.shortLengthProblem(8.01), null);
  assert.equal(qc.shortLengthProblem(9), null);
  assert.equal(qc.shortLengthProblem(60.4), null);
  assert.match(qc.shortLengthProblem(null), /could not be measured/);
});

test("a scorer clip (Captures folder) is never front-trimmed", () => {
  const scorerClip = sb.at("Captures", "channel-2", "Replay 2026-12-14 18-40-00.mp4");
  assert.equal(clipper.isScorerClip(scorerClip), true);
  assert.equal(clipper.isScorerClip(sb.at("watch", "channel-2", "Replay 2026-12-14 18-40-00.mp4")), false);
  assert.equal(clipper.isScorerClip(sb.at("Captures-old", "x.mp4")), false);
  // A lastSpeech anchor uses the LAST talking block: on a 66 s block that used to keep only the last sentence.
  const profile = { trimAnchor: "lastSpeech" };
  const plan = clipper.planTrim(profile, { firstSpeech: 1.2, lastSpeechStart: 58 }, 66, true);
  assert.deepEqual(plan, { trimStart: 0, why: "scorer clip: whole block kept" });
});

test("replay trim: normal first-speech trim is unchanged", () => {
  const plan = midRandom(() => clipper.planTrim({}, { firstSpeech: 12 }, 60, false));
  assert.equal(plan.trimStart, 4.5);
  assert.equal(plan.why, "first speech");
});

test("replay trim: a last-speech trim that would leave 8 s or less falls back to first speech", () => {
  // lastSpeech 13 with a 1 s lead -> trim 12 -> 8 s left of 20 (not over 8) -> first speech instead.
  const plan = midRandom(() => clipper.planTrim({ trimAnchor: "lastSpeech" }, { firstSpeech: 9, lastSpeechStart: 13 }, 20, false));
  assert.equal(plan.trimStart, 1.5);
  assert.match(plan.why, /^first speech \(last-speech trim would leave too little\)/);
  assert.ok(20 - plan.trimStart > 8);
});

test("replay trim: no trim at all when every trim would leave 8 s or less", () => {
  // first speech 9.5 with a 7.5 s lead -> trim 2 -> 8 s left of 10 -> no trim.
  const plan = midRandom(() => clipper.planTrim({}, { firstSpeech: 9.5 }, 10, false));
  assert.deepEqual(plan, { trimStart: 0, why: "no trim (any trim would leave too little)" });
  const plan2 = midRandom(() => clipper.planTrim({ trimAnchor: "lastSpeech" }, { firstSpeech: 9.5, lastSpeechStart: 9.8 }, 10, false));
  assert.equal(plan2.trimStart, 0);
});

test("editor: a 7 s short is held in QC-hold, never put in the queue", async () => {
  const work = sb.write(sb.at("work", "seven second short.mp4"));
  const meta = { filePath: sb.makeSource("Replay 2026-12-15 11-00-00"), filename: "Replay 2026-12-15 11-00-00" };
  await sb.captureLogs(() => clipper.enqueue(work, "seven second short", meta, "", { hold: { code: "too-short", reason: qc.shortLengthProblem(7) }, durationSec: 7 }));
  const held = sb.at("out", "channel-1", "QC-hold", "seven second short.json");
  assert.ok(fs.existsSync(held.replace(/\.json$/, ".mp4")), "video is in QC-hold");
  const sc = sb.readJsonFile(held);
  assert.equal(sc.qc.code, "too-short");
  assert.equal(sc.qc.fixable, false);
  assert.equal(sc.durationSec, 7);
  const queued = [];
  for (const dir of fs.readdirSync(sb.at("out", "channel-1"))) {
    const q = sb.at("out", "channel-1", dir, "upload-queue");
    if (fs.existsSync(q)) queued.push(...fs.readdirSync(q));
  }
  assert.deepEqual(queued.filter(f => f.startsWith("seven second short")), []);
  assert.ok(fs.existsSync(meta.filePath), "raw source kept");
});

test("editor: a 9 s short goes to its brand's queue with its length stamped", async () => {
  const work = sb.write(sb.at("work", "nine second short.mp4"));
  const meta = { filePath: sb.makeSource("Replay 2026-12-15 11-05-00"), filename: "Replay 2026-12-15 11-05-00" };
  await sb.captureLogs(() => clipper.enqueue(work, "nine second short", meta, "", { durationSec: 9 }));
  const found = [];
  for (const dir of fs.readdirSync(sb.at("out", "channel-1"))) {
    const p = sb.at("out", "channel-1", dir, "upload-queue", "nine second short.json");
    if (fs.existsSync(p)) found.push(p);
  }
  assert.equal(found.length, 1, "queued exactly once");
  const sc = sb.readJsonFile(found[0]);
  assert.equal(sc.durationSec, 9);
  assert.equal(sc.qc, undefined);
  assert.ok(fs.existsSync(meta.filePath), "raw source kept until the clip is posted everywhere");
});

test("poster gate: a queued short of 7 s (stamped) is held as too short", () => {
  const f = qc.gate(shortSidecar({ durationSec: 7 }), { videoPath: sb.at("q", "a.mp4"), kind: "short" });
  assert.equal(f.code, "too-short");
  assert.equal(f.fixable, false);
});

test("poster gate: a queued short of 9 s passes the length check", () => {
  const f = qc.gate(shortSidecar({ durationSec: 9 }), { videoPath: sb.at("q", "b.mp4"), kind: "short" });
  assert.notEqual(f?.code, "too-short");   // next in line is the voice check (pending here)
});

test("poster gate: an old short with no stamped length is measured with ffprobe", () => {
  const v7 = sb.write(sb.at("q", "old seven.mp4")), v9 = sb.write(sb.at("q", "old nine.mp4"));
  sb.setDuration(v7, 7.5);
  sb.setDuration(v9, 9.2);
  assert.equal(qc.gate(shortSidecar(), { videoPath: v7, kind: "short" })?.code, "too-short");
  assert.notEqual(qc.gate(shortSidecar(), { videoPath: v9, kind: "short" })?.code, "too-short");
});

test("poster gate: ffprobe failing doesn't stop posting (the editor already checked)", async () => {
  const v = sb.write(sb.at("q", "unmeasurable.mp4"));
  let f;
  const logs = await sb.captureLogs(() => { f = qc.gate(shortSidecar(), { videoPath: v, kind: "short" }); });
  assert.notEqual(f?.code, "too-short");
  assert.ok(logs.some(l => /could not measure/.test(l)));
});

test("poster gate: the length rule is for shorts only", () => {
  const f = qc.gate(shortSidecar({ durationSec: 7 }), { videoPath: sb.at("lf", "c.mp4"), kind: "longform" });
  assert.notEqual(f?.code, "too-short");
});
