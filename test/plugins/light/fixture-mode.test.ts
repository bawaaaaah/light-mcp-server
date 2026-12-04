import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync as writeFixtureFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import { qxfArtworkBindings } from "../../../src/plugins/light/venue/qxf-import.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import type { ModePreview, NamedRange } from "../../../src/plugins/light/venue/channel-list.js";
import { IntentionSchema } from "../../../src/plugins/light/knowledge/intentions.js";

/**
 * T6: venue.fixture.mode (a fixture's DMX mode, its references carried over by channel name, one proposal
 * that show.revert takes back, the shared-venue choice) and fixture.channel.mode (a channel's working mode by
 * name, through its own fader, highest takes precedence with the looks). The synthetic « Mode Par »
 * (test/fixtures/mode-par.qxf) is patched at U1.1 in its 6-channel mode, a Bar 4 at U1.8.
 */
describe("fixture modes: DMX mode and a channel's working mode (T6)", () => {
  let plugin: LightPlugin;
  let dataRoot: string;
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => expect.fail("refused expected"),
      (e: unknown) => e as CommandError,
    );
  const par = () => plugin.runtime.venue.fixtures.get("par")!;
  const look = (id: string, targets: { fixture: string; offset: number }[], steps: number[][]) => ({ id, name: id, canvas: "none", technique: { kind: "plat", color: "#000000" }, channels: { targets, steps } });
  type Plan = { moved: { id: string; from: number; to: number; message: string }[]; lost: { id: string; channel?: string; message: string }[]; overlaps: string[]; freeAddress?: number; proposal?: string; relaunched: string[]; info: string[]; emptied: { id: string }[]; cellsWithoutRender: { canvas: string; cells: number[] }[]; sharedWith: string[] };

  beforeEach(async () => {
    dataRoot = join(mkdtempSync(join(tmpdir(), "light-fixture-mode-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    for (const f of ["mode-par.qxf", "bar4.qxf", "mode-preview.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(dataRoot, "fixtures", f));
    let cfg: Record<string, unknown> = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async (c) => void (cfg = c as Record<string, unknown>) }, dataRoot, midiNative: null });
    await run("venue.fixture.put", { fixture: { id: "par", name: "Par", manufacturer: "Test", model: "Mode Par", mode: "6 Channel", universe: 1, address: 1 } });
    await run("venue.fixture.put", { fixture: { id: "bar", name: "Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 8 } });
    await run("venue.canvas.put", { canvas: { id: "none", name: "Vide", topology: "line", cells: 1, render: [] } });
  });

  it("reads library modes before patching, with zones, repeated channels and original DMX ranges", async () => {
    const before = await run("venue.fixture.list");
    const read = (mode: string) => run("venue.library.mode", { manufacturer: "Test", model: "Mode Par", mode }) as Promise<ModePreview>;
    const pixel = await read("Pixel");
    expect(pixel.channels.map((c) => [c.offset, c.name, c.zones])).to.deep.equal([
      [0, "Dimmer", []], [1, "Red 1", [1]], [2, "Green 1", [1]], [3, "Blue 1", [1]], [4, "Red 2", [2]],
      [5, "Green 2", [2]], [6, "Blue 2", [2]], [7, "Macro", []], [8, "Macro", []],
    ]);
    expect(pixel.channels[1]).to.deep.include({ attribute: "color", color: "red", ranges: [] });
    expect(pixel.channels[7]?.ranges).to.deep.include({ name: "Rainbow", min: 10, max: 127, kind: "other" });
    const standard = await read("8 Channel");
    expect(standard.channels[0]?.ranges).to.deep.equal([{ name: "Strobe Off", min: 0, max: 10, kind: "neutral" }, { name: "Strobe", min: 11, max: 255, kind: "strobe" }]);
    expect(await run("venue.fixture.list")).to.deep.equal(before);
    expect((await refusal(read("unset"))).message).to.contain("mode inconnu");
  });

  it("handles a generic dimmer, a mode with no channels and a definition with no modes", async () => {
    const read = (manufacturer: string, model: string, mode: string) => run("venue.library.mode", { manufacturer, model, mode }) as Promise<ModePreview>;
    expect((await read("Generic", "Generic", "2 Channel")).channels).to.deep.equal([
      { offset: 0, name: "Dimmer 1", attribute: "intensity", ranges: [{ name: "Intensity", min: 0, max: 255, kind: "other" }], zones: [] },
      { offset: 1, name: "Dimmer 2", attribute: "intensity", ranges: [{ name: "Intensity", min: 0, max: 255, kind: "other" }], zones: [] },
    ]);
    writeFixtureFile(join(dataRoot, "fixtures", "empty-mode.qxf"), "<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>Empty Mode</Model><Type>Dimmer</Type><Mode Name='Empty'/></FixtureDefinition>");
    expect(await read("Test", "Empty Mode", "Empty")).to.deep.equal({ name: "Empty", channels: [] });
    writeFixtureFile(join(dataRoot, "fixtures", "no-modes.qxf"), "<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>No Modes</Model><Type>Dimmer</Type></FixtureDefinition>");
    expect(await run("venue.library", { search: "No Modes" })).to.deep.equal([{ manufacturer: "Test", model: "No Modes", type: "Dimmer", modes: [] }]);
    expect((await refusal(read("Test", "No Modes", "Empty"))).message).to.contain("mode inconnu");
  });

  it("resolves add-fixture mode footprints through model aliases, keeping usable source mode names", async () => {
    const names = { manufacturer: "Test", model: "Preview Fixture", mode: "Standard" };
    await run("library.merge", { keep: "shared/mode-par.qxf", drop: ["shared/mode-preview.qxf"], as: "alias", modes: { Standard: "8 Channel" } });
    const search = { search: names.model };
    const definition = { manufacturer: names.manufacturer, model: names.model, type: "Color Changer" };
    expect(await run("venue.library", search)).to.deep.equal([{ ...definition, modes: [
      { name: "Standard", channels: 6, heads: 0 }, { name: "Colour Only", channels: 3, heads: 0 },
    ] }]);
    expect(await run("venue.library", { ...search, forPatch: true })).to.deep.equal([{ ...definition, modes: [{ name: "Standard", channels: 8, heads: 0 }] }]);
    const preview = await run("venue.library.mode", names) as ModePreview;
    expect(preview.name).to.equal("8 Channel");
    expect(preview.channels).to.have.length(8);
    expect((await refusal(run("venue.library.mode", { ...names, mode: "Colour Only" }))).message).to.contain("mode inconnu");
    await run("venue.fixture.put", { fixture: { ...names, id: "alias", name: "Alias", universe: 1, address: 506 } });
    const patch = (await run("venue.fixture.list") as { id: string }[]).find((f) => f.id === "alias");
    expect(patch).to.deep.include({ mode: "Standard", channels: 8, resolvesAs: { manufacturer: "Test", model: "Mode Par", mode: "8 Channel" } });
  });

  it("preserves the capability kind of a gobo range whose name is only the shape", async () => {
    const names = { manufacturer: "Test", model: "Preview Fixture", mode: "Standard" };
    const preview = await run("venue.library.mode", names) as ModePreview;
    expect(preview.channels[4]).to.deep.include({
      name: "Wheel 1",
      ranges: [{ name: "Open", min: 0, max: 9, kind: "neutral" }, { name: "Triangle", min: 10, max: 20, kind: "gobo" }],
    });
    await run("venue.fixture.put", { fixture: { ...names, id: "gobo", name: "Gobo", universe: 1, address: 30 } });
    const patched = (await run("venue.fixture.channels") as { id: string; channels: { ranges?: unknown }[] }[]).find((f) => f.id === "gobo");
    expect(patched?.channels[4]?.ranges).to.deep.equal([{ name: "Open", min: 0, max: 9 }, { name: "Triangle", min: 10, max: 20 }]);
  });

  it("describes native and attached artwork of the winning aliased definition without fetching pictures", async () => {
    const key = { id: "ab".repeat(32), format: "svg" } as const;
    const managed = `light-gobos/${key.id}.svg`;
    const vendor = "  https://vendor.invalid/wheel.svg  ";
    const names = { manufacturer: "Test", model: "Former Wheel", mode: "Old" };
    const target = { manufacturer: "Test", model: "New Wheel" };
    const content = `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>New Wheel</Model><Type>Other</Type>
      <Channel Name="Wheel"><Capability Min="0" Max="127" Preset="GoboMacro" Res="shadow.svg">Twin</Capability></Channel>
      <Channel Name="Wheel">
       <Capability Min="128" Max="255" Preset="ColorMacro" Res1="#224466">Twin<?light-gobo-image ref="${managed}"?></Capability>
       <Capability Min="0" Max="127" Preset="GoboMacro" Res="${vendor}" Res1="ignored">Twin</Capability>
      </Channel>
      <Channel Name="Fixed"><Capability Min="0" Max="255" Preset="GenericPicture" Res1="${managed}">Alone</Capability></Channel>
      <Channel Name="Plain"><Capability Min="0" Max="255" Preset="StrobeFrequency" Res1="1">Plain</Capability></Channel>
      <Mode Name="Actual"><Channel Number="0">Wheel</Channel><Channel Number="1">Fixed</Channel><Channel Number="2">Plain</Channel></Mode></FixtureDefinition>`;
    writeFixtureFile(join(dataRoot, "fixtures", "art.qxf"), content.replaceAll(managed, "wrong.svg").replace(vendor, "wrong.svg"));
    const own = join(plugin.venue.store.root, "fixture-definitions");
    mkdirSync(own, { recursive: true });
    writeFixtureFile(join(own, "art.qxf"), content);
    plugin.venue.aliases.put({ id: modelKey(names.manufacturer, names.model), from: { manufacturer: names.manufacturer, model: names.model }, to: target, modes: { Old: "Actual" } });
    const native = { reference: vendor };
    const attached = { reference: managed, asset: key };
    // A blob read would reject this deliberately corrupt managed file.
    mkdirSync(join(dataRoot, "gobos"), { recursive: true });
    writeFixtureFile(join(dataRoot, "gobos", key.id + ".svg"), "not artwork");
    const fetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = () => { requests++; throw new Error("unexpected network fetch"); };
    try {
      const preview = await run("venue.library.mode", names) as ModePreview;
      expect(preview.name).to.equal("Actual");
      // The library sorts by DMX value, whereas the flat patch ranges retain source order.
      expect(preview.channels[0]?.ranges.map((r) => [r.min, r.artwork])).to.deep.equal([[0, native], [128, attached]]);
      expect(preview.channels[1]?.ranges[0]?.artwork).to.deep.equal(attached);
      expect(preview.channels[2]?.ranges[0]).not.to.have.property("artwork");
      await run("venue.fixture.put", { fixture: { ...names, id: "art", name: "Art", universe: 1, address: 45 } });
      const fixtures = await run("venue.fixture.channels") as { id: string; channels: { ranges?: NamedRange[]; modes?: unknown[] }[] }[];
      const channels = fixtures.find((f) => f.id === "art")!.channels;
      expect(channels[0]?.ranges?.map((r) => [r.min, r.artwork])).to.deep.equal([[128, attached], [0, native]]);
      expect(channels[0]?.modes).to.have.length(2);
      expect(channels[1]).to.deep.include({ ranges: [{ min: 0, max: 255, name: "Alone", artwork: attached }] });
      expect(channels[1]).not.to.have.property("modes");
      expect(channels[2]).not.to.have.property("ranges");
      expect(requests).to.equal(0);
    } finally {
      globalThis.fetch = fetch;
    }
  });

  it("reads legacy Color picture references independently of another channel's Res1 attribute", async () => {
    for (const hasOtherResource of [false, true]) {
      const model = hasOtherResource ? "With resource" : "Color only";
      const xml = `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Other</Type>
        <Channel Name="Wheel">
          <Capability Min="0" Max="127" Preset="GenericPicture" Color="#abcdef">Picture</Capability>
          <Capability Min="128" Max="255" Preset="ColorMacro" Color="#abcdef">Colour</Capability>
        </Channel>
        ${hasOtherResource ? '<Channel Name="Strobe"><Capability Min="0" Max="255" Preset="StrobeFrequency" Res1="8">Fast</Capability></Channel>' : ""}
        <Mode Name="M"><Channel Number="0">Wheel</Channel></Mode></FixtureDefinition>`;
      writeFixtureFile(join(dataRoot, "fixtures", model + ".qxf"), xml);
      const preview = await run("venue.library.mode", { manufacturer: "Test", model, mode: "M" }) as ModePreview;
      expect(preview.channels[0]?.ranges.map((r) => r.artwork)).to.deep.equal([{ reference: "#abcdef" }, undefined]);
      expect([...qxfArtworkBindings(xml).values()]).to.deep.equal(["#abcdef"]);
    }
  });

  it("keeps the native fallback and the other ranges readable when one private instruction is malformed", async () => {
    const xml = `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>Legacy</Model><Type>Other</Type>
      <Channel Name="Wheel">
        <Capability Min="0" Max="125" Preset="GoboMacro" Res1="first.svg">First<?light-gobo-image ref="bad"?></Capability>
        <Capability Min="126" Max="255" Preset="GoboMacro" Res1="second.svg">Second</Capability>
      </Channel><Mode Name="M"><Channel Number="0">Wheel</Channel></Mode></FixtureDefinition>`;
    writeFixtureFile(join(dataRoot, "fixtures", "legacy-art.qxf"), xml);
    expect(() => qxfArtworkBindings(xml)).to.throw(); // Mutation and archive validation still reject the bad instruction.
    const preview = await run("venue.library.mode", { manufacturer: "Test", model: "Legacy", mode: "M" }) as ModePreview;
    expect(preview.channels[0]?.ranges.map((r) => r.artwork)).to.deep.equal([{ reference: "first.svg" }, { reference: "second.svg" }]);
  });

  it("refuses a mode the definition does not have, naming those it has, and a fixture without a definition", async () => {
    const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "12 Channel" }));
    expect(e.message).to.contain("6 Channel (6)").and.contain("Pixel (9)");
    await run("venue.fixture.put", { fixture: { id: "ghost", name: "Fantôme", manufacturer: "Nobody", model: "Nothing", mode: "1", universe: 1, address: 300 } });
    expect((await refusal(run("venue.fixture.mode", { id: "ghost", mode: "2" }))).message).to.contain("définition manquante");
    expect(await run("venue.fixture.mode", { id: "par", mode: "6 Channel" })).to.deep.include({ unchanged: true });
  });

  it("previews the change without writing it, then carries looks and faders by channel name; show.revert takes it all back", async () => {
    await run("look.put", { look: look("prog", [{ fixture: "par", offset: 4 }, { fixture: "par", offset: 5 }], [[23, 100]]) });
    await run("fader.put", { fader: { id: "dim", name: "Gradateur", channels: [{ fixture: "par", offset: 0 }], level: 0.5 } });
    const preview = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel", dryRun: true })) as Plan;
    expect(preview.moved.map((m) => `${m.id}:${m.from}→${m.to}`)).to.deep.equal(["prog:4→6", "prog:5→7", "dim:0→1"]);
    expect(preview.lost).to.deep.equal([]);
    // 8 channels from U1.1 reach the bar's first channel: said, with where it would fit
    expect(preview.overlaps.join()).to.contain("Barre").and.contain("U1.8");
    expect(preview.freeAddress).to.equal(23);
    expect(par().mode).to.equal("6 Channel");
    // the overlap refuses it, unless forced; the bar moved away, it goes through
    expect((await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel" }))).message).to.contain("force: true");
    await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
    const done = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel" })) as Plan;
    expect(par().mode).to.equal("8 Channel");
    expect(plugin.runtime.looks.get("prog")!.channels!.targets).to.deep.equal([{ fixture: "par", offset: 6 }, { fixture: "par", offset: 7 }]);
    expect(plugin.runtime.faders.get("dim")!.channels).to.deep.equal([{ fixture: "par", offset: 1 }]);
    expect(done.proposal).to.be.a("string");
    await run("show.revert", { id: done.proposal });
    expect(par().mode).to.equal("6 Channel");
    expect(plugin.runtime.looks.get("prog")!.channels!.targets).to.deep.equal([{ fixture: "par", offset: 4 }, { fixture: "par", offset: 5 }]);
    expect(plugin.runtime.faders.get("dim")!.channels).to.deep.equal([{ fixture: "par", offset: 0 }]);
  });

  it("refuses losses unless forced, naming them; forced, a fader left with no channel goes, and comes back with the revert", async () => {
    await run("look.put", { look: look("prog", [{ fixture: "par", offset: 4 }, { fixture: "par", offset: 0 }], [[23, 255]]) });
    await run("fader.put", { fader: { id: "speed", name: "Vitesse", channels: [{ fixture: "par", offset: 5 }], level: 0.2 } });
    const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "Pixel" }));
    expect(e.message).to.contain("« Program »").and.contain("perdu").and.contain("Vitesse");
    expect(par().mode).to.equal("6 Channel");
    expect(plugin.runtime.looks.get("prog")!.channels!.targets).to.have.length(2);
    const done = (await run("venue.fixture.mode", { id: "par", mode: "Pixel", force: true })) as Plan;
    expect(done.emptied.map((x) => x.id)).to.deep.equal(["speed"]);
    expect(plugin.runtime.looks.get("prog")!.channels).to.deep.equal({ targets: [{ fixture: "par", offset: 0 }], steps: [[255]] });
    expect(plugin.runtime.faders.get("speed")).to.equal(undefined);
    await run("show.revert", { id: done.proposal });
    expect(plugin.runtime.faders.get("speed")!.channels).to.deep.equal([{ fixture: "par", offset: 5 }]);
    expect(plugin.runtime.looks.get("prog")!.channels!.steps).to.deep.equal([[23, 255]]);
  });

  it("keeps canvas heads known by their channels' names, and says which looks playing are restarted", async () => {
    await run("venue.fixture.put", { fixture: { ...par(), mode: "Pixel", address: 30 } });
    await run("venue.canvas.put", { canvas: { id: "pix", name: "Pixels", topology: "line", cells: 2, render: [{ from: 0, to: 0, targets: [{ fixture: "par", head: 0 }] }, { from: 1, to: 1, targets: [{ fixture: "par", head: 1 }] }] } });
    await run("look.put", { look: look("macro", [{ fixture: "par", offset: 0 }], [[200]]) });
    await run("look.go", { id: "macro" });
    const done = (await run("venue.fixture.mode", { id: "par", mode: "Pixel reversed" })) as Plan;
    // the heads are numbered by their names (« Red 1 » is head 1 wherever it sits): same sets, same heads
    expect(plugin.runtime.venue.canvases.get("pix")!.render.map((r) => r.targets[0]!.head)).to.deep.equal([0, 1]);
    expect(done.relaunched).to.deep.equal([]); // its only channel (Dimmer) stays where it was
    // back to 6 channels: no heads to match, the cells go dark (said), the dimmer stays
    const back = (await run("venue.fixture.mode", { id: "par", mode: "6 Channel", dryRun: true })) as Plan;
    expect(back.cellsWithoutRender).to.deep.equal([{ canvas: "pix", name: "Pixels", cells: [0, 1] }]);
    await run("look.put", { look: look("macro", [{ fixture: "par", offset: 7 }], [[200]]) });
    await run("look.go", { id: "macro" });
    expect(((await run("venue.fixture.mode", { id: "par", mode: "Pixel", dryRun: true })) as Plan).relaunched).to.deep.equal(["macro"]);
  });

  it("says when a halo correction no longer acts in the new mode", async () => {
    await run("venue.fixture.put", { fixture: { ...par(), mode: "Pixel", address: 30 } });
    await run("venue.fixture.heads.set", { fixture: "par", scope: "fixture", accent: ["Red 2", "Green 2", "Blue 2"] });
    const plan = (await run("venue.fixture.mode", { id: "par", mode: "6 Channel", dryRun: true })) as Plan;
    expect(plan.info.join()).to.contain("halo");
  });

  describe("on a venue shared with another show", () => {
    let other: string;
    beforeEach(async () => {
      await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
      other = ((await run("show.create", { name: "Deuxième", venue: "current", open: false })) as { id: string }).id;
      // the other show has a look on the par too, written in its folder
      const dir = join(dataRoot, "shows", other, "looks");
      mkdirSync(dir, { recursive: true });
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(dir, "theirs.json"), JSON.stringify({ ...look("theirs", [{ fixture: "par", offset: 4 }], [[50]]), timing: {} }));
    });
    const theirs = () => JSON.parse(readFileSync(join(dataRoot, "shows", other, "looks", "theirs.json"), "utf8")) as { channels: { targets: { offset: number }[] } };

    it("asks to choose, naming the other show; the preview says it", async () => {
      const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel" }));
      expect(e.message).to.contain("Deuxième").and.contain("copy").and.contain("all");
      expect(e.detail).to.deep.equal({ shared: ["Deuxième"] });
      expect(((await run("venue.fixture.mode", { id: "par", mode: "8 Channel", dryRun: true })) as Plan).sharedWith).to.deep.equal(["Deuxième"]);
      expect(par().mode).to.equal("6 Channel");
    });

    it("« all »: changes it for every show, the other show's looks carried over too, and taken back with the revert", async () => {
      const done = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "all" })) as Plan & { otherShows: { show: string; looks: number }[] };
      expect(done.otherShows).to.deep.equal([{ show: "Deuxième", looks: 1, faders: 0, lost: 0 }]);
      expect(theirs().channels.targets[0]!.offset).to.equal(6);
      await run("show.revert", { id: done.proposal });
      expect(theirs().channels.targets[0]!.offset).to.equal(4);
      expect(par().mode).to.equal("6 Channel");
    });

    it("« copy »: this show gets a venue of its own, the other keeps the old mode and its looks", async () => {
      const done = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "copy" })) as Plan & { detached?: boolean };
      expect(done.detached).to.equal(true);
      expect(par().mode).to.equal("8 Channel");
      const venues = (await run("venue.list")) as { id: string; shows: string[]; active: boolean }[];
      const original = venues.find((v) => v.shows.includes(other))!;
      expect(original.active).to.equal(false);
      expect((JSON.parse(readFileSync(join(dataRoot, "venues", original.id, "fixtures", "par.json"), "utf8")) as { mode: string }).mode).to.equal("6 Channel");
      expect(theirs().channels.targets[0]!.offset).to.equal(4);
    });

    it("« copy » refused because the output went live after the detach: nothing written, and it says the show stays on its copy", async () => {
      const router = (plugin as unknown as { router: { setStandby(on: boolean): void } }).router;
      router.setStandby(true);
      const commands = plugin.commands;
      const invoke = commands.invoke.bind(commands);
      commands.invoke = async (name, args, ctx) => {
        const result = await invoke(name, args, ctx);
        if (name === "show.venue.detach") router.setStandby(false);
        return result;
      };
      const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "copy", requireStandby: true }));
      expect(e.detail).to.deep.equal({ reason: "output-live", detached: true });
      expect(e.message).to.contain("copie");
      expect(par().mode).to.equal("6 Channel");
    });

    it("« copy » whose save fails as the output goes live: nothing is activated or reattached, the live state is left alone", async () => {
      const router = (plugin as unknown as { router: { setStandby(on: boolean): void } }).router;
      router.setStandby(true);
      const venueBefore = ((await run("venue.list")) as { id: string; active: boolean }[]).find((v) => v.active)!.id;
      let resets = 0;
      const runtime = plugin.runtime;
      const resetLive = runtime.resetLive.bind(runtime);
      runtime.resetLive = () => {
        resets++;
        resetLive();
      };
      // the save of the staged copy fails, and the output went live while it was running
      (plugin as unknown as { opts: { config: { set: () => Promise<void> } } }).opts.config.set = async () => {
        router.setStandby(false);
        throw new Error("disk full");
      };
      const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "copy", requireStandby: true }));
      expect(e.message).to.contain("disk full");
      expect(resets).to.equal(0); // the show was never moved, nor moved back: no reset, no startup snapshot recalled
      expect(((await run("venue.list")) as { id: string; active: boolean }[]).find((v) => v.active)!.id).to.equal(venueBefore);
      expect(par().mode).to.equal("6 Channel");
    });

    // the output goes live at the recovery write of the failed activation (2), or at the write of the move back (3)
    for (const liveAtWrite of [2, 3]) it(`« copy » whose activation fails, the output going live at write ${liveAtWrite}: the show stays on its copy, said, and nothing is reset again`, async () => {
      const router = (plugin as unknown as { router: { setStandby(on: boolean): void } }).router;
      router.setStandby(true);
      let resets = 0;
      const runtime = plugin.runtime;
      const resetLive = runtime.resetLive.bind(runtime);
      runtime.resetLive = () => {
        resets++;
        resetLive();
      };
      // the activation fails after the configuration named the copy: the recovery write then finds the output live
      (plugin as unknown as { reloadFromDisk: () => void }).reloadFromDisk = () => {
        throw new Error("reload failed");
      };
      const config = (plugin as unknown as { opts: { config: { set: () => Promise<void> } } }).opts.config;
      const set = config.set.bind(config);
      let writes = 0;
      config.set = async (...args: []) => {
        if (++writes === liveAtWrite) router.setStandby(false);
        return set(...args);
      };
      const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "copy", requireStandby: true }));
      expect(e.detail).to.deep.equal({ reason: "output-live", detached: true });
      expect(resets).to.equal(1); // the activation's own, none for a move back
      const venues = (await run("venue.list")) as { id: string; shows: string[]; active: boolean }[];
      expect(venues.find((v) => v.shows.includes(other))!.active).to.equal(false); // the other show kept the original, the open one is on the copy
      expect(par().mode).to.equal("6 Channel");
    });

    const activeVenue = async () => ((await run("venue.list")) as { id: string; active: boolean }[]).find((v) => v.active)!.id;

    it("« copy » with a loss and no force: refused before anything moves, the show still on the shared venue", async () => {
      const venueBefore = await activeVenue();
      await run("look.put", { look: look("prog", [{ fixture: "par", offset: 4 }], [[23]]) });
      await run("look.go", { id: "prog" });
      const preview = (await run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "copy", dryRun: true })) as Plan & { detach: { stopped: string[] } };
      expect(preview.detach.stopped).to.deep.equal(["prog"]); // reopened on the copy: what plays stops, said first
      expect((await refusal(run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "copy" }))).message).to.contain("force: true");
      expect(await activeVenue()).to.equal(venueBefore);
      expect(par().mode).to.equal("6 Channel");
      expect(plugin.runtime.isActive("prog")).to.equal(true);
    });

    it("« all »: a fader emptied in the other show goes from its folder and comes back with the revert; a later edit there is left alone", async () => {
      const { writeFileSync } = await import("node:fs");
      const faders = join(dataRoot, "shows", other, "faders");
      mkdirSync(faders, { recursive: true });
      writeFileSync(join(faders, "speed.json"), JSON.stringify({ id: "speed", name: "Vitesse", channels: [{ fixture: "par", offset: 5 }], level: 0 }));
      const preview = (await run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "all", dryRun: true })) as Plan & { otherShows: { lost: number }[] };
      expect(preview.emptied).to.deep.include({ show: "Deuxième", id: "speed", name: "Vitesse", usedBy: [] });
      expect(preview.otherShows[0]!.lost).to.equal(2); // their look's « Program », their fader
      const done = (await run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "all", force: true })) as Plan;
      const { existsSync } = await import("node:fs");
      expect(existsSync(join(faders, "speed.json"))).to.equal(false);
      // their look edited since (by hand here): the revert leaves it and says so
      writeFileSync(join(dataRoot, "shows", other, "looks", "theirs.json"), JSON.stringify({ ...look("theirs", [{ fixture: "par", offset: 0 }], [[99]]), timing: {} }));
      const back = (await run("show.revert", { id: done.proposal })) as { warnings?: string[] };
      expect(existsSync(join(faders, "speed.json"))).to.equal(true);
      expect(back.warnings!.join()).to.contain("Deuxième · theirs");
      expect(theirs().channels.targets[0]!.offset).to.equal(0);
    });

    const speedFader = () => {
      mkdirSync(join(dataRoot, "shows", other, "faders"), { recursive: true });
      writeFixtureFile(join(dataRoot, "shows", other, "faders", "speed.json"), JSON.stringify({ id: "speed", name: "Vitesse", channels: [{ fixture: "par", offset: 5 }], level: 0 }));
    };
    const emptiedSpeed = (plan: unknown) => (plan as { emptied: { id: string; usedBy: string[] }[] }).emptied.find((x) => x.id === "speed")!;

    it("« all »: says what uses a fader emptied in the other show", async () => {
      speedFader();
      const dir = join(dataRoot, "shows", other, "mappings");
      mkdirSync(dir, { recursive: true });
      writeFixtureFile(join(dir, "knob.json"), JSON.stringify({ id: "knob", label: "Molette", input: { type: "cc", channel: 1, number: 5 }, mode: "latch", on: { command: "fader.level", args: { id: "speed" } }, levelArg: "level" }));
      const preview = await run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "all", dryRun: true });
      expect(emptiedSpeed(preview).usedBy.join()).to.contain("Molette");
      expect((await refusal(run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "all" }))).message).to.contain("Molette");
    });

    it("« all »: usages that cannot be read in the other show are said, without refusing the preview", async () => {
      speedFader();
      const dir = join(dataRoot, "shows", other, "mappings");
      mkdirSync(dir, { recursive: true });
      writeFixtureFile(join(dir, "broken.json"), "{");
      const preview = (await run("venue.fixture.mode", { id: "par", mode: "Pixel", shared: "all", dryRun: true })) as Plan;
      expect(emptiedSpeed(preview).usedBy).to.deep.equal([]);
      expect(preview.info.join()).to.contain("Deuxième").and.contain("mappings/broken.json");
    });

    it("« all »: a look of the other show that cannot be read refuses unless forced, named", async () => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(dataRoot, "shows", other, "looks", "broken.json"), JSON.stringify({ id: "broken" }));
      const preview = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "all", dryRun: true })) as Plan & { unreadable: { show: string }[] };
      expect(preview.unreadable.map((u) => u.show)).to.deep.equal(["Deuxième"]);
      expect((await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "all" }))).message).to.contain("illisible");
      expect(par().mode).to.equal("6 Channel");
    });

    it("« all »: a write failing in the other show takes everything back, and the proposal is not left to apply", async () => {
      const { chmodSync } = await import("node:fs");
      const looksDir = join(dataRoot, "shows", other, "looks");
      chmodSync(looksDir, 0o555);
      try {
        const e = await refusal(run("venue.fixture.mode", { id: "par", mode: "8 Channel", shared: "all" }));
        expect(e.message).to.contain("rien n'a changé");
      } finally {
        chmodSync(looksDir, 0o755);
      }
      expect(par().mode).to.equal("6 Channel");
      expect(theirs().channels.targets[0]!.offset).to.equal(4);
      const proposals = (await run("show.proposals")) as { status: string }[];
      expect(proposals.map((p) => p.status)).to.deep.equal(["discarded"]);
    });
  });

  it("refuses an undo over what was edited since, naming it, unless forced; a live fader level is no edit", async () => {
    await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
    await run("look.put", { look: look("prog", [{ fixture: "par", offset: 4 }], [[23]]) });
    await run("fader.put", { fader: { id: "dim", name: "Gradateur", channels: [{ fixture: "par", offset: 0 }], level: 0.5 } });
    const done = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel" })) as Plan;
    await run("fader.level", { id: "dim", level: 0.9 });
    await run("look.put", { look: { ...plugin.runtime.looks.get("prog")!, name: "Programme renommé" } });
    await run("venue.fixture.put", { fixture: { ...par(), address: 50 } });
    const e = await refusal(run("show.revert", { id: done.proposal }));
    expect(e.message).to.contain("appareil « Par »").and.contain("look « Programme renommé »").and.contain("overwrite: true");
    expect((e.detail as { changed: { collection: string; id: string; name: string }[] }).changed).to.deep.equal([
      { collection: "fixtures", id: "par", name: "Par" },
      { collection: "looks", id: "prog", name: "Programme renommé" },
    ]);
    expect(par().mode).to.equal("8 Channel");
    await run("show.revert", { id: done.proposal, overwrite: true });
    expect(par()).to.include({ mode: "6 Channel", address: 1 });
  });

  describe("two fixtures sharing a look", () => {
    beforeEach(async () => {
      await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
      await run("venue.fixture.put", { fixture: { ...par(), id: "par2", name: "Par 2", address: 20 } });
      await run("look.put", { look: look("prog", [{ fixture: "par", offset: 4 }, { fixture: "par2", offset: 4 }], [[23, 55]]) });
    });
    const offsets = () => plugin.runtime.looks.get("prog")!.channels!.targets.map((t) => t.offset);

    it("refuses to take the first change back while a later one rewrote the look, even overwriting; in order, both go back", async () => {
      const a = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel" })) as Plan;
      const b = (await run("venue.fixture.mode", { id: "par2", mode: "8 Channel" })) as Plan;
      expect(offsets()).to.deep.equal([6, 6]);
      const e = await refusal(run("show.revert", { id: a.proposal }));
      expect(e.message).to.contain("défaire d'abord").and.contain("Par 2");
      expect((e.detail as { blockedBy: { id: string }[] }).blockedBy.map((x) => x.id)).to.deep.equal([b.proposal]);
      expect((await refusal(run("show.revert", { id: a.proposal, overwrite: true }))).detail).to.have.property("blockedBy");
      expect(offsets()).to.deep.equal([6, 6]); // nothing moved
      await run("show.revert", { id: b.proposal });
      await run("show.revert", { id: a.proposal });
      expect(offsets()).to.deep.equal([4, 4]);
      expect(par().mode).to.equal("6 Channel");
    });

    it("runs one mode change at a time, even on two different fixtures", async () => {
      const results = await Promise.allSettled([run("venue.fixture.mode", { id: "par", mode: "8 Channel" }), run("venue.fixture.mode", { id: "par2", mode: "8 Channel" })]);
      expect(results.map((r) => r.status)).to.deep.equal(["fulfilled", "rejected"]);
      expect(offsets()).to.deep.equal([6, 4]);
    });
  });

  it("an ordinary proposal's undo refused on its look puts its intention and its fader back too (nothing half undone)", async () => {
    await run("venue.canvas.put", { canvas: { id: "other", name: "Autre", topology: "line", cells: 1, render: [] } });
    await run("look.put", { look: { ...look("prog", [{ fixture: "par", offset: 4 }], [[23]]), canvas: "other" } });
    await run("fader.put", { fader: { id: "dim", name: "Gradateur", channels: [{ fixture: "par", offset: 0 }], level: 0.5 } });
    const proposed = (await run("show.propose", {
      changes: [
        { command: "look.put", args: { look: { ...plugin.runtime.looks.get("prog")!, name: "Programme bis" } } },
        { command: "intention.put", args: { intention: { id: "rideau-essai", label: "Rideau essai", colors: ["#ff0000"], energy: "pose" } } },
        { command: "fader.put", args: { fader: { ...plugin.runtime.faders.get("dim")!, name: "Gradateur bis" } } },
      ],
    })) as { id: string };
    await run("show.apply", { id: proposed.id });
    await run("venue.canvas.delete", { id: "other", force: true }); // the look cannot be put back as it was any more
    await refusal(run("show.revert", { id: proposed.id }));
    expect(plugin.runtime.looks.get("prog")!.name).to.equal("Programme bis");
    expect(plugin.runtime.faders.get("dim")!.name).to.equal("Gradateur bis");
    // the show's own intentions (the collection the proposal wrote)
    const intentions = plugin.runtime.store.collection("intentions", IntentionSchema);
    expect(intentions.get("rideau-essai")).to.not.equal(undefined);
  });

  it("puts everything back as it was when a put of the undo is refused midway (nothing half undone)", async () => {
    await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
    await run("venue.canvas.put", { canvas: { id: "other", name: "Autre", topology: "line", cells: 1, render: [] } });
    await run("look.put", { look: { ...look("prog", [{ fixture: "par", offset: 4 }], [[23]]), canvas: "other" } });
    const done = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel" })) as Plan;
    // the look's canvas goes meanwhile: the look cannot be put back as it was
    await run("venue.canvas.delete", { id: "other", force: true });
    const e = await refusal(run("show.revert", { id: done.proposal, overwrite: true }));
    expect(e.message).to.be.a("string");
    expect(par().mode).to.equal("8 Channel"); // the fixture taken back first is put back too
    expect(plugin.runtime.looks.get("prog")!.channels!.targets[0]!.offset).to.equal(6);
    const proposals = (await run("show.proposals")) as { id: string; status: string }[];
    expect(proposals.find((p) => p.id === done.proposal)!.status).to.equal("applied");
  });

  it("refuses a second change of the same fixture while one is running", async () => {
    await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
    const results = await Promise.allSettled([run("venue.fixture.mode", { id: "par", mode: "8 Channel" }), run("venue.fixture.mode", { id: "par", mode: "Pixel", force: true })]);
    expect(results.map((r) => r.status)).to.deep.equal(["fulfilled", "rejected"]);
    expect(String(((results[1] as PromiseRejectedResult).reason as Error).message)).to.contain("déjà en cours");
    expect(par().mode).to.equal("8 Channel");
  });

  it("says in the preview that the venue's other shows cannot be read, instead of refusing it", async () => {
    const { writeFileSync } = await import("node:fs");
    const other = ((await run("show.create", { name: "Abîmé", venue: "current", open: false })) as { id: string }).id;
    writeFileSync(join(dataRoot, "shows", other, "show.json"), "{ not json");
    const preview = (await run("venue.fixture.mode", { id: "par", mode: "Pixel reversed", dryRun: true })) as Plan & { othersUnreadable?: string };
    expect(preview.othersUnreadable).to.contain(other);
    expect((await refusal(run("venue.fixture.mode", { id: "par", mode: "Pixel reversed" }))).message).to.contain("force: true");
  });

  it("is not redone after its undo (its plan is read again by running it again)", async () => {
    await run("venue.fixture.put", { fixture: { ...plugin.runtime.venue.fixtures.get("bar")!, address: 100 } });
    const done = (await run("venue.fixture.mode", { id: "par", mode: "8 Channel" })) as Plan;
    await run("show.revert", { id: done.proposal });
    expect((await refusal(run("show.apply", { id: done.proposal }))).message).to.contain("ne se refait pas");
    expect(par().mode).to.equal("6 Channel");
  });

  it("takes a canvas back with the undo, a look playing on it included", async () => {
    await run("venue.fixture.put", { fixture: { ...par(), mode: "Pixel", address: 30 } });
    const render = [{ from: 0, to: 0, targets: [{ fixture: "par", head: 0 }] }, { from: 1, to: 1, targets: [{ fixture: "par", head: 1 }] }];
    await run("venue.canvas.put", { canvas: { id: "pix", name: "Pixels", topology: "line", cells: 2, render } });
    await run("look.put", { look: { id: "on-pix", name: "Sur les pixels", canvas: "pix", technique: { kind: "plat", color: "#ff0000" } } });
    await run("look.go", { id: "on-pix" });
    const done = (await run("venue.fixture.mode", { id: "par", mode: "6 Channel", force: true })) as Plan;
    expect(plugin.runtime.venue.canvases.get("pix")!.render).to.deep.equal([]);
    await run("show.revert", { id: done.proposal });
    expect(par().mode).to.equal("Pixel");
    expect(plugin.runtime.venue.canvases.get("pix")!.render).to.deep.equal(render);
  });

  describe("fixture.channel.mode", () => {
    const value = () => plugin.engine.output.get(1)[par().address - 1 + 4]!;

    it("tells two modes of one name apart by their first value, and refuses the name alone", async () => {
      await run("venue.fixture.put", { fixture: { ...par(), mode: "Pixel reversed", address: 30 } });
      const e = await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Macro", mode: "No function" }));
      expect(e.message).to.contain("No function (0–9), No function (246–255)").and.contain("min");
      expect(await run("fixture.channel.mode", { fixture: "par", channel: "Macro", mode: "No function", min: 246 })).to.include({ value: 250, output: 250, min: 246 });
      expect(await run("fixture.channel.mode", { fixture: "par", channel: "Macro", mode: "No function", min: 0 })).to.include({ value: 4 });
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Macro", mode: "No function", min: 5 }))).message).to.contain("ne commence à 5");
    });

    it("tells two variants of one name apart by their first value", async () => {
      await run("venue.fixture.put", { fixture: { ...par(), mode: "Pixel reversed", address: 30 } });
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Pulse", mode: "Pulse", variant: "Pulse slow" }))).message).to.contain("variantMin");
      expect(await run("fixture.channel.mode", { fixture: "par", channel: "Pulse", mode: "Pulse", variant: "Pulse slow", variantMin: 121 })).to.include({ value: 150, output: 150 });
      expect(await run("fixture.channel.mode", { fixture: "par", channel: "Pulse", mode: "Pulse", variant: "Pulse slow", variantMin: 10 })).to.include({ value: 35 });
    });

    it("says which DCA below full doses the channel's fader, never one at full, and which rule bounds it", async () => {
      const dca = (level: number) => ({ id: "doseur", name: "Doseur", members: { fixtures: [], groups: [], looks: [] }, master: { level, mute: false }, presets: { included: [], excluded: [] } });
      await run("group.put", { group: dca(1) });
      await run("fader.put", { fader: { id: "own-prog", name: "Programme", channels: [{ fixture: "par", offset: 4 }], level: 0, dca: "doseur" } });
      const atFull = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 2" })) as Record<string, unknown>;
      expect(atFull).to.include({ output: 55 });
      expect(atFull.dcas).to.equal(undefined);
      await run("group.put", { group: dca(0.5) });
      const half = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 2" })) as Record<string, unknown>;
      expect(half).to.deep.include({ output: 28, below: true, dcas: ["Doseur"] });
      await run("group.put", { group: dca(1) });
      await run("rule.put", { where: "show", rule: { id: "cap", name: "Plafond programme", scope: { fixture: "par" }, target: { channel: "Program" }, max: 30 } });
      const capped = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 2" })) as { output: number; below: boolean; clamps: { name?: string }[] };
      expect(capped).to.include({ output: 30, below: true });
      expect(capped.clamps.map((c) => c.name)).to.deep.equal(["Plafond programme"]);
    });

    it("names the fader holding the channel, not the look under it", async () => {
      await run("look.put", { look: look("low", [{ fixture: "par", offset: 4 }], [[150]]) });
      await run("look.go", { id: "low" });
      // two channels: not the panel's own fader of this channel
      await run("fader.put", { fader: { id: "high", name: "Haut", channels: [{ fixture: "par", offset: 4 }, { fixture: "bar", offset: 0 }], level: 220 / 255 } });
      const r = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 1" })) as { output: number; heldBy: { looks: unknown[]; faders: { id: string }[] } };
      expect(r.output).to.equal(220);
      expect(r.heldBy.looks).to.deep.equal([]);
      expect(r.heldBy.faders.map((x) => x.id)).to.deep.equal(["high"]);
    });

    it("under a blackout says the output is below, not that someone holds it", async () => {
      plugin.engine.setBlackout(true);
      const r = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 2" })) as Record<string, unknown>;
      expect(r).to.include({ output: 0, below: true, blackout: true });
      expect(r.heldBy).to.equal(undefined);
      plugin.engine.setBlackout(false);
    });

    it("sets a channel's mode and variant by name through its own fader, at the middle of the range", async () => {
      const r = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 2" })) as { fader: string; value: number; output: number; heldBy?: unknown };
      expect(r).to.include({ offset: 4, mode: "Auto", variant: "Auto 2", value: 55, output: 55 });
      expect(r.heldBy).to.equal(undefined);
      expect(plugin.runtime.faders.get(r.fader)!.channels).to.deep.equal([{ fixture: "par", offset: 4 }]);
      // the same fader again: the first variant when none is given; a continuous mode takes a value
      const again = (await run("fixture.channel.mode", { fixture: "par", offset: 4, mode: "sound" })) as { fader: string; value: number };
      expect(again).to.include({ fader: r.fader, value: 119 });
      expect(plugin.runtime.faders.list().filter((f) => f.channels[0]!.offset === 4)).to.have.length(1);
      expect(await run("fixture.channel.mode", { fixture: "par", channel: "Speed", mode: "Speed slow → fast", value: 128 })).to.include({ value: 128, output: 128 });
    });

    it("names the look holding the channel higher (highest takes precedence)", async () => {
      await run("look.put", { look: look("fade", [{ fixture: "par", offset: 4 }], [[230]]) });
      await run("look.go", { id: "fade" });
      const r = (await run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 1" })) as { output: number; heldBy?: { looks: { id: string }[] } };
      expect(r.output).to.equal(230);
      expect(value()).to.equal(230);
      expect(r.heldBy!.looks.map((l) => l.id)).to.deep.equal(["fade"]);
      await run("look.stop", { id: "fade" });
    });

    it("refuses an unknown mode, variant or channel, and a value for a mode that is not continuous", async () => {
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Laser" }))).message).to.contain("Auto (8–103), Sound (104–167)");
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", variant: "Auto 9" }))).message).to.contain("Auto 1, Auto 2, Auto 3");
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Nope", mode: "Auto" }))).message).to.contain("canal inconnu");
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Dimmer", mode: "Auto" }))).message).to.contain("pas de fonctions");
      expect((await refusal(run("fixture.channel.mode", { fixture: "par", channel: "Program", mode: "Auto", value: 30 }))).message).to.contain("continu");
    });

    it("lists the channel's modes in venue.fixture.channels, beside its flat ranges", async () => {
      const rows = (await run("venue.fixture.channels")) as { id: string; channels: { name: string; ranges?: unknown[]; modes?: { name: string; variants: unknown[]; continuous: boolean }[] }[] }[];
      const program = rows.find((r) => r.id === "par")!.channels.find((c) => c.name === "Program")!;
      expect(program.ranges).to.have.length(8);
      expect(program.modes!.map((m) => `${m.name}/${m.variants.length}`)).to.deep.equal(["No function/1", "Auto/3", "Sound/2", "Color fade/2"]);
    });
  });
});
