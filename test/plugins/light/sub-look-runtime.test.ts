import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext, type Origin } from "../../../src/plugins/light/commands/registry.js";
import { LiveSnapshotFile } from "../../../src/plugins/light/data/live-snapshot.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { ease } from "../../../src/plugins/light/engine/player.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { type LookSchema, SnapshotSchema } from "../../../src/plugins/light/show/model.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";

const fixed = (seconds: number) => ({ mode: "fixed" as const, seconds });
const ownTempo = (bpm: number) => ({ mode: "fixed" as const, bpm });
const relative = (multiplier: number) => ({ mode: "relative" as const, multiplier });
const inherited = { mode: "parent" as const };
const levels = [16, 32, 48, 64, 80, 96, 112, 128];
const steps = levels.map((level) => [`#${level.toString(16).padStart(2, "0")}0000`]);
type LookInput = z.input<typeof LookSchema>;

function rig(dir: string) {
  const venue = new Venue(new FolderStore(join(dir, "venue")), [fileURLToPath(new URL("../../fixtures/", import.meta.url))]);
  const clock = { now: 0, beats: 0, bpm: 120 };
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => clock }, () => clock.now);
  for (const [i, id] of ["one", "two", "three"].entries()) {
    venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 + 3 * i });
    venue.canvases.put({ id, name: id, cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: id, head: -1 }] }] });
  }
  const look = (id: string, patch: Partial<LookInput> = {}) => show.looks.put({ id, name: id, canvas: "one", technique: { kind: "aucune" }, ...patch });
  const parent = (id: string, subLooks: NonNullable<LookInput["subLooks"]>, patch: Partial<LookInput> = {}) => look(id, { ...patch, subLooks });
  const dmx = () => {
    const buf = new Uint8Array(512);
    show.render([buf]);
    return buf;
  };
  const advance = (ms: number, bpm = clock.bpm) => {
    clock.now += ms;
    clock.bpm = bpm;
    clock.beats += ms * bpm / 60_000;
    return dmx();
  };
  const sequence = (id: string, patch: Partial<LookInput> = {}) => look(id, { technique: { kind: "pas", steps }, ...patch });
  const solid = (id: string, canvas = "one") => look(id, { canvas, technique: { kind: "plat", color: "#ff0000" } });
  return { show, venue, look, parent, sequence, solid, dmx, advance };
}

