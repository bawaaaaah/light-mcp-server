import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { LookFramesWindowSchema, readLookFrame, windowTimes, type LookFrame } from "../../../src/plugins/light/show/look-frames.js";
import { LookSchema, type Look } from "../../../src/plugins/light/show/model.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { managedGoboReference } from "../../../src/plugins/light/venue/gobo-reference.js";

/**
 * The look editor's visualizer (docs/specs/ui-dashboards.md, « Visualiser »): `look.frames` plays a look alone in memory
 * and reads its frames back as the live stage reads the output. Here: the same pan, tilt, level and colour as the engine
 * playing that look at the same instant (a fixed position, a shape, a path, a colour attack); the draft given is the one
 * rendered, not the look saved under its id; and the output never sees it.
 *
 * Two hung heads (« spot16 » 540°/270° 16-bit, « spot8 » 360°/180° 8-bit) and an RGB par, on one canvas.
 */
function stage(dir = mkdtempSync(join(tmpdir(), "light-look-frames-"))) {
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  for (const f of ["spot.qxf", "par-rgb.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(defs, f));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "spot16", name: "Spot 16", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: -2, y: 2, z: 5 }, mount: "hung" });
  venue.fixtures.put({ id: "spot8", name: "Spot 8", manufacturer: "Test", model: "Spot 7", mode: "Basic", universe: 1, address: 11, position: { x: 2, y: 2, z: 5 }, mount: "hung" });
  venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 21, position: { x: 0, y: 0, z: 3 } });
  venue.canvases.put({
    id: "rangee",
    name: "Rangée",
    topology: "line",
    cells: 3,
    render: [
      { from: 0, to: 0, targets: [{ fixture: "spot16", head: -1 }] },
      { from: 1, to: 1, targets: [{ fixture: "spot8", head: -1 }] },
      { from: 2, to: 2, targets: [{ fixture: "par", head: -1 }] },
    ],
  });
  const clock = { now: 5_000, beats: 7, bpm: 120 };
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: clock.beats, bpm: clock.bpm }) }, () => clock.now);
  return { venue, show, clock };
}

const look = (move: object | undefined, technique: object = { kind: "onde", colors: ["#ff0000", "#0000ff"] }, timing: object = { every: { seconds: 0.5 }, attack: 0.6 }): Look =>
  LookSchema.parse({ id: "brouillon", name: "Brouillon", canvas: "rangee", technique, timing, ...(move ? { move } : {}) });

/** The engine playing `l` (go, then one render and guard every 20 ms, as the ticker does) read at each of `times`. */
function engineFrames(l: Look, times: number[]): LookFrame[] {
  const { venue, show, clock } = stage();
  show.looks.put(l);
  show.go(l.id);
  const start = clock.now;
  const out: LookFrame[] = [];
  const last = Math.max(...times);
  for (let k = 0; k * 0.02 <= last + 1e-9; k++) {
    clock.now = start + k * 20;
    clock.beats = 7 + (k * 0.02 * clock.bpm) / 60;
    const buf = new Uint8Array(512);
    show.render([buf]);
    show.guard([buf]);
    const t = Math.round(k * 20) / 1000;
    if (times.some((x) => Math.abs(x - t) < 1e-9)) out.push(readLookFrame(venue, { at: t, buffers: [buf], untouched: [] }, show.zones.list()));
  }
  return out;
}

/** The visualizer's frames of `l`, from a runtime of its own at rest. */
function visualizerFrames(l: Look, times: number[]): LookFrame[] {
  const { venue, show } = stage();
  return show.sampleLook(l, times).map((s) => readLookFrame(venue, s, show.zones.list()));
}

const TIMES = [0.1, 0.3, 0.62, 1.04, 1.5, 2.3, 3.7];

function expectSame(l: Look): void {
  const engine = engineFrames(l, TIMES);
  const visu = visualizerFrames(l, TIMES);
  expect(visu.map((f) => f.t)).to.deep.equal(TIMES);
  visu.forEach((v, k) => {
    const e = engine[k]!;
    for (const id of ["spot16", "spot8", "par"]) {
      const [a, b] = [v.fixtures[id]!, e.fixtures[id]!];
      const at = `${id} at ${v.t}s`;
      expect(a.pan, `${at} pan`).to.equal(b.pan);
      expect(a.tilt, `${at} tilt`).to.equal(b.tilt);
      expect(a.panDeg, `${at} pan°`).to.equal(b.panDeg);
      expect(a.level, `${at} level`).to.equal(b.level);
      expect(a.colors, `${at} colours`).to.deep.equal(b.colors);
    }
    expect(v.beams, `beams at ${v.t}s`).to.deep.equal(e.beams);
  });
}

