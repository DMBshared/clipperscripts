// Shorts from long VODs with clips.scoreTwice: the higher of the main and clippable scores counts, and a VOD always
// gives at least 5. Run from the repo root: node --test test/
const sb = require("./helpers/sandbox");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { chooseClips } = require("../clipper/highlights");
after(sb.cleanup);

const block = (i, mainScore, clipScore, words) => ({ i, from: i * 60, to: i * 60 + 60, segs: [[i * 60, i * 60 + 60]], len: 60, gate: "cut", score: 0,
  text: Array(words).fill("word").join(" "), mainScore, mainWhy: "main", clipScore, clipWhy: "clip" });
const ids = picks => picks.map(b => b.i);

test("the higher score counts, either way round, and there is no maximum", () => {
  const picks = chooseClips([block(1, 85, 10, 80), block(2, 3, 85, 80), block(3, 75, 75, 60), block(4, 80, 0, 90), block(5, 0, 78, 70), block(6, 76, 2, 70), block(7, 74, 74, 200)]);
  assert.deepEqual(ids(picks), [1, 2, 3, 4, 5, 6]);
  assert.equal(picks[0].scoredAs, "main");
  assert.equal(picks[1].scoredAs, "clippable");
  assert.equal(picks[1].why, "clip");
  assert.ok(picks.every(b => !b.topUp));
});

test("a high score on a near-silent block is not a pick when there are enough others", () => {
  const many = [1, 2, 3, 4, 5].map(i => block(i, 0, 80, 60));
  assert.deepEqual(ids(chooseClips([...many, block(6, 0, 95, 18)])), [1, 2, 3, 4, 5]);
});

test("never fewer than 5: 60+ with enough words, then 60+ with fewer words, then the best of the rest", () => {
  const picks = chooseClips([block(1, 0, 85, 66), block(2, 0, 62, 70), block(3, 65, 20, 49), block(4, 0, 90, 6), block(5, 55, 0, 120), block(6, 10, 8, 100)]);
  assert.deepEqual(ids(picks), [1, 2, 3, 4, 5]);
  assert.deepEqual(picks.map(b => b.topUp), [undefined, "60+", "60+, under 60 words", "60+, under 60 words", "below 60"]);
});

test("a VOD with fewer than 5 blocks gives every block; the input blocks are not changed", () => {
  const blocks = [block(1, 5, 4, 10), block(2, 70, 4, 100)], before = JSON.stringify(blocks);
  assert.deepEqual(ids(chooseClips(blocks)), [1, 2]);
  assert.equal(JSON.stringify(blocks), before);
});