describe("shared sub-look playback", () => {
  let dir: string;
  let t: ReturnType<typeof rig>;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "light-sub-look-")); t = rig(dir); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("samples the three independent fade envelopes on the children's own fixtures", () => {
    const { show, parent, solid, advance, dmx } = t;
    const ids = ["one", "two", "three"];
    for (const id of ids) solid(id, id);
    parent("parent", [{ look: "one", entryFade: fixed(1), exitFade: fixed(2) }, ...["two", "three"].map((look) => ({ look, entryFade: inherited, exitFade: inherited }))], { timing: { entryFade: 2, exitFade: 3 } });
    const launched = show.go("parent");
    expect(launched.subLooks).to.deep.equal({ started: ids, skipped: [] });
    expect([dmx()[0], dmx()[3], dmx()[6]]).to.deep.equal([0, 0, 0]);
    for (let ms = 50; ms <= 2000; ms += 50) {
      const bytes = advance(50);
      expect(bytes[0]).to.be.closeTo(255 * ease(Math.min(1, ms / 1000)), 1);
      for (const off of [3, 6]) expect(bytes[off]).to.be.closeTo(255 * ease(ms / 2000), 1);
    }
    show.stop("parent");
    expect(show.activeLooks()).to.be.empty;
    for (let ms = 50; ms <= 3000; ms += 50) {
      const bytes = advance(50);
      expect(bytes[0]).to.be.closeTo(255 * (1 - ease(Math.min(1, ms / 2000))), 1);
      for (const off of [3, 6]) expect(bytes[off]).to.be.closeTo(255 * (1 - ease(ms / 3000)), 1);
    }
  });

  it("changes clock at the same phase, names the conflicting winner, falls back to the last remaining parent's clock and exit", () => {
    const { show, parent, sequence, advance, dmx } = t;
    sequence("sequence");
    parent("a", [{ look: "sequence", tempo: relative(2), exitFade: fixed(2) }], { name: "First" });
    parent("b", [{ look: "sequence", tempo: ownTempo(60), exitFade: fixed(0) }], { name: "Second" });
    show.go("a");
    expect(advance(375)[0]).to.equal(32); // 1.5 local beats
    const result = show.go("b");
    expect(result.subLooks?.started).to.deep.equal([]);
    expect(result.warnings?.[0]).to.include("First").and.include("Second").and.include("sequence");
    expect(show.heldBy("sequence")).to.deep.equal(["a", "b"]);
    expect(dmx()[0]).to.equal(32);
    expect(advance(510, 240)[0]).to.equal(48); // fixed 60 BPM, despite a faster desk
    show.stop("b");
    expect(show.collision("sequence")).to.equal(undefined);
    expect(dmx()[0]).to.equal(48);
    expect(advance(126)[0]).to.equal(64); // the remaining parent follows the new 240 BPM, twice as fast
    show.stop("a");
    expect(show.activeLooks()).to.be.empty;
    expect(advance(1000)[0]).to.be.closeTo(32, 1); // 8 beats later, half the last parent's exit
  });

  it("adopts before an exclusive switch, keeps moving when parked, and restarts on an explicit new launch", () => {
    const { show, parent, sequence, advance, dmx } = t;
    sequence("sequence");
    parent("a", [{ look: "sequence" }]);
    parent("b", [{ look: "sequence", restart: "restart" }]);
    show.groups.put({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    expect(advance(1150)[0]).to.equal(48);
    expect(show.go("b")).to.deep.equal({ started: true, released: ["a"], subLooks: { started: [], skipped: [] } });
    expect(dmx()[0]).to.equal(48);
    show.stop("b");
    expect(advance(500)[0]).to.equal(0);
    show.go("a");
    expect(dmx()[0]).to.equal(64); // elapsed off stage too
    show.stop("a");
    show.go("b");
    expect(dmx()[0]).to.equal(16);
    show.stopAll();
    show.go("a");
    expect(dmx()[0]).to.equal(16);
  });

  it("falls back to the direct child's own clock, honours manual stop, and forgets failed or deleted links", () => {
    const { show, parent, sequence, advance, dmx } = t;
    sequence("sequence");
    parent("a", [{ look: "sequence", tempo: ownTempo(60) }]);
    show.go("a");
    show.go("sequence");
    expect(advance(1200)[0]).to.equal(32);
    show.stop("a");
    expect(show.activeLooks()).to.deep.equal(["sequence"]);
    expect(advance(450)[0]).to.equal(48); // back to desk BPM without jumping
    show.go("a");
    show.stop("sequence");
    expect(show.heldBy("sequence")).to.be.empty;
    expect(show.activeLooks()).to.deep.equal(["a"]);
    show.stop("a");
    show.go("a");
    show.looks.delete("sequence"); // direct store deletion, as in a proposal take-back
    expect(dmx()[0]).to.equal(0);
    show.stop("a");
    expect(show.go("a").subLooks?.skipped.map((item) => item.id)).to.deep.equal(["sequence"]);
  });

  it("updates inherited settings down a shared tree, keeps second-based steps fixed and saves only roots", () => {
    const { show, parent, sequence, advance, dmx } = t;
    sequence("beats");
    sequence("seconds", { canvas: "two", timing: { every: { seconds: 1 } } });
    parent("middle", [{ look: "beats", tempo: relative(0.5) }, { look: "seconds", tempo: relative(8) }]);
    parent("outer", [{ look: "middle", tempo: ownTempo(240) }]);
    parent("winner", [{ look: "middle", tempo: ownTempo(60) }]);
    show.go("outer");
    expect(advance(750)[0]).to.equal(32); // 240 × 0.5 = 120 BPM
    show.go("winner");
    let bytes = advance(1050);
    expect([bytes[0], bytes[3]]).to.deep.equal([48, 32]); // 1.5 + 0.525 beats, 1.8 wall-clock seconds
    show.stop("winner");
    expect(advance(500)[0]).to.equal(64);
    show.go("seconds"); // independent of the root that also holds it
    const snap = SnapshotSchema.parse({ id: "saved", name: "Saved", ...show.captureSnapshot(false) });
    expect(snap.looks).to.deep.equal(["outer", "seconds"]);
    show.applySnapshot(snap);
    expect(show.heldBy("beats")).to.deep.equal(["middle"]);
    show.stop("outer");
    bytes = dmx();
    expect([show.activeLooks(), bytes[0], bytes[3]]).to.deep.equal([["seconds"], 0, 16]);
  });

  it("reconciles running edits, root deletion, and a failed reconstruction without orphaning children", () => {
    const { show, parent, solid, look } = t;
    solid("old");
    solid("new");
    parent("middle", [{ look: "old" }]);
    parent("outer", [{ look: "middle" }]);
    parent("keep", [{ look: "old" }]);
    show.go("outer");
    show.go("keep");
    parent("middle", [{ look: "new" }]);
    expect(show.heldBy("old")).to.deep.equal(["keep"]);
    expect(show.heldBy("new")).to.deep.equal(["middle"]);
    expect(show.captureRoots().looks).to.deep.equal(["outer", "keep"]);
    look("middle", { canvas: "gone", subLooks: [{ look: "new" }] });
    expect(show.activeLooks()).to.have.members(["keep", "outer", "old"]);
    show.looks.delete("keep");
    expect(show.activeLooks()).to.deep.equal(["outer"]);
  });

  it("uses roots for playback faders, preserves who started each one across restore and lets a manually pinned child survive", () => {
    const { show, parent, solid } = t;
    solid("child");
    parent("parent", [{ look: "child" }]);
    const group = (level: number) => {
      show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level }, presets: { included: ["parent"] } });
      show.syncPlayback("fader");
    };
    group(1);
    show.go("child");
    const snap = SnapshotSchema.parse({ id: "saved", name: "Saved", ...show.captureSnapshot(false) });
    expect(snap.looks).to.deep.equal(["parent", "child"]);
    expect(snap.playbackHolds?.parent).to.deep.equal({ groups: ["fader"], direct: false });
    show.applySnapshot(snap);
    group(0);
    expect(show.activeLooks()).to.deep.equal(["child"]);
    group(1);
    show.go("parent");
    group(0);
    expect(show.activeLooks()).to.have.members(["parent", "child"]);
  });

  it("skips unbuildable, automatic-only refusals, cycles and excessive nesting while the good siblings play", () => {
    const { show, look, parent } = t;
    look("human", { manualOnly: true });
    look("bad", { canvas: "missing" });
    look("good");
    parent("third", [{ look: "good" }]);
    parent("second", [{ look: "third" }]);
    parent("first", [{ look: "second" }, { look: "root" }]);
    parent("root", ["first", "human", "bad", "missing", "good"].map((id) => ({ look: id })));
    const result = show.go("root", { origin: "mcp" });
    expect(result.subLooks?.skipped.map((item) => item.id)).to.have.members(["good", "root", "human", "bad", "missing"]);
    expect(show.heldBy("good")).to.deep.equal(["root"]);
    for (const id of ["human", "bad", "missing"]) expect(show.heldBy(id)).to.be.empty;
    show.stop("root");
    expect(show.activeLooks()).to.be.empty;
  });

  it("retimes a partly risen child without changing its current level, then exits from the sampled weight", () => {
    const { show, parent, solid, advance, dmx } = t;
    solid("light");
    parent("a", [{ look: "light", entryFade: fixed(2), exitFade: fixed(1) }]);
    parent("b", [{ look: "light", entryFade: fixed(4), exitFade: fixed(2) }]);
    show.go("a");
    expect(advance(500)[0]).to.be.closeTo(255 * ease(0.25), 1);
    show.go("b");
    expect(dmx()[0]).to.be.closeTo(255 * ease(0.25), 1);
    expect(advance(500)[0]).to.be.closeTo(255 * ease(0.375), 1);
    show.stop("b");
    expect(dmx()[0]).to.be.closeTo(255 * ease(0.375), 1);
    const half = advance(250)[0]!;
    expect(half).to.be.closeTo(128, 1);
    show.stop("a");
    expect(dmx()[0]).to.equal(half);
    for (let ms = 25; ms <= 1000; ms += 25) expect(advance(25)[0]).to.be.closeTo(127.5 * (1 - ease(ms / 1000)), 1);
  });

  it("preserves automatic white on a tracked RGBW fixture across a rapid exclusive handoff and the linked exit", () => {
    const { venue, show, look, parent, advance, dmx } = t;
    venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 21,
      overrides: { tracks: { enabled: true, fade: ["Dimmer", "Red 1", "Green 1", "Blue 1", "White 1"] } } });
    venue.canvases.put({ id: "zone", name: "Zone", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "wash", head: 0 }] }] });
    look("white", { canvas: "zone", technique: { kind: "plat", color: "#ffffff" }, autoWhite: true });
    const link = { look: "white", entryFade: fixed(2), exitFade: fixed(2) };
    parent("a", [link]);
    parent("b", [link]);
    show.groups.put({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    const rgbw = (bytes: Uint8Array) => Array.from(bytes.slice(22, 26), (value) => Math.round(value * bytes[20]! / 255));
    expect(rgbw(advance(1000))).to.deep.equal([0, 0, 0, 128]);
    show.go("b");
    expect(rgbw(dmx())).to.deep.equal([0, 0, 0, 128]);
    show.go("a");
    expect(rgbw(advance(1000))).to.deep.equal([0, 0, 0, 255]);
    show.stop("a");
    expect(rgbw(advance(1000))).to.deep.equal([0, 0, 0, 128]);
  });

  it("keeps the shared movement ahead of both parents on its own head and leaves a manual axis alone", () => {
    const { venue, show, look, parent, advance, dmx } = t;
    for (const [i, id] of ["head-a", "head-b"].entries()) venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 21 + i * 10 });
    show.groups.put({ id: "both", name: "Both", members: { fixtures: ["head-a", "head-b"] } });
    show.groups.put({ id: "first", name: "First", members: { fixtures: ["head-a"] } });
    const move = { group: "both", shape: "fixe" as const, center: { pan: 0.2, tilt: 0.2 }, fade: { seconds: 0 } };
    look("motion", { move: { group: "first", shape: "cercle", every: { beats: 2 }, fade: { seconds: 0 } } });
    parent("a", [{ look: "motion", tempo: ownTempo(60) }], { move });
    parent("b", [{ look: "motion", tempo: ownTempo(120) }], { move: { ...move, center: { pan: 0.8, tilt: 0.8 } } });
    show.groups.put({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    dmx();
    const before = advance(420).slice(20, 24);
    show.go("b");
    expect(dmx().slice(20, 24)).to.deep.equal(before);
    for (const [id, owner] of [["head-a", "look:motion"], ["head-b", "look:b"]] as const) expect(show.motionStatus().get(id)?.pan.owner).to.equal(owner);
    show.setPosition(["head-a"], { tilt: 0.7 });
    advance(80);
    expect(show.motionStatus().get("head-a")?.tilt.layer).to.equal("manual");
    expect(show.motionStatus().get("head-a")?.pan.owner).to.equal("look:motion");
  });

  it("checks a newly authorised third-level edge even for an already active root and preserves the intermediate playhead", () => {
    const { show, look, sequence, parent, advance, dmx } = t;
    look("hand", { canvas: "two", manualOnly: true, technique: { kind: "plat", color: "#ff0000" } });
    sequence("c", { subLooks: [{ look: "hand" }] });
    parent("b", [{ look: "c" }]);
    parent("a", [{ look: "b" }]);
    parent("e", [{ look: "b" }]);
    show.go("a", { origin: "timeline" });
    const before = advance(750);
    expect([before[0], before[3]]).to.deep.equal([32, 0]);
    show.rules.put({ id: "limited", name: "Limited", level: "show", scope: { fixture: "two" }, target: { color: "red" }, max: 30, appliesTo: { roles: ["limited"] } });
    expect(() => show.go("a", { origin: "ui", role: "limited" })).to.throw("Limited");
    expect(show.activeLooks()).to.deep.equal(["a", "b", "c"]);
    expect(dmx()[0]).to.equal(32);
    show.go("e", { origin: "ui" });
    const after = dmx();
    expect([after[0], after[3]]).to.deep.equal([32, 255]);
    expect(advance(301)[0]).to.equal(48);
  });

  it("checks the child's real colour after a manual override releases, and rechecks live edits to a held child", () => {
    const { show, parent, look, solid, dmx } = t;
    look("child", { technique: { kind: "plat", color: "#100000" } });
    parent("parent", [{ look: "child" }]);
    show.rules.put({ id: "dim", name: "Dim", level: "show", scope: { fixture: "one" }, target: { color: "red" }, max: 30, appliesTo: { origins: ["mcp"] } });
    show.go("parent", { origin: "mcp" });
    expect(dmx()[0]).to.equal(16);
    solid("child"); // a live edit or history restoration cannot turn the held child up for this caller
    expect(show.activeLooks()).to.deep.equal(["parent"]);
    show.stop("parent");
    show.setColour(["one"], "#0000ff", 0);
    expect(() => show.go("parent", { origin: "mcp" })).to.throw("Dim");
    expect(show.manualColour("one")).to.equal("#0000ff");
    expect(show.activeLooks()).to.be.empty;
  });

  it("checks linked raw output with the caller's rules before any colour, playhead, fade or holder changes", () => {
    const { show, parent, sequence, look, advance, dmx } = t;
    sequence("shared");
    look("bright", { channels: { targets: [{ fixture: "two", offset: 0 }], steps: [[255]] } });
    parent("base", [{ look: "shared", tempo: relative(2) }]);
    parent("candidate", [{ look: "shared", tempo: ownTempo(60) }, { look: "bright" }]);
    show.go("base");
    const before = advance(400)[0];
    show.setColour(["three"], "#ff00ff", 0);
    show.rules.put({ id: "restricted", name: "Restricted", level: "show", scope: { fixture: "two" }, target: { color: "red" }, max: 64, appliesTo: { origins: ["mcp"] } });
    expect(() => show.go("candidate", { origin: "mcp" })).to.throw("Restricted");
    expect(show.activeLooks()).to.deep.equal(["base", "shared"]);
    expect(show.heldBy("shared")).to.deep.equal(["base"]);
    expect(dmx()[0]).to.equal(before);
    expect(advance(160)[0]).to.equal(48);
    expect(show.manualColour("three")).to.equal("#ff00ff");
    show.go("candidate", { origin: "ui" });
    expect(show.heldBy("bright")).to.deep.equal(["candidate"]);
  });
});

