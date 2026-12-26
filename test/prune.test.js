// Clean-up after posting: the processed video and its raw source are deleted ONLY once the clip is on
// every platform it is meant for with no errors. Waiting (account warming) keeps them; a platform error
// keeps them, is logged and goes in the daily digest. Run from the repo root: node --test test/
const sb = require("./helpers/sandbox");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs   = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const qc = require("../clipper/qc");
const pcloud = require("../clipper/pcloud");
const poster = require("../uploader/poster");
after(sb.cleanup);

const queueDir  = sb.at("out", "channel-1", "brand-a", "upload-queue");
const postedDir = sb.at("out", "channel-1", "_posted");
const exists = p => fs.existsSync(p);
let n = 0;
// A clip that just finished its upload pass, sitting in the queue, with its raw source on disk.
function freshPosted(extra) {
  const name = `clip ${++n}`;
  const src = sb.makeSource(`Replay 2026-12-15 12-00-${String(n).padStart(2, "0")}`);
  const clip = sb.makeClip(queueDir, name, sb.postedSidecar(src, { title: name, ...extra }));
  return { ...clip, src, name, posted: path.join(postedDir, name + ".mp4") };
}
const archive = c => sb.captureLogs(() => qc.archivePosted(c));

test("on YouTube and every social account it was meant for: video, thumbnail and source are deleted", async () => {
  const c = freshPosted({ socialTargets: ["tiktok-main"], social: { "tiktok-main": { status: "success" } } });
  await archive(c);
  assert.equal(exists(c.posted), false, "video deleted");
  assert.equal(exists(c.posted.replace(/\.mp4$/, ".thumb.jpg")), false, "thumbnail deleted");
  assert.equal(exists(c.src), false, "raw source recycled");
  assert.equal(exists(c.src.replace(/\.mp4$/, ".srt")), false, ".srt recycled");
  assert.ok(sb.recycled.includes(path.resolve(c.src)), "source went through the Recycle Bin, not a hard delete");
  assert.ok(exists(c.posted.replace(/\.mp4$/, ".json")), "the sidecar stays as the record");
});

test("YouTube only (no social accounts for the brand, or social dry run): deleted once YouTube has it", async () => {
  const c = freshPosted({ socialTargets: [] });
  await archive(c);
  assert.equal(exists(c.posted), false);
  assert.equal(exists(c.src), false);
});

test("waiting for an account that hasn't taken it yet (warming): video and source are kept", async () => {
  const c = freshPosted({ socialTargets: ["tiktok-main"], social: {} });
  const logs = await archive(c);
  assert.ok(exists(c.posted), "video kept in _posted");
  assert.ok(exists(c.src), "source kept");
  assert.ok(logs.some(l => /kept .* not on tiktok-main yet/.test(l)));
  // The 15-minute sweep leaves it while it waits ...
  assert.equal(qc.sweepPosted(), 0);
  assert.ok(exists(c.posted));
  // ... and deletes it once the account has it.
  const json = c.posted.replace(/\.mp4$/, ".json");
  const sc = sb.readJsonFile(json);
  sc.social = { "tiktok-main": { status: "success" } };
  sb.writeJsonFile(json, sc);
  await sb.captureLogs(() => assert.equal(qc.sweepPosted(), 1));
  assert.equal(exists(c.posted), false);
  assert.equal(exists(c.src), false);
});

test("TikTok error: video and source are kept, the error is logged and goes in the daily digest", async () => {
  const c = freshPosted({ socialTargets: ["tiktok-main"], social: { "tiktok-main": { status: "failed", error: "video shorter than the platform minimum" } } });
  const logs = await archive(c);
  assert.ok(exists(c.posted), "video kept");
  assert.ok(exists(c.src), "source kept");
  assert.ok(logs.some(l => l.startsWith("warn:") && /KEPT .*platform error - tiktok-main: video shorter/.test(l)), "warning logged");
  const digest = sb.readJsonFile(sb.stateFile("uploader", "qc-digest.json"));
  assert.ok(digest.some(e => e.event === "kept" && e.title === c.name && /tiktok-main: video shorter/.test(e.reason)), "in the digest");
  await sb.captureLogs(() => qc.sweepPosted());
  assert.ok(exists(c.posted), "the sweep doesn't delete it either");
});

test("YouTube error: the clip stays in the queue for its next try, nothing deleted", async () => {
  const src = sb.makeSource("Replay 2026-12-15 13-00-00");
  const sc = sb.postedSidecar(src, { title: "youtube failed" });
  sc.uploads.youtube = { status: "failed", attempts: 1, lastError: "backend error", videoId: null };
  const c = sb.makeClip(queueDir, "youtube failed", sc);
  assert.equal(poster.isClipComplete(sc), false, "not complete: the lane retries it");
  assert.ok(poster.getPendingClips(queueDir).some(p => p.videoPath === c.videoPath), "still pending in the queue");
  assert.equal(qc.postStatus(sc).done, false);
  assert.equal(qc.prunePosted(c.videoPath, sc), false);
  await sb.captureLogs(() => qc.sweepPosted());
  assert.ok(exists(c.videoPath));
  assert.ok(exists(src));
});