describe("look.frames: the look editor's visualizer (Visualiser)", () => {
  it("gives the engine's pan, tilt, level and colour for a fixed position, gliding from rest then held", () => {
    const l = look({ shape: "fixe", center: { pan: 0.2, tilt: 0.8 } });
    expectSame(l);
    // and it really moves: from the rest (centre) towards the position, there at the end
    const v = visualizerFrames(l, [0.1, 3.7]);
    expect(v[0]!.fixtures.spot16!.pan).to.be.above(0.2).and.below(0.5);
    expect(v[1]!.fixtures.spot16!.pan).to.be.closeTo(0.2, 1e-3);
    expect(v[1]!.fixtures.spot16!.panDeg).to.be.closeTo(0.2 * 540, 0.5);
  });

  it("gives the engine's values for a shape (a circle spread across the heads)", () => {
    expectSame(look({ shape: "cercle", size: { pan: 0.2, tilt: 0.15 }, every: { seconds: 1.2 }, spread: 0.5, fade: { seconds: 0.4 } }));
    // the circle turns: the head is not where it was half a cycle later
    const v = visualizerFrames(look({ shape: "cercle", size: { pan: 0.2, tilt: 0.15 }, every: { seconds: 1.2 } }), [2, 2.6]);
    expect(Math.abs(v[0]!.fixtures.spot8!.pan! - v[1]!.fixtures.spot8!.pan!)).to.be.above(0.05);
  });

  it("gives the engine's values for a path of stops (pan/tilt stops, loop)", () => {
    const stops = [{ axes: { common: { pan: 0.3, tilt: 0.3 } } }, { axes: { common: { pan: 0.7, tilt: 0.6 } } }, { axes: { common: { pan: 0.5, tilt: 0.9 } } }];
    expectSame(look({ shape: "fixe", every: { seconds: 1 }, fade: { seconds: 0.2 }, at: { path: { stops } } }));
  });

  it("gives the engine's colours through a step attack and a beat clock", () => {
    expectSame(look(undefined, { kind: "palette", colors: ["#ff0000", "#00ff00", "#0000ff"] }, { every: { beats: 1 }, attack: 0.5 }));
  });

  it("names the fixtures a look leaves to the others, and plays alone at full whatever the grand master", () => {
    const { venue, show } = stage();
    show.saveSettings({ grandMaster: 0 });
    // the par's cell untouched (« laisser aux autres looks »), the first spot dark (« éteint »), the second red
    const [f] = show.sampleLook(look(undefined, { kind: "pas", steps: [["-", "#ff0000", ""]] }, { every: { seconds: 1 } }), [0.5]).map((s) => readLookFrame(venue, s, []));
    expect(f!.fixtures.par!.untouched).to.equal(true);
    expect(f!.fixtures.spot16!.untouched).to.equal(undefined);
    expect(f!.fixtures.spot16!.level).to.equal(0);
    expect(f!.fixtures.spot8!.level).to.equal(1);
  });

  it("plays the sub-looks linked to the draft, as a launch does", () => {
    const { venue, show } = stage();
    show.looks.put(LookSchema.parse({ id: "enfant", name: "Enfant", canvas: "rangee", technique: { kind: "pas", steps: [["", "", "#00ff00"]] } }));
    const parent = look(undefined, { kind: "pas", steps: [["#ff0000", "", ""]] }, { every: { seconds: 1 } });
    const [f] = show.sampleLook({ ...parent, subLooks: [{ look: "enfant" }] } as Look, [1]).map((s) => readLookFrame(venue, s, []));
    expect(f!.fixtures.par!.colors).to.deep.equal(["#00ff00"]);
    expect(show.activeLooks()).to.deep.equal([]);
  });

  it("gives the gobo a look's raw channels put in the beam", () => {
    const root = mkdtempSync(join(tmpdir(), "light-look-frames-gobo-"));
    mkdirSync(join(root, "fixtures"));
    const star = { id: "a".repeat(64), format: "svg" } as const;
    const dots = { id: "b".repeat(64), format: "png" } as const;
    writeFileSync(join(root, "fixtures", "wheel.qxf"), `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>Wheel spot</Model>
      <Channel Name="Wheel"><Group>Gobo</Group>
        <Capability Min="0" Max="7" Preset="NoFunction" Res1="${managedGoboReference(dots)}">Open</Capability>
        <Capability Min="8" Max="32" Preset="GoboMacro" Res1="${managedGoboReference(star)}">Star</Capability>
      </Channel>
      <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
      <Mode Name="Full"><Channel Number="0">Wheel</Channel><Channel Number="1">Dimmer</Channel></Mode></FixtureDefinition>`);
    const plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null });
    plugin.venue.fixtures.put({ id: "roue", name: "Roue", manufacturer: "Test", model: "Wheel spot", mode: "Full", universe: 1, address: 1, position: { x: 0, y: 2, z: 5 }, orientation: { pitch: -90 } });
    plugin.venue.canvases.put({ id: "roue", name: "Roue", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "roue", head: -1 }] }] });
    const draft = LookSchema.parse({ id: "g", name: "Gobo", canvas: "roue", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "roue", offset: 0 }, { fixture: "roue", offset: 1 }], steps: [[20, 255]] } });
    const [f] = plugin.runtime.sampleLook(draft, [0.5]).map((s) => readLookFrame(plugin.venue, s, []));
    expect(f!.fixtures.roue!.gobo).to.deep.equal(star);
    expect(f!.beams.roue!.gobo).to.deep.equal(star);
  });

  it("checks its window: at most 121 frames", () => {
    expect(windowTimes({ from: 1, span: 0.3, step: 0.1 })).to.deep.equal([1, 1.1, 1.2, 1.3]);
    expect(LookFramesWindowSchema.safeParse({ span: 12, step: 0.1 }).success).to.equal(true); // 121 frames
    expect(LookFramesWindowSchema.safeParse({ span: 12.1, step: 0.1 }).success).to.equal(false);
  });

  describe("as a command", () => {
    let plugin: LightPlugin;
    const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
    before(async () => {
      const dataRoot = join(mkdtempSync(join(tmpdir(), "light-look-frames-cmd-")), "data");
      mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
      copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
      const cfg = { discovery: false, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
      plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
      await run("venue.fixture.put", { fixture: { id: "spot", name: "Lyre", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: 0, y: 1, z: 5 }, mount: "hung" } });
      await run("venue.canvas.put", { canvas: { id: "lyre", name: "Lyre", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] } });
    });
    const draft = (pan: number) => ({ id: "vu", name: "Vu", canvas: "lyre", technique: { kind: "plat", color: "#ff0000" }, move: { shape: "fixe", center: { pan, tilt: 0.5 }, fade: { seconds: 0 } } });
    type Reply = { frames: LookFrame[]; errors: string[] };

    it("renders the unsaved draft, not the look saved under its id", async () => {
      await run("look.put", { look: draft(0.9) });
      const reply = (await run("look.frames", { look: draft(0.1), window: { from: 1, span: 0.2, step: 0.1 } })) as Reply;
      expect(reply.frames.map((f) => f.t)).to.deep.equal([1, 1.1, 1.2]);
      expect(reply.frames[0]!.fixtures.spot!.pan).to.be.closeTo(0.1, 1e-3);
      expect(reply.frames[0]!.beams.spot).to.not.equal(undefined);
      expect(((await run("look.get", { id: "vu" })) as { move: { center: { pan: number } } }).move.center.pan).to.equal(0.9);
      await run("look.delete", { id: "vu", force: true });
    });

    it("refuses a window of more than 121 frames", async () => {
      let refused = "";
      await run("look.frames", { look: draft(0.1), window: { span: 30, step: 0.02 } }).catch((e: Error) => (refused = e.message));
      expect(refused).to.match(/121/);
    });

    it("writes no DMX: the output, the playing looks and the heads are as before", async () => {
      const before = plugin.engine.render().map((b) => [...b].join(","));
      const sentBefore = plugin.runtime.sentPosition("spot");
      // no frame rendered for the output nor sent while it answers
      const rendered: number[] = [];
      const sent: number[] = [];
      const render = plugin.runtime.render.bind(plugin.runtime);
      plugin.runtime.render = (...args) => (rendered.push(1), render(...args));
      const off = plugin.engine.onFrame(() => sent.push(1));
      let reply: Reply;
      try {
        reply = (await run("look.frames", { look: { ...draft(0.1), technique: { kind: "plat", color: "#ffffff" } }, window: { from: 0, span: 2, step: 0.1 } })) as Reply;
      } finally {
        off();
        plugin.runtime.render = render;
      }
      expect(reply.frames[20]!.fixtures.spot!.level).to.equal(1); // the visualizer sees it lit
      expect(rendered).to.deep.equal([]);
      expect(sent).to.deep.equal([]);
      expect(plugin.runtime.activeLooks()).to.deep.equal([]);
      expect(plugin.engine.render().map((b) => [...b].join(","))).to.deep.equal(before);
      expect(plugin.runtime.sentPosition("spot")).to.deep.equal(sentBefore);
      expect(plugin.runtime.motionStatus().get("spot")?.pan.owner ?? null).to.equal(null);
    });
  });
});
