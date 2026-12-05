import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext, type CommandContext } from "../../../src/plugins/light/commands/registry.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { LookFramesWindowSchema } from "../../../src/plugins/light/show/look-frames.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { ClockOut } from "../../../src/plugins/light/timing/clock-out.js";
import { TempoClock } from "../../../src/plugins/light/timing/tempo.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";

/**
 * The tap tempo with its bounds lifted (docs/specs/midi.md, « Tempo »): a machine setting, and what must hold at the
 * fastest tempo it allows.
 */
describe("tap tempo unbounded: the machine setting", () => {
  const dataRoot = () => join(mkdtempSync(join(tmpdir(), "light-tap-")), "data");
  let stored: unknown;
  const config = { get: () => stored, set: async (v: unknown) => void (stored = v) };
  beforeEach(() => (stored = { discovery: false, output: { routes: [] }, osc: { enabled: false }, os2l: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } }));
  const start = (root = dataRoot()) => {
    const plugin = new LightPlugin({ eventBus: new EventBus(), config, dataRoot: root, midiNative: null });
    let now = 0;
    Object.assign(plugin.tempo, { now: () => now });
    const run = (name: string, args: unknown = {}, ctx: CommandContext = systemContext("ui")) => plugin.commands.invoke(name, args, ctx);
    const tapAfter = async (ms: number) => ((now += ms), ((await run("tempo.tap")) as { bpm: number | null }).bpm);
    return { plugin, run, tapAfter };
  };

  it("is off by default, kept in the machine config, and the tap follows it at once", async () => {
    const first = start();
    expect(await first.run("tempo.policy")).to.deep.equal({ unboundedTap: false });
    await first.tapAfter(10_000);
    expect(await first.tapAfter(100)).to.equal(null);
    expect(await first.run("tempo.configure", { unboundedTap: true })).to.deep.equal({ unboundedTap: true });
    await first.tapAfter(10_000);
    expect(await first.tapAfter(100)).to.equal(600);
    expect(await start().run("tempo.policy")).to.deep.equal({ unboundedTap: true });
  });

  it("is read by anyone signed in and changed by an administrator only", async () => {
    const { run } = start();
    const only = (granted: string): CommandContext => ({ origin: "ui", can: (right) => right === granted });
    expect(await run("tempo.policy", {}, only("authenticated"))).to.deep.equal({ unboundedTap: false });
    const refused = await run("tempo.configure", { unboundedTap: true }, only("commands:tempo")).then(() => false, () => true);
    expect(refused).to.equal(true);
    expect(await run("tempo.policy")).to.deep.equal({ unboundedTap: false });
  });

  it("warns of the flashes at the tempo tapped past 400 BPM", async () => {
    const root = dataRoot();
    mkdirSync(join(root, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(root, "fixtures", "bar4.qxf"));
    const { plugin, run, tapAfter } = start(root);
    await run("import.qxw", { xml: readFileSync(new URL("../../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true });
    const canvas = plugin.runtime.venue.canvases.list()[0]!.id;
    await run("look.put", { look: { id: "vite", name: "Vite", canvas, technique: { kind: "damier", colors: ["#ffffff", "#000000"] }, timing: { every: { beats: 1 } } } });
    const flashes = async () => ((await run("show.lint")) as { issues: { where: string; message: string }[] }).issues.filter((i) => i.where === "look vite" && i.message.includes("WCAG"));
    expect(await flashes()).to.deep.equal([]);
    await run("tempo.configure", { unboundedTap: true });
    await tapAfter(10_000);
    expect(await tapAfter(60)).to.equal(1000);
    expect((await flashes()).map((i) => i.message).join()).to.include("1000 BPM");
  });
});

describe("a tempo of 1000 BPM", () => {
  function stage(bpm: number) {
    const dir = mkdtempSync(join(tmpdir(), "light-tap-stage-"));
    const defs = join(dir, "fixtures");
    mkdirSync(defs);
    // the bar with a strobe whose frequencies are known, so that « Strobe max (Hz) » bounds it
    writeFileSync(join(defs, "bar4.qxf"), readFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), "utf8").replace('Preset="StrobeSlowToFast"', 'Preset="StrobeFreqRange" Res1="1" Res2="25"'));
    const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
    venue.fixtures.put({ id: "bar", name: "Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 1 });
    venue.fixtures.put({ id: "aside", name: "À part", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 100 });
    venue.canvases.put({ id: "aside", name: "À part", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "aside", head: 0 }] }] });
    let now = 0;
    const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: (now * bpm) / 60_000, bpm }) }, () => now);
    const dmx = (after: number) => {
      now += after;
      const buffers = [new Uint8Array(512)];
      show.render(buffers);
      return buffers[0]!;
    };
    const chase = (offset: number) => show.looks.put({ id: "chase", name: "Chenillard", canvas: "aside", technique: { kind: "plat", color: "#000000" }, channels: { targets: [{ fixture: "bar", offset }], steps: [[0], [255], [0], [0]] }, timing: { every: { beats: 1 } } });
    return { show, dmx, chase };
  }

  it("keeps a locked rule on every frame of the output", () => {
    const { show, dmx, chase } = stage(1000);
    show.venueRules.put({ id: "max-red", name: "Max red", level: "venue", target: { color: "red" }, max: 100, locked: true });
    chase(3);
    show.go("chase");
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++) seen.add(dmx(23)[3]!);
    expect([...seen].sort((a, b) => a - b)).to.deep.equal([0, 100]);
  });

  it("keeps a locked « Strobe max (Hz) » on every frame too", () => {
    const { show, dmx, chase } = stage(1000);
    show.venueRules.put({ id: "photo", name: "Photo", level: "venue", target: { attribute: "strobe" }, maxHz: 10, locked: true });
    chase(1);
    show.go("chase");
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++) seen.add(dmx(23)[1]!);
    expect([...seen].sort((a, b) => a - b)).to.deep.equal([0, 102]);
  });

  it("still refuses at launch a step that breaks a rule, even one that passes between two looks 200 ms apart", () => {
    for (const bpm of [120, 400, 600, 1000]) {
      const { show, chase } = stage(bpm);
      show.rules.put({ id: "max-red", name: "Max red", level: "show", target: { color: "red" }, max: 128, onViolation: "reject" });
      chase(3);
      expect(show.strictBounds("chase"), `${bpm} BPM`).to.have.length(1);
    }
  });

  it("keeps the launch check short when a burst of MIDI clock reads as an absurd tempo", () => {
    const { show, chase } = stage(500_000);
    show.rules.put({ id: "max-red", name: "Max red", level: "show", target: { color: "red" }, max: 128, onViolation: "reject" });
    chase(3);
    const engine = show as unknown as { compose: (...args: unknown[]) => unknown };
    const compose = engine.compose.bind(show);
    let frames = 0;
    engine.compose = (...args) => {
      frames++;
      return compose(...args);
    };
    expect(show.strictBounds("chase")).to.have.length(1);
    expect(frames).to.be.within(1, 120); // two passes of at most 50 frames and their arrival
  });

  it("times a preview, and sends its MIDI clock without a gap", () => {
    expect(LookFramesWindowSchema.parse({ bpm: 1000 }).bpm).to.equal(1000);
    let now = 0;
    const tempo = new TempoClock(() => now, () => true);
    tempo.tap();
    now = 60;
    expect(tempo.tap()).to.equal(1000);
    let sent = 0;
    const out = new ClockOut(() => tempo.state(), () => sent++);
    out.tick();
    for (let i = 0; i < 600; i++) {
      now++;
      out.tick();
    }
    expect(sent).to.be.within(239, 241); // 10 beats, 24 clocks each
  });
});