test("a stub or missing YouTube id never counts as posted", () => {
  const sc = sb.postedSidecar(sb.at("watch", "none.mp4"));
  sc.uploads.youtube.videoId = "stub-123";
  assert.equal(qc.postStatus(sc).done, false);
  sc.uploads.youtube.videoId = null;
  assert.equal(qc.postStatus(sc).done, false);
});

test("never deletes a video outside the output folders", async () => {
  const src = sb.makeSource("Replay 2026-12-15 14-00-00");
  const c = sb.makeClip(sb.at("elsewhere"), "outside", sb.postedSidecar(src, { socialTargets: [] }));
  assert.equal(qc.postStatus(c.sidecar).done, true);
  assert.equal(qc.prunePosted(c.videoPath, c.sidecar), false);
  assert.ok(exists(c.videoPath));
  assert.ok(exists(src));
});

test("long-form: the cut and its source VOD are deleted once YouTube has it", async () => {
  const vod = sb.write(sb.at("HorizontalCaptures", "2026-12-15 01-00-00.mp4"));
  const cut = sb.makeClip(sb.at("longform", "channel-1", "brand-a"), "long video", sb.postedSidecar(vod, { kind: "longform" }));
  await sb.captureLogs(() => assert.equal(qc.prunePosted(cut.videoPath, cut.sidecar), true));
  assert.equal(exists(cut.videoPath), false);
  assert.equal(exists(vod), false);
});

test("the old early raw delete (pcloud.recycleRaws) can't delete a source before it posts", () => {
  const src = sb.makeSource("Replay 2026-12-15 15-00-00");
  const q = sb.at("pcloud", "shorts", "channel-1", "brand-a", "upload-queue");
  const c = sb.makeClip(q, "on pcloud", { title: "on pcloud", source: { filePath: src, filename: path.basename(src, ".mp4") }, routing: { channel: "channel-1", brand: "brand-a" }, uploads: {} });
  sb.config.pcloud.recycleRaws = true;
  try { assert.equal(pcloud.afterPlaced({ path: c.videoPath, final: true }), 0); }
  finally { sb.config.pcloud.recycleRaws = false; }
  assert.ok(exists(src), "raw kept until the clip is on every platform");
});

// Child processes: the sandbox is preloaded with -r, so they use the same temp folder.
function runChild(args, env = {}) {
  return execFileSync(process.execPath, ["-r", path.join(__dirname, "helpers", "sandbox.js"), ...args],
    { cwd: sb.REPO, env: { ...process.env, CLIPPER_TEST_ROOT: sb.ROOT, ...env }, encoding: "utf8" });
}

test("node qc.js posted is a dry run: lists what it would delete and keep, deletes nothing", () => {
  const done = sb.makeClip(postedDir, "dry done", sb.postedSidecar(sb.makeSource("Replay 2026-12-15 16-00-00"), { title: "dry done", socialTargets: [] }));
  const wait = sb.makeClip(postedDir, "dry waiting", sb.postedSidecar(sb.makeSource("Replay 2026-12-15 16-00-30"), { title: "dry waiting", socialTargets: ["tiktok-main"] }));
  const out = runChild([path.join("clipper", "qc.js"), "posted"]);
  assert.match(out, /WOULD DELETE "dry done"/);
  assert.match(out, /KEEP "dry waiting" - not on tiktok-main yet/);
  assert.match(out, /Nothing deleted\./);
  for (const p of [done.videoPath, wait.videoPath, done.sidecar.source.filePath, wait.sidecar.source.filePath]) assert.ok(exists(p), `still there: ${p}`);
});

test("pruneAfterPost: false turns deleting off", () => {
  const src = sb.makeSource("Replay 2026-12-15 17-00-00");
  const c = sb.makeClip(queueDir, "prune off", sb.postedSidecar(src, { title: "prune off", socialTargets: [] }));
  const script = 'const qc = require("./clipper/qc"); qc.archivePosted(JSON.parse(process.env.CLIP)); console.log("swept", qc.sweepPosted());';
  const out = runChild(["-e", script], { CLIPPER_TEST_PRUNE_OFF: "1", CLIP: JSON.stringify(c) });
  assert.match(out, /swept 0/);
  assert.ok(exists(path.join(postedDir, "prune off.mp4")), "video kept");
  assert.ok(exists(src), "source kept");
});
