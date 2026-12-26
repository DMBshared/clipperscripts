// Holds: a clip that fails a gate goes to _review and stays there; a failed upload is retried the next day;
// only a file on the approved list may post after failing the voice check.
const sb = require("./helpers/sandbox");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs   = require("fs");
const path = require("path");

const qc = require("../clipper/qc");
const voicecheck = require("../uploader/voicecheck");
const monitor = require("../clipper/monitor");
after(sb.cleanup);

const queueDir = sb.at("out", "channel-1", "brand-a", "upload-queue");
const sidecar = (name, extra = {}) => ({
  title: name, durationSec: 30, source: { filePath: "", filename: `source of ${name}` },
  routing: { channel: "channel-1", brand: "brand-a", platforms: ["youtube"], destinations: [] },
  uploads: { youtube: { status: "pending", attempts: 0, lastError: null, videoId: null } }, ...extra,
});
const heard = videoPath => ({ pass: false, max: 0.4, run: 3, hits: [[1, 0.4]], rule: voicecheck.RULE, sig: String(fs.statSync(videoPath).size) });

test("a held short goes to <channel>/_review with its thumbnail, tagged for review", () => {
  const c = sb.makeClip(queueDir, "held short", sidecar("held short"));
  const dest = qc.holdClip({ ...c, kind: "short" }, { code: "voice", reason: "real voice heard" });
  assert.equal(dest, sb.at("out", "channel-1", "_review", "held short.mp4"));
  assert.ok(fs.existsSync(dest) && fs.existsSync(dest.replace(/\.mp4$/, ".thumb.jpg")));
  assert.ok(!fs.existsSync(c.videoPath) && !fs.existsSync(c.metaPath));
  const sc = sb.readJsonFile(dest.replace(/\.mp4$/, ".json"));
  assert.equal(sc.qc.review, true);
  assert.equal(sc.qc.fixable, false);
});

test("a held long-form goes to <longform>/<channel>/_review", () => {
  const c = sb.makeClip(sb.at("longform", "channel-1", "brand-a"), "held long", sidecar("held long"));
  assert.equal(qc.holdClip({ ...c, kind: "longform" }, { code: "voice", reason: "x" }), sb.at("longform", "channel-1", "_review", "held long.mp4"));
});

test("the sweep moves editor holds from QC-hold to _review, by kind", () => {
  const hold = sb.at("out", "channel-1", "QC-hold");
  sb.makeClip(hold, "parked short", sidecar("parked short", { qc: { held: true, kind: "short", fixable: true } }));
  sb.makeClip(hold, "parked long", sidecar("parked long", { qc: { held: true, kind: "longform" } }));
  assert.equal(qc.sweepQcHoldToReview(), 2);
  assert.ok(fs.existsSync(sb.at("out", "channel-1", "_review", "parked short.mp4")));
  assert.ok(fs.existsSync(sb.at("longform", "channel-1", "_review", "parked long.mp4")));
  assert.equal(sb.readJsonFile(sb.at("out", "channel-1", "_review", "parked short.json")).qc.fixable, false);
  assert.deepEqual(fs.readdirSync(hold), []);
  assert.equal(qc.sweepQcHoldToReview(), 0);
});

test("all uploads failed: attempts reset, skipped until the next day, then gated as normal", () => {
  const sc = sidecar("upload failed", { uploads: { youtube: { status: "failed", attempts: 3, lastError: "x", videoId: null } } });
  const c = sb.makeClip(queueDir, "upload failed", sc);
  qc.deferUpload(c);
  const saved = sb.readJsonFile(c.metaPath);
  assert.equal(saved.uploads.youtube.status, "pending");
  assert.equal(saved.uploads.youtube.attempts, 0);
  assert.ok(Date.parse(saved.retryAfter) > Date.now());
  const f = qc.gate(saved, { videoPath: c.videoPath, kind: "short" });
  assert.equal(f.code, "retry-later");
  assert.equal(f.skip, true);
  saved.retryAfter = new Date(Date.now() - 1000).toISOString();
  assert.notEqual(qc.gate(saved, { videoPath: c.videoPath, kind: "short" })?.code, "retry-later");
});

test("no YouTube token: skipped, not held", () => {
  const sc = sidecar("no token");
  sc.routing.destinations = [{ service: "youtube", channel: "no-such-channel" }];
  assert.equal(qc.gate(sc, { videoPath: "x.mp4", kind: "short" }).skip, true);
});

test("a voice fail posts only when source and exact size are on the approved list", () => {
  const c = sb.makeClip(queueDir, "approved", sidecar("approved"));
  c.sidecar.voiceCheck = heard(c.videoPath);
  const gate = () => qc.gate(c.sidecar, { videoPath: c.videoPath, kind: "short" });
  const list = path.join(sb.REPO, "uploader", "voice-approved.json");
  const read = fs.readFileSync, size = fs.statSync(c.videoPath).size;
  let body = null;
  fs.readFileSync = function (p) { if (path.resolve(String(p)) === list) { if (body == null) throw new Error("missing"); return body; } return read.apply(this, arguments); };
  try {
    assert.equal(gate().code, "voice", "no list");
    body = "not json";
    assert.equal(gate().code, "voice", "broken list");
    body = JSON.stringify([{ source: "source of approved", size: size + 1 }]);
    assert.equal(gate().code, "voice", "wrong size");
    body = JSON.stringify([{ source: "Source of Approved", size }]);
    assert.equal(gate(), null, "approved");
    Object.assign(c.sidecar.voiceCheck, { error: "failed", errors: 3 });
    assert.equal(gate()?.code, "voice", "an errored check is never let through");
  } finally { fs.readFileSync = read; }
});

test("dashboard counts posted shorts from their records after the videos are deleted", () => {
  sb.writeJsonFile(sb.at("out", "channel-1", "_posted", "gone.json"), sb.postedSidecar(sb.at("watch", "gone.mp4"), { title: "gone" }));
  const lane = monitor.aggregate().shortform.find(l => l.channel === "channel-1");
  assert.equal(lane.postedCount, 1);
  assert.equal(lane.posted[0].title, "gone");
});
