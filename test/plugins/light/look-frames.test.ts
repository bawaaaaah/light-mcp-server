import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { LookFramesWindowSchema, readLookFrame, windowTimes, type LookFrame } from "../../../src/plugins/light/show/look-frames.js";
import { GroupSchema, LookSchema, TargetSchema, type Look } from "../../../src/plugins/light/show/model.js";
import { ZoneSchema } from "../../../src/plugins/light/venue/stage.js";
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
/** `wheelBlack`: spot16's colour wheel turns « au noir » (the dimmer at 0 while it turns). */
function stage(dir = mkdtempSync(join(tmpdir(), "light-look-frames-")), wheelBlack = false) {
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  for (const f of ["spot.qxf", "par-rgb.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(defs, f));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "spot16", name: "Spot 16", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: -2, y: 2, z: 5 }, mount: "hung", ...(wheelBlack ? { overrides: { wheel: { change: "black" as const } } } : {}) });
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
function engineFrames(l: Look, times: number[], wheelBlack = false): LookFrame[] {
  const { venue, show, clock } = stage(undefined, wheelBlack);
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
  return show.sampleLook(l, times, { budgetMs: Infinity }).samples.map((s) => readLookFrame(venue, s, show.zones.list()));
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
    const [f] = show.sampleLook(look(undefined, { kind: "pas", steps: [["-", "#ff0000", ""]] }, { every: { seconds: 1 } }), [0.5]).samples.map((s) => readLookFrame(venue, s, []));
    expect(f!.fixtures.par!.untouched).to.equal(true);
    expect(f!.fixtures.spot16!.untouched).to.equal(undefined);
    expect(f!.fixtures.spot16!.level).to.equal(0);
    expect(f!.fixtures.spot8!.level).to.equal(1);
  });

  it("plays the sub-looks linked to the draft, as a launch does", () => {
    const { venue, show } = stage();
    show.looks.put(LookSchema.parse({ id: "enfant", name: "Enfant", canvas: "rangee", technique: { kind: "pas", steps: [["", "", "#00ff00"]] } }));
    const parent = look(undefined, { kind: "pas", steps: [["#ff0000", "", ""]] }, { every: { seconds: 1 } });
    const [f] = show.sampleLook({ ...parent, subLooks: [{ look: "enfant" }] } as Look, [1]).samples.map((s) => readLookFrame(venue, s, []));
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
    const [f] = plugin.runtime.sampleLook(draft, [0.5]).samples.map((s) => readLookFrame(plugin.venue, s, []));
    expect(f!.fixtures.roue!.gobo).to.deep.equal(star);
    expect(f!.beams.roue!.gobo).to.deep.equal(star);
  });

  it("checks its window: at most 41 frames", () => {
    expect(windowTimes({ from: 1, span: 0.3, step: 0.1 })).to.deep.equal([1, 1.1, 1.2, 1.3]);
    expect(LookFramesWindowSchema.safeParse({ span: 4, step: 0.1 }).success).to.equal(true); // 41 frames
    expect(LookFramesWindowSchema.safeParse({ span: 4.1, step: 0.1 }).success).to.equal(false);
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
    type Reply = { frames: LookFrame[]; errors: string[]; bpm: number; partial: boolean };
    // one call every 25 ms at most (look.frames refuses one closer to the previous): the tests leave the gap
    beforeEach(() => new Promise((done) => setTimeout(done, 40)));

    it("renders the unsaved draft, not the look saved under its id", async () => {
      await run("look.put", { look: draft(0.9) });
      const reply = (await run("look.frames", { look: draft(0.1), window: { from: 1, span: 0.2, step: 0.1 } })) as Reply;
      expect(reply.frames.map((f) => f.t)).to.deep.equal([1, 1.1, 1.2]);
      expect(reply.frames[0]!.fixtures.spot!.pan).to.be.closeTo(0.1, 1e-3);
      expect(reply.frames[0]!.beams.spot).to.not.equal(undefined);
      expect(((await run("look.get", { id: "vu" })) as { move: { center: { pan: number } } }).move.center.pan).to.equal(0.9);
      await run("look.delete", { id: "vu", force: true });
    });

    it("refuses a window of more than 41 frames", async () => {
      let refused = "";
      await run("look.frames", { look: draft(0.1), window: { span: 30, step: 0.02 } }).catch((e: Error) => (refused = e.message));
      expect(refused).to.match(/41/);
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
      expect(reply.frames.at(-1)!.fixtures.spot!.level).to.equal(1); // the visualizer sees it lit
      expect(rendered).to.deep.equal([]);
      expect(sent).to.deep.equal([]);
      expect(plugin.runtime.activeLooks()).to.deep.equal([]);
      expect(plugin.engine.render().map((b) => [...b].join(","))).to.deep.equal(before);
      expect(plugin.runtime.sentPosition("spot")).to.deep.equal(sentBefore);
      expect(plugin.runtime.motionStatus().get("spot")?.pan.owner ?? null).to.equal(null);
    });
  });

  describe("« Seul » on a busy stage, « Avec ce qui joue », and what it leaves as it was", () => {
    /** The draft: red everywhere, both heads to one position. */
    const draft = () => look({ shape: "fixe", center: { pan: 0.3, tilt: 0.6 }, fade: { seconds: 0.4 } }, { kind: "plat", color: "#ff0000" }, { every: { seconds: 1 } });
    const IN_SCOPE = ["spot16", "spot8", "par"];
    /**
     * What plays: a look fading in, one fading out, a DCA at 40 % on the par and the grand master at 50 %, a colour set by
     * hand on the par, spot16 set by hand and hard-locked, a target engaged on spot8; a few frames rendered on it.
     */
    function busy() {
      const t = stage();
      const { show, clock } = t;
      const frames = (ms: number) => {
        for (let k = 0; k < ms / 20; k++) {
          const buf = new Uint8Array(512);
          show.render([buf]);
          show.guard([buf]);
          clock.now += 20;
          clock.beats += (0.02 * clock.bpm) / 60;
        }
      };
      show.looks.put(LookSchema.parse({ id: "fond", name: "Fond", canvas: "rangee", technique: { kind: "plat", color: "#0000ff" }, timing: { entryFade: 3 }, move: { shape: "cercle", center: { pan: 0.7, tilt: 0.7 } } }));
      show.looks.put(LookSchema.parse({ id: "sortant", name: "Sortant", canvas: "rangee", technique: { kind: "plat", color: "#ffff00" }, timing: { exitFade: 6 } }));
      show.groups.put(GroupSchema.parse({ id: "dca", name: "DCA", members: { fixtures: ["par"] }, master: { level: 0.4 } }));
      show.saveSettings({ grandMaster: 0.5 });
      show.go("sortant");
      frames(200);
      show.stop("sortant");
      show.go("fond");
      show.setColour(["par"], "#00ff00", 0);
      show.setPosition(["spot16"], { pan: 0.1, tilt: 0.9 });
      show.targets.put(TargetSchema.parse({ id: "cible", name: "Cible", fixtures: ["spot8"], point: { x: 3, y: 4, z: 0 } }));
      show.engageTarget("cible", true);
      show.setMotionLock({ level: "off", heads: { spot16: "hard" } });
      frames(600);
      return { ...t, frames };
    }
    const pick = (f: LookFrame) => Object.fromEntries(IN_SCOPE.map((id) => [id, { colors: f.fixtures[id]!.colors, level: f.fixtures[id]!.level, pan: f.fixtures[id]!.pan, tilt: f.fixtures[id]!.tilt }]));
    const frame = (t: ReturnType<typeof stage>) => {
      const buf = new Uint8Array(512);
      t.show.render([buf]);
      t.show.guard([buf]);
      return [...buf].join(",");
    };

    it("« Seul » shows the same frames on a busy stage as on an empty one", () => {
      const times = [0.1, 0.3, 0.7, 1.5];
      const b = busy();
      const onBusy = b.show.sampleLook(draft(), times, { budgetMs: Infinity }).samples.map((s) => pick(readLookFrame(b.venue, s, [])));
      const empty = stage();
      const onEmpty = empty.show.sampleLook(draft(), times, { budgetMs: Infinity }).samples.map((s) => pick(readLookFrame(empty.venue, s, [])));
      expect(onBusy).to.deep.equal(onEmpty);
    });

    it("leaves the live state as it was: the next frame, the colours by hand, the playing looks, the launch counter", () => {
      const b = busy();
      const counter = () => (b.show as unknown as { launches: number }).launches;
      const before = { colours: b.show.heldColours(), active: b.show.activeLooks(), launches: counter() };
      for (const mode of ["alone", "live"] as const) b.show.sampleLook(draft(), [0.2, 1], { mode, budgetMs: Infinity });
      expect({ colours: b.show.heldColours(), active: b.show.activeLooks(), launches: counter() }).to.deep.equal(before);
      // the very next frame is the one that would have come without the samples
      const twin = busy();
      expect(frame(b)).to.equal(frame(twin));
    });

    it("« Avec ce qui joue » is what launching it now would show", () => {
      const times = [0.1, 0.4, 1, 2];
      const b = busy();
      // the draft leaves the par to what plays: the look fading in lights it, under the colour set by hand
      const partial = look({ shape: "fixe", center: { pan: 0.3, tilt: 0.6 }, fade: { seconds: 0.4 } }, { kind: "pas", steps: [["#ff0000", "#ff0000", ""]] }, { every: { seconds: 1 } });
      const live = b.show.sampleLook(partial, times, { mode: "live", budgetMs: Infinity }).samples.map((s) => pick(readLookFrame(b.venue, s, [])));
      expect(live[3]!.par!.colors).to.not.deep.equal(["#000000"]);
      // the same now, for real
      b.show.looks.put(partial);
      b.show.go(partial.id);
      const start = b.clock.now;
      const real: ReturnType<typeof pick>[] = [];
      for (let k = 0; k * 20 <= 2000; k++) {
        b.clock.now = start + k * 20;
        const buf = new Uint8Array(512);
        b.show.render([buf]);
        b.show.guard([buf]);
        if (times.some((x) => Math.abs(x * 1000 - k * 20) < 1e-6)) real.push(pick(readLookFrame(b.venue, { at: k / 50, buffers: [buf], untouched: [] }, [])));
      }
      expect(live).to.deep.equal(real);
      // and it differs from « Seul »: the masters, the colour by hand, the lock and the target are there
      const alone = busy().show.sampleLook(partial, times, { budgetMs: Infinity }).samples.map((s) => pick(readLookFrame(b.venue, s, [])));
      expect(live).to.not.deep.equal(alone);
      expect(live[3]!.spot16!.pan).to.be.closeTo(0.5, 1e-3); // held by the hard lock, where it was frozen
      expect(alone[3]!.spot16!.pan).to.be.closeTo(0.3, 1e-3);
    });

    it("« Seul » leaves the show's exclusive groups out too: a sub-look sharing one with the draft plays there, not over what plays", () => {
      const { venue, show } = stage();
      show.looks.put(LookSchema.parse({ id: "enfant", name: "Enfant", canvas: "rangee", technique: { kind: "pas", steps: [["", "", "#00ff00"]] } }));
      show.groups.put(GroupSchema.parse({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["brouillon", "enfant"] } }));
      const parent = { ...look(undefined, { kind: "pas", steps: [["#ff0000", "", ""]] }, { every: { seconds: 1 } }), subLooks: [{ look: "enfant" }] } as Look;
      const par = (mode: "alone" | "live") => readLookFrame(venue, show.sampleLook(parent, [0.5], { mode, budgetMs: Infinity }).samples[0]!, []).fixtures.par!.colors;
      expect(par("alone")).to.deep.equal(["#00ff00"]);
      expect(par("live")).to.deep.equal(["#000000"]); // the engine skips a sub-look in its parent's exclusive group
    });

    it("« Seul » leaves the show's groups out (an exclusion), « Avec ce qui joue » keeps them", () => {
      const { venue, show } = stage();
      show.groups.put(GroupSchema.parse({ id: "sans-par", name: "Sans par", members: { fixtures: ["par"] }, presets: { excluded: ["brouillon"] } }));
      const at = (mode: "alone" | "live") => readLookFrame(venue, show.sampleLook(draft(), [0.5], { mode, budgetMs: Infinity }).samples[0]!, []).fixtures.par!.colors;
      expect(at("alone")).to.deep.equal(["#ff0000"]);
      expect(at("live")).to.deep.equal(["#000000"]);
    });

    it("« Seul » aims from where its own frames put the heads, never from where the real heads are", () => {
      const zoned = look({ shape: "fixe", at: { zone: "estrade" } }, { kind: "plat", color: "#ffffff" });
      const aimed = (t: ReturnType<typeof stage>) => {
        t.show.zones.put(ZoneSchema.parse({ id: "estrade", name: "Estrade", polygon: [[-1, 3], [1, 3], [1, 4], [-1, 4]] }));
        return readLookFrame(t.venue, t.show.sampleLook(zoned, [1.5], { budgetMs: Infinity }).samples[0]!, []).fixtures.spot16;
      };
      // the real head far over the other way (pan near its end): the aim of « Seul » does not follow it
      const moved = stage();
      moved.show.setPosition(["spot16"], { pan: 0.98, tilt: 0.02 });
      for (let k = 0; k < 10; k++) {
        const buf = new Uint8Array(512);
        moved.show.render([buf]);
        moved.show.guard([buf]);
        moved.clock.now += 20;
      }
      expect(aimed(moved)).to.deep.equal(aimed(stage()));
    });

    it("a sample that fails puts everything back: the hand's position and the masters hold on the next frames", () => {
      const t = stage();
      t.show.saveSettings({ grandMaster: 0.5 });
      t.show.looks.put(LookSchema.parse({ id: "rouge", name: "Rouge", canvas: "rangee", technique: { kind: "plat", color: "#ff0000" } }));
      t.show.go("rouge");
      t.show.setPosition(["spot16"], { pan: 0.1, tilt: 0.9 });
      const before = frame(t);
      const random = look(undefined, { kind: "palette", colors: ["#ff0000", "#00ff00", "#0000ff"] }, { every: { seconds: 0.02 }, order: "random" });
      // refused inside the sample (a random order asked too far): after the launch, before any frame
      expect(() => t.show.sampleLook(random, [1000], { budgetMs: Infinity })).to.throw(/hasard|random/);
      expect(frame(t)).to.equal(before);
      // and long after: the head stays where the hand put it (no glide back to rest), the grand master holds
      for (let k = 0; k < 75; k++) {
        t.clock.now += 20;
        frame(t);
      }
      expect(frame(t)).to.equal(before);
    });

    it("names what the draft and its sub-looks leave to the others: a cell left empty, « Laisser aux autres », not « Éteint »", () => {
      const { venue, show } = stage();
      const l = { ...look(undefined, { kind: "plat", color: "#ff0000" }, { every: { seconds: 1 } }), fixtureColour: { spot16: "others", spot8: "off" } } as Look;
      const [f] = show.sampleLook(l, [0.5], { budgetMs: Infinity }).samples.map((s) => readLookFrame(venue, s, []));
      expect(f!.fixtures.spot16!.untouched).to.equal(true);
      expect(f!.fixtures.spot8!.untouched).to.equal(undefined);
      expect(f!.fixtures.par!.untouched).to.equal(undefined);
      // a cell the draft leaves empty, painted by its sub-look: not left
      show.looks.put(LookSchema.parse({ id: "enfant", name: "Enfant", canvas: "rangee", technique: { kind: "pas", steps: [["", "", "#00ff00"]] } }));
      const parent = { ...look(undefined, { kind: "pas", steps: [["#ff0000", "", ""]] }, { every: { seconds: 1 } }), subLooks: [{ look: "enfant" }] } as Look;
      const [g] = show.sampleLook(parent, [0.5], { budgetMs: Infinity }).samples.map((s) => readLookFrame(venue, s, []));
      expect(g!.fixtures.par!.untouched).to.equal(undefined);
      expect(g!.fixtures.spot8!.untouched).to.equal(true);
    });

    it("stops at its CPU budget with the frames made, at least one", () => {
      const { show } = stage();
      let cpu = 0;
      const out = show.sampleLook(draft(), [0.1, 0.2, 0.3, 0.4], { budgetMs: 8, cpuNow: () => (cpu += 10) });
      expect(out.partial).to.equal(true);
      expect(out.samples.map((s) => s.at)).to.deep.equal([0.1]);
      const all = show.sampleLook(draft(), [0.1, 0.2, 0.3, 0.4], { budgetMs: 8, cpuNow: () => 0 });
      expect(all.partial).to.equal(false);
      expect(all.samples).to.have.length(4);
    });

    it("refuses before any frame a random draw that went too far: a chase playing long since (live), a path with its own cadence", () => {
      const { show, clock } = stage();
      const random = (id: string) => LookSchema.parse({ id, name: id, canvas: "rangee", technique: { kind: "palette", colors: ["#ff0000", "#00ff00", "#0000ff"] }, timing: { every: { seconds: 0.02 }, order: "random" } });
      show.looks.put(random("ancien"));
      show.go("ancien");
      clock.now += 500_000; // 25 000 steps drawn since
      expect(() => show.sampleLook(draft(), [0.5], { mode: "live", budgetMs: Infinity })).to.throw(/hasard|random/);
      expect(() => show.sampleLook(draft(), [0.5], { budgetMs: Infinity })).to.not.throw(); // alone: it does not play
      const stops = [{ axes: { common: { pan: 0.3, tilt: 0.3 } } }, { axes: { common: { pan: 0.7, tilt: 0.6 } } }, { axes: { common: { pan: 0.5, tilt: 0.9 } } }];
      const path = look({ shape: "fixe", every: { seconds: 0.1 }, at: { path: { stops, order: "random" } } }, { kind: "plat", color: "#ffffff" });
      expect(() => show.sampleLook(path, [1000], { budgetMs: Infinity })).to.not.throw(); // 10 000 stops
      expect(() => show.sampleLook(path, [2500], { budgetMs: Infinity })).to.throw(/hasard|random/); // 25 000
    });

    it("counts the preparation in its budget: past it, the colour wheel's run-up is left out", () => {
      const { show } = stage(); // spot16 and spot8 have a colour wheel: a run-up before a window that starts later
      let calls = 0;
      let cpu = 0;
      const out = show.sampleLook(draft(), [1.5, 1.6], { budgetMs: 8, cpuNow: () => (calls++, (cpu += 10)) });
      expect(out.partial).to.equal(true);
      expect(out.samples.map((x) => x.at)).to.deep.equal([1.5]);
      expect(calls).to.equal(3); // the start, after the launch frame (over: no run-up), after the frame asked
    });

    it("reads each frame within the same budget", () => {
      const { show } = stage();
      let cpu = 0;
      const out = show.sampleLook(draft(), [0.1, 0.2, 0.3], { budgetMs: 8, cpuNow: () => cpu, read: (x) => ((cpu += 10), x.at) });
      expect(out.partial).to.equal(true);
      expect(out.samples).to.deep.equal([0.1]);
    });

    it("live, over the look already playing: its sub-looks reconciled as an edit does (one dropped from the draft lets go)", () => {
      const { venue, show } = stage();
      show.looks.put(LookSchema.parse({ id: "enfant", name: "Enfant", canvas: "rangee", technique: { kind: "pas", steps: [["", "", "#00ff00"]] } }));
      const parent = LookSchema.parse({ id: "brouillon", name: "Brouillon", canvas: "rangee", technique: { kind: "pas", steps: [["#ff0000", "", ""]] }, subLooks: [{ look: "enfant" }] });
      show.looks.put(parent);
      show.go("brouillon");
      const par = (l: Look) => readLookFrame(venue, show.sampleLook(l, [0.5], { mode: "live", budgetMs: Infinity }).samples[0]!, []).fixtures.par!.colors;
      expect(par(parent)).to.deep.equal(["#00ff00"]);
      expect(par({ ...parent, subLooks: undefined } as Look)).to.deep.equal(["#000000"]);
      expect(show.activeLooks().sort()).to.deep.equal(["brouillon", "enfant"]); // the real playback untouched
    });

    it("refuses a random order asked too far instead of drawing every step", () => {
      const { show } = stage();
      const random = look(undefined, { kind: "palette", colors: ["#ff0000", "#00ff00", "#0000ff"] }, { every: { seconds: 0.02 }, order: "random" });
      expect(() => show.sampleLook(random, [200], { budgetMs: Infinity })).to.not.throw(); // 10 000 steps
      expect(() => show.sampleLook(random, [500], { budgetMs: Infinity })).to.throw(/hasard|random/); // 25 000
    });

    it("reads the tempo without moving the clock and keeps the tempo it is given", () => {
      const { venue, show } = stage();
      let reads = 0;
      (show as unknown as { tempo: { state: () => unknown; peek: () => unknown } }).tempo = { state: () => (reads++, { beats: 0, bpm: 120 }), peek: () => ({ beats: 0, bpm: 120 }) };
      const beat = look(undefined, { kind: "palette", colors: ["#ff0000", "#00ff00", "#0000ff"] }, { every: { beats: 1 } });
      const at = (bpm?: number) => show.sampleLook(beat, [0.75], { budgetMs: Infinity, ...(bpm ? { bpm } : {}) });
      expect(at().bpm).to.equal(120);
      expect(reads).to.equal(0);
      // at 60 BPM, 0.75 s is in the first beat; at 120, in the second
      const [slow, fast] = [at(60), at()];
      expect(slow.bpm).to.equal(60);
      expect(readLookFrame(venue, slow.samples[0]!, []).step).to.equal(0);
      expect(readLookFrame(venue, fast.samples[0]!, []).step).to.equal(1);
    });

    it("enters a window on the slot a colour wheel holds: no black where the engine has none", () => {
      const chase = look(undefined, { kind: "pas", steps: [["#ff0000", "#ff0000", "#ff0000"], ["#00ff00", "#00ff00", "#00ff00"]] }, { every: { seconds: 1 } });
      const engine = engineFrames(chase, [1.5], true)[0]!;
      const { venue, show } = stage(undefined, true);
      const visu = readLookFrame(venue, show.sampleLook(chase, [1.5], { budgetMs: Infinity }).samples[0]!, []);
      expect(engine.fixtures.spot16!.colors).to.not.deep.equal(["#000000"]);
      expect(visu.fixtures.spot16!.colors).to.deep.equal(engine.fixtures.spot16!.colors);
    });
  });

  describe("look.frames as a command: the engine thread first", () => {
    let plugin: LightPlugin;
    const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
    before(async () => {
      const dataRoot = join(mkdtempSync(join(tmpdir(), "light-look-frames-gap-")), "data");
      mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
      copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
      copyFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url), join(dataRoot, "fixtures", "par-rgb.qxf"));
      const cfg = { discovery: false, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
      plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
      await run("venue.fixture.put", { fixture: { id: "spot", name: "Lyre", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1, position: { x: 0, y: 1, z: 5 }, mount: "hung" } });
      await run("venue.fixture.put", { fixture: { id: "ailleurs", name: "Ailleurs", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 40 } });
      await run("venue.canvas.put", { canvas: { id: "lyre", name: "Lyre", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] } });
    });
    const one = { id: "vu", name: "Vu", canvas: "lyre", technique: { kind: "plat", color: "#ff0000" } };

    it("refuses a call right after another (try again), then answers with the tempo it used", async () => {
      await new Promise((done) => setTimeout(done, 40));
      const first = (await run("look.frames", { look: one, window: { span: 0.2 } })) as { bpm: number; mode: string };
      expect(first).to.include({ bpm: 120, mode: "alone" });
      let refused = "";
      await run("look.frames", { look: one, window: { span: 0.2 } }).catch((e: Error) => (refused = e.message));
      expect(refused).to.match(/réessayer|try again/);
      await new Promise((done) => setTimeout(done, 40));
      const kept = (await run("look.frames", { look: one, mode: "live", window: { span: 0.2, bpm: 90 } })) as { bpm: number; mode: string; frames: LookFrame[] };
      expect(kept).to.include({ bpm: 90, mode: "live" });
      // « Avec ce qui joue » reads every fixture, « Seul » those of the look only
      expect(Object.keys(kept.frames[0]!.fixtures)).to.have.members(["spot", "ailleurs"]);
      expect(Object.keys((first as unknown as { frames: LookFrame[] }).frames[0]!.fixtures)).to.deep.equal(["spot"]);
    });
  });
});
