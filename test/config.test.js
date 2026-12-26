// The channel list in config.json is open-ended: any number of channels, any topic, any id.
const sb = require("./helpers/sandbox");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const { expand } = require("../clipper/config");
const { capFor } = require("../clipper/highlights");
const { buildDescription } = require("../clipper/titles");
after(sb.cleanup);

const acct = n => ({ accounts: [n] });

test("ten channels work as well as one, with no fixed names", () => {
  const channels = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`channel-${i + 1}`, acct(`Account ${i + 1}`)]));
  const c = expand({ channels: { ...channels, cooking: acct("Kitchen") } });
  assert.equal(Object.keys(c.channels).length, 11);
  assert.equal(c.brands["Account 10"].channel, "channel-10");
  assert.equal(c.brands.Kitchen.destinations[0].login, "Kitchen");
  assert.match(c.channels.cooking.outputDir, /shorts\/cooking$/);
  assert.equal(c.activeProfile, "channel-1");
});

test("an almost empty channel gets working defaults", () => {
  const c = expand({ channels: { "channel-1": acct("A") } });
  assert.deepEqual(c.profiles["channel-1"], { channel: "channel-1", musicBed: false, gapCompress: true, subtitles: true, bleep: true, trimAnchor: "first" });
  assert.equal(c.channels["channel-1"].longform.edit, "tight");
  assert.equal(c.ffprobePath, "ffprobe");
});

test("several accounts on one channel: own settings, only the later ones link back", () => {
  const c = expand({ channels: { "channel-1": { accounts: ["Main", { name: "Second", dailyMax: 2, highlightReel: true }] } } });
  assert.deepEqual(c.brands.Second.overrides, { dailyMax: 2 });
  assert.equal(c.brands.Second.highlightReel, true);
  assert.equal(c.descriptions["channel-1"].mainBrand, "Main");
});

test("placeholders never reach a post or a prompt", () => {
  const c = expand({ channels: { "channel-1": { accounts: ["(your channel 1 name here)"], about: "(what channel 1 is about here)",
    description: { mainHashtag: "#(your channel 1 hashtag here)", lines: ["(your channel 1 description line here)"], takedownUrl: "" } } } });
  assert.equal(c.channels["channel-1"].about, "");
  assert.deepEqual([c.descriptions["channel-1"].hub, c.descriptions["channel-1"].captions, c.descriptions["channel-1"].linkBack], ["", [], ""]);
  assert.equal(buildDescription("channel-1", null, "Lead line"), "Lead line");
  assert.doesNotMatch(JSON.stringify(capFor("channel-1")), /here\)/);
});

test("clear errors for a bad id, a repeated account, a wrong option, no channels", () => {
  assert.throws(() => expand({ channels: { "My Channel": acct("A") } }), /lowercase/);
  assert.throws(() => expand({ channels: { a: acct("A"), b: acct("A") } }), /listed twice/);
  assert.throws(() => expand({ channels: { a: { ...acct("A"), longform: { edit: "fast" } } } }), /tight/);
  assert.throws(() => expand({ channels: {} }), /at least one channel/);
});

test("~ is the user folder", () => {
  assert.equal(expand({ channels: { a: acct("A") }, watchPaths: ["~/Videos/x"] }).watchPaths[0], os.homedir().replace(/\\/g, "/") + "/Videos/x");
});

test("the scoring prompts follow the channel's own topic", () => {
  sb.config.channels["channel-2"].about = "restoring old furniture";
  sb.config.channels["channel-2"].lookFor = "satisfying before and after moments";
  const cap = capFor("channel-2");
  assert.equal(cap.canGate, true);
  assert.match(cap.GATE_SYSTEM, /restoring old furniture/);
  assert.match(cap.SYSTEM, /satisfying before and after moments/);
  sb.config.channels["channel-2"].about = "";
  assert.equal(capFor("channel-2").canGate, false, "no topic given: nothing is cut for being off topic");
});