describe("sub-looks through the command registry", () => {
  let dataRoot: string;
  let plugin: LightPlugin;
  const make = () => {
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, os2l: { enabled: false }, midi: { active: "test", profiles: { test: { inputs: [], rtp: { enabled: false } } } } };
    return new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null, standby: true });
  };
  const run = (name: string, args: unknown = {}, origin: Origin = "ui") => plugin.commands.invoke(name, args, systemContext(origin));
  const put = (id: string, patch: Partial<LookInput> = {}) => run("look.put", { look: { id, name: id, canvas: "base", technique: { kind: "aucune" }, ...patch } });
  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), "light-sub-look-cmd-"));
    plugin = make();
    plugin.runtime.venue.canvases.put({ id: "base", name: "Base", cells: 1, render: [] });
  });
  afterEach(async () => { await plugin.stop(); rmSync(dataRoot, { recursive: true, force: true }); });

  it("reports skipped descendants and exposes the winning parent to another client reading list/get", async () => {
    await put("locked", { manualOnly: true });
    await put("shared");
    await put("older", { subLooks: [{ look: "shared", tempo: ownTempo(90) }, { look: "locked" }] });
    await put("newer", { subLooks: [{ look: "shared", tempo: relative(2) }] });
    const first = await run("look.go", { id: "older" }, "mcp");
    expect(first).to.have.nested.property("subLooks.skipped.0.id", "locked");
    const second = await run("look.go", { id: "newer" }, "midi");
    expect(second).to.have.nested.property("warnings.0").that.includes("newer").and.includes("older");
    const expected = { active: true, heldBy: ["older", "newer"] };
    expect(await run("look.get", { id: "shared" })).to.deep.include(expected);
    const list = await run("look.list") as { id: string; warnings?: string[] }[];
    expect(list.find((l) => l.id === "shared")).to.deep.include(expected).and.have.nested.property("warnings.0").that.includes("newer");
    await run("look.stop", { id: "newer" });
    expect(await run("look.get", { id: "shared" })).not.to.have.property("warnings");
  });

  it("carries the caller into a section, live AI touch-up, snapshot, playback fader and edit", async () => {
    await put("human", { manualOnly: true });
    await put("danger", { danger: true });
    await put("child");
    await put("parent", { subLooks: ["human", "danger", "child"].map((look) => ({ look })) });
    await run("song.put", { song: { id: "song", title: "Song", sections: [{ id: "part", name: "Part", look: "parent" }] } });
    await run("song.section.go", { song: "song", section: "part" }, "mcp");
    expect(plugin.runtime.activeLooks()).to.have.members(["parent", "danger", "child"]);
    await run("snapshot.save", { id: "snap", name: "Saved" });
    await run("look.stopall");
    await run("snapshot.recall", { id: "snap" }, "mcp");
    expect(plugin.runtime.activeLooks()).to.have.members(["parent", "danger", "child"]);
    await run("look.stopall");
    plugin.runtime.saveSettings({ liveAi: true });
    await run("live.adjust", { go: "parent" }, "mcp");
    expect(plugin.runtime.activeLooks()).to.have.members(["parent", "child"]);
    await put("parent", { subLooks: [{ look: "danger" }, { look: "human" }] });
    expect(plugin.runtime.activeLooks()).to.deep.equal(["parent"]);
    await run("look.stopall");
    await run("group.put", { group: { id: "play", name: "Play", playback: true, master: { level: 0, mute: false }, presets: { included: ["parent"] } } });
    await run("live.adjust", { dca: { id: "play", level: 0.2 } }, "mcp");
    expect(plugin.runtime.activeLooks()).to.deep.equal(["parent"]);
  });

  it("retries an eligible third-level descendant once without restarting its shared ancestors or an explicitly stopped sibling", async () => {
    await put("hand", { manualOnly: true });
    await put("stopped");
    await put("c", { subLooks: [{ look: "hand" }, { look: "stopped" }] });
    await put("b", { subLooks: [{ look: "c" }] });
    await put("a", { subLooks: [{ look: "b" }] });
    await put("e", { subLooks: [{ look: "b" }] });
    const first = await run("look.go", { id: "a" }, "timeline");
    expect(first).to.have.nested.property("subLooks.skipped.0.id", "hand");
    await run("look.stop", { id: "stopped" });
    const repeat = await run("look.go", { id: "a" }, "timeline");
    expect(repeat).to.have.property("subLooks").that.deep.equals({ started: [], skipped: [] });
    await run("snapshot.save", { id: "saved", name: "Saved" });
    await run("snapshot.recall", { id: "saved" });
    expect(plugin.runtime.activeLooks()).to.have.members(["a", "b", "c"]);
    const arrival = await run("look.go", { id: "e" });
    expect(arrival).to.have.property("subLooks").that.deep.equals({ started: ["hand"], skipped: [] });
    expect(plugin.runtime.heldBy("hand")).to.deep.equal(["c"]);
    expect(plugin.runtime.isActive("stopped")).to.equal(false);
    await run("look.stop", { id: "e" });
    expect(plugin.runtime.activeLooks()).to.have.members(["a", "b", "c"]);
  });

  it("retains restricted grandchildren only while an eligible direct root still owns their shared parent", async () => {
    await put("hand", { manualOnly: true });
    await put("danger", { danger: true });
    await put("middle", { subLooks: [{ look: "hand" }, { look: "danger" }] });
    await put("operator", { subLooks: [{ look: "middle" }] });
    await put("timeline", { subLooks: [{ look: "middle" }] });
    await put("adjust", { subLooks: [{ look: "middle" }] });
    await run("look.go", { id: "operator" });
    await run("look.go", { id: "timeline" }, "timeline");
    plugin.runtime.saveSettings({ liveAi: true });
    await run("live.adjust", { go: "adjust" }, "mcp");
    expect(plugin.runtime.activeLooks()).to.include.members(["hand", "danger"]);
    await run("snapshot.save", { id: "shared", name: "Shared" });
    await run("look.stopall");
    await run("snapshot.recall", { id: "shared" });
    await run("look.stop", { id: "operator" });
    expect(plugin.runtime.isActive("hand")).to.equal(false);
    expect(plugin.runtime.isActive("danger")).to.equal(true); // the timeline may still sustain it
    await run("look.stop", { id: "timeline" });
    expect(plugin.runtime.activeLooks()).to.have.members(["middle", "adjust"]);
    await run("look.go", { id: "operator" }); // an explicit, permitted launch can re-adopt them
    expect(plugin.runtime.activeLooks()).to.include.members(["hand", "danger"]);
    await run("look.go", { id: "hand" }); // a direct hand pin also survives the operator parent's departure
    await run("look.stop", { id: "operator" });
    expect(plugin.runtime.activeLooks()).to.have.members(["middle", "adjust", "hand"]);
    expect(plugin.runtime.heldBy("hand")).to.be.empty;
  });

  it("keeps suppressed links through manual snapshot recall, panic undo and automatic crash recovery", async () => {
    await put("human", { manualOnly: true });
    await put("stopped");
    await put("pin");
    await put("nested", { subLooks: [{ look: "human" }, { look: "stopped" }, { look: "pin" }] });
    await put("parent", { subLooks: [{ look: "nested" }] });
    await run("look.go", { id: "parent" }, "timeline");
    await run("look.stop", { id: "stopped" });
    await run("look.stop", { id: "pin" });
    await run("look.go", { id: "pin" });
    const check = () => {
      expect(plugin.runtime.activeLooks()).to.have.members(["parent", "nested", "pin"]);
      expect(plugin.runtime.heldBy("pin")).to.be.empty;
      expect(plugin.runtime.heldBy("nested")).to.deep.equal(["parent"]);
    };
    await run("snapshot.save", { id: "saved", name: "Saved" });
    await run("look.stopall");
    await run("snapshot.recall", { id: "saved" });
    check();
    await run("panic");
    await run("panic.undo");
    check();
    plugin.saveLive();
    await plugin.stop();
    plugin = make();
    plugin.router.start = async () => undefined;
    await plugin.start();
    check();
    await run("look.stop", { id: "parent" });
    expect(plugin.runtime.activeLooks()).to.deep.equal(["pin"]);
  });

  it("keeps Blackout and an undoable Panic when an automatic caller cannot launch the safe look", async () => {
    await put("playing");
    await put("safe", { manualOnly: true });
    plugin.runtime.saveSettings({ safeLook: "safe" });
    await run("look.go", { id: "playing" });
    await run("blackout", { on: true });
    expect(await run("panic", {}, "mcp")).to.have.property("action", "blackout");
    expect(plugin.engine.isBlackout()).to.equal(true);
    expect(plugin.runtime.activeLooks()).to.be.empty;
    expect(await run("panic.undo")).to.have.property("undone", true);
    expect(plugin.runtime.activeLooks()).to.deep.equal(["playing"]);
    expect(plugin.engine.isBlackout()).to.equal(true);
  });

  it("falls back to Blackout with the rule named when the safe look is refused", async () => {
    const defs = join(dataRoot, "fixtures");
    mkdirSync(defs, { recursive: true });
    copyFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url), join(defs, "par-rgb.qxf"));
    const { venue } = plugin.runtime;
    venue.refreshDefinitions();
    venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
    venue.canvases.put({ id: "base", name: "Base", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "par", head: -1 }] }] });
    await put("red", { technique: { kind: "plat", color: "#ff0000" } });
    await put("safe", { subLooks: [{ look: "red" }] });
    plugin.runtime.rules.put({ id: "limit", name: "Limit", level: "show", target: { color: "red" }, max: 120, onViolation: "reject" });
    plugin.runtime.saveSettings({ safeLook: "safe" });
    await run("blackout", { on: false });
    const result = await run("panic", {}, "mcp");
    expect(result).to.have.property("action", "blackout");
    expect(result).to.have.property("reason").that.includes("Limit");
    expect(plugin.engine.isBlackout()).to.equal(true);
    expect(plugin.runtime.activeLooks()).to.be.empty;
    expect(await run("panic.undo")).to.have.property("undone", true);
    expect(plugin.engine.isBlackout()).to.equal(false);
  });

  it("restores crash and panic roots so their sub-looks still stop with them", async () => {
    await put("child");
    await put("parent", { subLooks: [{ look: "child" }] });
    await run("look.go", { id: "parent" });
    await run("panic");
    await run("panic.undo");
    expect(plugin.runtime.heldBy("child")).to.deep.equal(["parent"]);
    plugin.saveLive();
    const disk = new LiveSnapshotFile(join(dataRoot, "machine", "live.json")).load(plugin.state().show.id);
    expect(disk?.looks).to.deep.equal(["parent"]);
    await plugin.stop();
    plugin = make();
    // Exercise normal startup and disk recovery with the Art-Net transport disconnected.
    plugin.router.start = async () => undefined;
    await plugin.start();
    expect(plugin.runtime.heldBy("child")).to.deep.equal(["parent"]);
    await run("look.stop", { id: "parent" });
    expect(plugin.runtime.activeLooks()).to.be.empty;
  });
});
