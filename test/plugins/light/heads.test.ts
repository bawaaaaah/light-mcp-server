import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inLang } from "../../../src/core/lang.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { composeTracks } from "../../../src/plugins/light/venue/tracks.js";
import { accentProblems, colourCeiling, functionAbove, functionAt, functionBetween, readRange, headsOf, partOf, plainColour } from "../../../src/plugins/light/venue/heads.js";
import { parseQxf } from "../../../src/plugins/light/venue/qxf-import.js";
import { emptyFrame, Venue, type ResolvedFixture } from "../../../src/plugins/light/venue/venue.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import { qxwToShow } from "../../../src/plugins/light/presets/qxw-to-show.js";
import type { QxwWorkspace } from "../../../src/plugins/light/presets/qxw-import.js";

const WASH = new URL("../../fixtures/wash-zones.qxf", import.meta.url);
const wash = () => parseQxf(readFileSync(WASH, "utf8"));
/** Zones 1-3 (RGBW) at offsets 2-13, the halo (RGB) at 14-16, its effect at 17. */
const ZONE = (z: number) => ({ red: 2 + 4 * (z - 1), green: 3 + 4 * (z - 1), blue: 4 + 4 * (z - 1), white: 5 + 4 * (z - 1) });
const HALO = { red: 14, green: 15, blue: 16 };

/** Two colours repeated out of any head, named so that no part can be told apart. */
const BLOB = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Blob</Model><Type>Color Changer</Type>
<Channel Name="Red A" Preset="IntensityRed"/><Channel Name="Green A" Preset="IntensityGreen"/><Channel Name="Red B" Preset="IntensityRed"/><Channel Name="Green B" Preset="IntensityGreen"/>
<Mode Name="4 Channel"><Channel Number="0">Red A</Channel><Channel Number="1">Green A</Channel><Channel Number="2">Red B</Channel><Channel Number="3">Green B</Channel></Mode></FixtureDefinition>`;

function makeVenue(): Venue {
  const dir = mkdtempSync(join(tmpdir(), "light-heads-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  copyFileSync(WASH, join(defs, "wash-zones.qxf"));
  copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(defs, "bar4.qxf"));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 });
  return venue;
}
const resolved = (v: Venue, id: string) => v.resolve(id) as ResolvedFixture;

describe("heads: deduced from the channel names, and the accent head", () => {
  it("tells a colour channel's part by its number and the words left once the colour is out", () => {
    expect(partOf("Red 2")).to.deep.equal({ words: "", number: 2 });
    expect(partOf("R1")).to.deep.equal({ words: "", number: 1 });
    expect(partOf("Halo Red")).to.deep.equal({ words: "halo" });
    expect(partOf("Zone 3 Blue")).to.deep.equal({ words: "zone", number: 3 });
  });

  it("deduces 4 heads from a definition without <Head>: the 3 numbered zones, then the halo as an accent", () => {
    const def = wash();
    const mode = def.modes[0]!;
    expect(mode.heads).to.deep.equal([]); // the definition is left as the file says
    const h = headsOf(def, mode);
    expect(h.deduced).to.equal(true);
    expect([...h.heads.entries()]).to.deep.equal([
      [0, ZONE(1)],
      [1, ZONE(2)],
      [2, ZONE(3)],
      [3, HALO],
    ]);
    expect([...h.accent]).to.deep.equal([3]);
    expect(h.escaped).to.deep.equal([]);
    // « no accent »: the halo is a fourth full head
    expect([...headsOf(def, mode, { accent: [] }).accent]).to.deep.equal([]);
    // a definition that declares its heads keeps them, none named as a halo
    const bar = parseQxf(readFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), "utf8"));
    const declared = headsOf(bar, bar.modes[0]!);
    expect([declared.deduced, declared.heads.size, declared.accent.size]).to.deep.equal([false, 4, 0]);
  });

  it("deduces a single main zone separately from the RGB halo in a reduced mode", () => {
    const def = wash();
    const extended = def.modes[0]!;
    const reduced = { ...extended, channels: extended.channels.slice(0, 6).concat(extended.channels.slice(14)) };
    const result = headsOf(def, reduced);
    expect([...result.heads.entries()]).to.deep.equal([[0, ZONE(1)], [1, { red: 6, green: 7, blue: 8 }]]);
    expect([...result.accent]).to.deep.equal([1]);
  });

  it("reports colours repeated out of any head when the names cannot be told apart", () => {
    const blob = parseQxf(BLOB);
    const h = headsOf(blob, blob.modes[0]!);
    expect([...h.heads.keys()]).to.deep.equal([-1]);
    expect(h.escaped).to.deep.equal([2, 3]);
  });

  it("paints the 3 zones and the halo for a whole-fixture colour, and lets a look paint each apart", () => {
    const v = makeVenue();
    const frame = emptyFrame();
    frame.colors.set("wash", new Map([[-1, { red: 1, blue: 0.5 }]]));
    const buf = new Uint8Array(512);
    expect(v.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" })).to.deep.equal([]);
    for (const z of [1, 2, 3]) expect([buf[ZONE(z).red], buf[ZONE(z).blue], buf[ZONE(z).white]]).to.deep.equal([255, 128, 0]);
    expect([buf[HALO.red], buf[HALO.blue]]).to.deep.equal([255, 128]);
    // zone 2 alone, another colour on the halo
    const own = emptyFrame();
    own.colors.set("wash", new Map([[1, { green: 1 }], [3, { blue: 1 }]]));
    const out = new Uint8Array(512);
    v.toDmx(own, [out], new Map(), { now: 0, merge: "last" });
    expect([out[ZONE(1).green], out[ZONE(2).green], out[HALO.green], out[HALO.blue]]).to.deep.equal([0, 255, 0, 255]);
  });

  it("lets an unpainted halo follow the brightest of the zones the look paints, unless told not to", () => {
    const v = makeVenue();
    const sheet = () => new Map([["wash", new Map([[0, { red: 1 }], [2, { green: 0.5 }]])]]);
    const look = sheet();
    v.followAccents(look); // per look, before any merge
    expect(look.get("wash")!.get(3)).to.deep.equal({ red: 1, green: 0.5 });
    const frame = emptyFrame();
    frame.colors = look;
    const buf = new Uint8Array(512);
    v.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
    expect([buf[HALO.red], buf[HALO.green], buf[HALO.blue]]).to.deep.equal([255, 128, 0]);
    // a whole-fixture colour is spelt out on every head, the halo included
    const whole = new Map([["wash", new Map([[-1, { blue: 1 }]])]]);
    v.followAccents(whole);
    expect([...whole.get("wash")!.keys()]).to.deep.equal([0, 1, 2, 3]);
    // follow false: neither the zones' colour nor a whole-fixture colour reaches the halo
    v.fixtures.put({ ...v.fixtures.get("wash")!, overrides: { heads: { follow: false } } });
    const off = sheet();
    v.followAccents(off);
    expect(off.get("wash")!.has(3)).to.equal(false);
    const offWhole = new Map([["wash", new Map([[-1, { blue: 1 }]])]]);
    v.followAccents(offWhole);
    expect([...offWhole.get("wash")!.keys()]).to.deep.equal([0, 1, 2]);
    const raw = emptyFrame(); // a whole-fixture colour straight to the output does not reach it either
    raw.colors.set("wash", new Map([[-1, { blue: 1 }]]));
    const dark = new Uint8Array(512);
    v.toDmx(raw, [dark], new Map(), { now: 0, merge: "last" });
    expect([dark[ZONE(1).blue], dark[HALO.blue]]).to.deep.equal([255, 0]);
  });

  it("leaves the halo out of the preview and of what lights the fixture", () => {
    const v = makeVenue();
    const buf = new Uint8Array(512);
    buf[0] = 255;
    buf[ZONE(2).red] = 255;
    buf[HALO.blue] = 255;
    expect(v.displayColors([buf]).wash).to.deep.equal(["#000000", "#ff0000", "#000000"]); // 3 zones, no halo
    expect(v.lightsBody("wash", [3])).to.equal(false);
    expect(v.lightsBody("wash", [3, 0])).to.equal(true);
    expect(v.lightsBody("wash", [-1])).to.equal(true);
  });

  it("fades a raw look on a zone-2 offset by its colours, and keeps the halo's effect a machine (non-regression)", () => {
    const v = makeVenue();
    // before T21 Red 2 was no colour offset: written verbatim (200) and its look's weight dosed the dimmer (128)
    const frame = emptyFrame();
    frame.raw.set("wash", new Map([[ZONE(2).red, [{ value: 200, weight: 0.5, look: "scene", sheet: "scene" }]]]));
    const buf = new Uint8Array(512);
    v.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
    expect(buf[ZONE(2).red]).to.equal(100); // from black to 200 with the look's weight
    expect(buf[0]).to.equal(255); // the look doses itself by its colours: the dimmer is left alone
    // the halo's colour fades the same way but doses nothing; its effect channel stays a machine
    const halo = emptyFrame();
    halo.raw.set("wash", new Map([[HALO.red, [{ value: 200, weight: 0.5, look: "halo", sheet: "halo" }]]]));
    const hb = new Uint8Array(512);
    v.toDmx(halo, [hb], new Map(), { now: 0, merge: "last" });
    expect([hb[HALO.red], hb[0]]).to.deep.equal([100, 255]);
    const effect = emptyFrame();
    effect.raw.set("wash", new Map([[17, [{ value: 200, weight: 0.5, look: "rainbow", sheet: "rainbow" }]]]));
    const eb = new Uint8Array(512);
    v.toDmx(effect, [eb], new Map(), { now: 0, merge: "last" });
    expect([eb[17], eb[0]]).to.deep.equal([200, 128]); // verbatim, and its weight doses the dimmer
  });

  it("takes the accent from the model's correction, then from the fixture's own", () => {
    const v = makeVenue();
    v.fixtures.put({ id: "wash-2", name: "Wash 2", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 30 });
    v.models.put({ id: modelKey("Test", "Wash Zones"), manufacturer: "Test", model: "Wash Zones", overrides: { heads: { accent: ["Red 3", "Green 3", "Blue 3", "White 3"] } } });
    for (const id of ["wash", "wash-2"]) {
      const r = resolved(v, id);
      // zone 3 is the accent now, the halo a full head; their numbers do not move (canvases keep their zones)
      expect([...r.accent], id).to.deep.equal([2]);
      expect(r.heads.get(2)).to.deep.equal(ZONE(3));
      expect(r.heads.get(3)).to.deep.equal(HALO);
    }
    v.fixtures.put({ ...v.fixtures.get("wash-2")!, overrides: { heads: { accent: [] } } });
    expect([...resolved(v, "wash-2").accent]).to.deep.equal([]);
    expect([...resolved(v, "wash").accent]).to.deep.equal([2]);
    // the fixture's own correction is merged field by field over its model's: follow alone keeps the model's accent
    v.fixtures.put({ ...v.fixtures.get("wash-2")!, overrides: { heads: { follow: false } } });
    expect([[...resolved(v, "wash-2").accent], resolved(v, "wash-2").follow]).to.deep.equal([[2], false]);
  });
});

describe("heads: commands, canvas, show check and QLC+ import", () => {
  function plugin() {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-heads-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(WASH, join(dataRoot, "fixtures", "wash-zones.qxf"));
    writeFileSync(join(dataRoot, "fixtures", "blob.qxf"), BLOB);
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    return { run, render: () => p.runtime.render([new Uint8Array(512)]) };
  }

  it("makes one canvas cell per zone, none for the halo", async () => {
    const { run } = plugin();
    await run("venue.fixture.put", { fixture: { id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 } });
    const canvas = (await run("venue.canvas.auto", { id: "c", name: "C", fixtures: ["wash"] })) as { cells: number; render: { targets: { head: number }[] }[] };
    expect(canvas.cells).to.equal(3);
    expect(canvas.render.map((r) => r.targets[0]!.head)).to.deep.equal([0, 1, 2]);
  });

  it("sets and clears the accent per model and per fixture", async () => {
    const { run } = plugin();
    for (const [id, address] of [["wash", 1], ["wash-2", 30]] as const) await run("venue.fixture.put", { fixture: { id, name: id, manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address } });
    type Heads = { deduced: boolean; heads: { head: number; accent: boolean; channels: { name: string }[] }[]; overrides: { model?: unknown; fixture?: unknown } };
    const accentOf = async (fixture: string) => ((await run("venue.fixture.heads", { fixture })) as Heads).heads.filter((h) => h.accent).map((h) => h.channels.map((c) => c.name).join("+"));
    const first = (await run("venue.fixture.heads", { fixture: "wash" })) as Heads;
    expect(first.deduced).to.equal(true);
    expect(await accentOf("wash")).to.deep.equal(["Halo Red+Halo Green+Halo Blue"]);
    // the model: no accent at all
    await run("venue.fixture.heads.set", { fixture: "wash", accent: [] });
    expect(await accentOf("wash-2")).to.deep.equal([]);
    // this fixture: zone 1 is its accent
    const set = (await run("venue.fixture.heads.set", { fixture: "wash-2", scope: "fixture", accent: ["Red 1", "Green 1", "Blue 1", "White 1"] })) as Heads;
    expect(set.overrides).to.deep.equal({ model: { accent: [] }, fixture: { accent: ["Red 1", "Green 1", "Blue 1", "White 1"] } });
    expect(await accentOf("wash-2")).to.deep.equal(["Red 1+Green 1+Blue 1+White 1"]);
    expect(await accentOf("wash")).to.deep.equal([]);
    await run("venue.fixture.heads.clear", { fixture: "wash-2", scope: "fixture" });
    expect(await accentOf("wash-2")).to.deep.equal([]); // the model's again
    await run("venue.fixture.heads.clear", { fixture: "wash" });
    expect(await accentOf("wash-2")).to.deep.equal(["Halo Red+Halo Green+Halo Blue"]); // found by its name again
    let refused = "";
    await run("venue.fixture.heads.set", { fixture: "wash", accent: ["Halo Effect"] }).catch((e: Error) => (refused = e.message));
    expect(refused).to.contain("Halo Effect");
    // part of a head: refused, naming the head
    await run("venue.fixture.heads.set", { fixture: "wash", accent: ["Halo Red", "Halo Green"] }).catch((e: Error) => (refused = e.message));
    expect(refused).to.contain("Halo Red, Halo Green, Halo Blue");
    // every head: refused rather than saved and undone (all accents are full heads)
    refused = "";
    const all = [1, 2, 3].flatMap((z) => [`Red ${z}`, `Green ${z}`, `Blue ${z}`, `White ${z}`]).concat(["Halo Red", "Halo Green", "Halo Blue"]);
    await run("venue.fixture.heads.set", { fixture: "wash", accent: all }).catch((e: Error) => (refused = e.message));
    expect(refused).to.match(/toutes les têtes|every head/);
    expect(((await run("venue.fixture.heads", { fixture: "wash" })) as Heads).overrides).to.deep.equal({});
    // follow: null goes back to the default; the model's view says how many fixtures it reaches
    await run("venue.fixture.heads.set", { fixture: "wash", follow: false });
    type View = Heads & { follow: boolean; model: { fixtures: number; follow: boolean; heads: { accent: boolean }[] } };
    const off = (await run("venue.fixture.heads", { fixture: "wash" })) as View;
    expect([off.follow, off.model.follow, off.model.fixtures, off.overrides]).to.deep.equal([false, false, 2, { model: { follow: false } }]);
    const back = (await run("venue.fixture.heads.set", { fixture: "wash", follow: null })) as View;
    expect([back.follow, back.overrides]).to.deep.equal([true, {}]);
    // the model's list stays the model's when the fixture has its own correction
    await run("venue.fixture.heads.set", { fixture: "wash-2", scope: "fixture", accent: [] });
    const own = (await run("venue.fixture.heads", { fixture: "wash-2" })) as View;
    expect([own.heads.some((h) => h.accent), own.model.heads.some((h) => h.accent)]).to.deep.equal([false, true]);
  });

  it("says the ceiling of a capped colour channel in the heads, the channels, dmx.explain and the show check", async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-heads-cap-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    writeFileSync(
      join(dataRoot, "fixtures", "sr.qxf"),
      `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>SR</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel></Mode></FixtureDefinition>`,
    );
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    await run("venue.fixture.put", { fixture: { id: "f", name: "F", manufacturer: "Test", model: "SR", mode: "M", universe: 1, address: 1 } });
    const heads = (await run("venue.fixture.heads", { fixture: "f" })) as { heads: { channels: { name: string; ceiling?: number }[] }[] };
    expect(heads.heads[0]!.channels).to.deep.include({ offset: 0, name: "Red", color: "red", ceiling: 127 });
    expect(heads.heads[0]!.channels.find((c) => c.name === "Green")).to.not.have.property("ceiling");
    const channels = (await run("venue.fixture.channels")) as { id: string; channels: { name: string; ceiling?: number }[] }[];
    expect(channels.find((f) => f.id === "f")!.channels.map((c) => c.ceiling)).to.deep.equal([127, undefined]);
    const e = (await run("dmx.explain", { universe: 1, channel: 1 })) as { ceiling?: { value: number; above?: string } };
    expect(e.ceiling).to.deep.equal({ value: 127, above: "Strobe" });
    expect(((await run("dmx.explain", { universe: 1, channel: 2 })) as { ceiling?: unknown }).ceiling).to.equal(undefined);
    // a fader running the whole travel, a raw look value above the ceiling: said; within it: not
    await run("fader.put", { fader: { id: "wide", name: "Wide", channels: [{ fixture: "f", offset: 0 }], level: 0 } });
    await run("fader.put", { fader: { id: "kept", name: "Kept", channels: [{ fixture: "f", offset: 0 }], level: 0, range: { min: 0, max: 127 } } });
    await run("venue.canvas.auto", { id: "c", name: "C", fixtures: ["f"] });
    const machine = (id: string, value: number) => ({ id, name: id, canvas: "c", technique: { kind: "aucune" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, channels: { targets: [{ fixture: "f", offset: 0 }], steps: [[value]] } });
    await run("look.put", { look: { ...machine("strobe", 100), channels: { targets: [{ fixture: "f", offset: 0 }], steps: [[200], [100], [250]] } } });
    await run("look.put", { look: machine("sage", 100) });
    await run("look.put", { look: machine("function", 200) }); // wholly above: chosen on purpose, nothing said
    // dmx.explain: a look writing a function there is undosed, one writing a level is dosed like a raw colour
    type Why = { intensity?: { dosesRaw?: true }; rawLooks: { id: string; level?: number }[] };
    // both looks sit in a group at 0.5: the level reaches the one writing a colour level, not the one writing a function
    await run("group.put", { group: { id: "half", name: "Half", members: { fixtures: [], looks: [], groups: [] }, master: { level: 0.5, mute: false }, presets: { included: ["sage", "function"], excluded: [] } } });
    await run("look.go", { id: "function" });
    const fn = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why;
    expect(fn.intensity).to.not.have.property("dosesRaw");
    expect(fn.rawLooks).to.deep.equal([{ id: "function", name: "function" }].map(({ id }) => ({ id, name: id })));
    await run("look.stop", { id: "function" });
    await run("look.go", { id: "sage" });
    const level = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why;
    expect(level.intensity).to.have.property("dosesRaw", true);
    expect(level.rawLooks.map((l) => [l.id, l.level])).to.deep.equal([["sage", 0.5]]);
    await run("look.stop", { id: "sage" });
    await run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 0, range: { min: 128, max: 255 } } }); // wholly above: chosen on purpose, nothing said
    const lint = (await run("show.lint")) as { issues: { level: string; where: string; message: string }[] };
    const capped = lint.issues.filter((i) => i.message.includes("plafond 127"));
    expect(capped.map((i) => i.where).sort()).to.deep.equal(["fader wide", "look strobe"]);
    expect(capped[0]!.level).to.equal("attention");
    expect(capped.find((i) => i.where === "fader wide")!.message).to.equal("F · Red : la plage monte à 255, au-dessus du plafond 127 (« Strobe ») : une fonction (strobe, programme…) se lance");
    expect(capped.find((i) => i.where === "look strobe")!.message).to.equal("F · Red : la valeur brute monte à 250, au-dessus du plafond 127 (« Strobe ») : une fonction (strobe, programme…) se lance");
  });

  it("names, in the show check, the range that holds the highest value a look writes, in French and in English", async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-heads-name-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    writeFileSync(
      join(dataRoot, "fixtures", "sr3.qxf"),
      `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>SR3</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="191">Strobe</Capability><Capability Min="192" Max="255">Sound</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel></Mode></FixtureDefinition>`,
    );
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    await run("venue.fixture.put", { fixture: { id: "f", name: "F", manufacturer: "Test", model: "SR3", mode: "M", universe: 1, address: 1 } });
    await run("venue.canvas.auto", { id: "c", name: "C", fixtures: ["f"] });
    await run("look.put", { look: { id: "l", name: "l", canvas: "c", technique: { kind: "aucune" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, channels: { targets: [{ fixture: "f", offset: 0 }], steps: [[100], [220]] } } });
    const message = async (lang: "fr" | "en") => {
      const lint = (await inLang(lang, () => run("show.lint"))) as { issues: { where: string; message: string }[] };
      return lint.issues.find((i) => i.where === "look l")!.message;
    };
    expect(await message("fr")).to.equal("F · Red : la valeur brute monte à 220, au-dessus du plafond 127 (« Sound ») : une fonction (strobe, programme…) se lance");
    expect(await message("en")).to.equal("F · Red: the raw value goes up to 220, above the 127 ceiling (“Sound”): a function (strobe, program…) starts");
  });

  it("crosses the ceiling without claiming a function the look's values never reach", async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-heads-gap-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    writeFileSync(
      join(dataRoot, "fixtures", "gap.qxf"),
      `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Gap</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="100">Red</Capability><Capability Min="110" Max="200">Red</Capability><Capability Min="201" Max="255">Strobe</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel></Mode></FixtureDefinition>`,
    );
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    await run("venue.fixture.put", { fixture: { id: "f", name: "F", manufacturer: "Test", model: "Gap", mode: "M", universe: 1, address: 1 } });
    await run("venue.canvas.auto", { id: "c", name: "C", fixtures: ["f"] });
    await run("look.put", { look: { id: "l", name: "l", canvas: "c", technique: { kind: "aucune" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, channels: { targets: [{ fixture: "f", offset: 0 }], steps: [[80], [150]] } } });
    await run("fader.put", { fader: { id: "gap", name: "Gap", channels: [{ fixture: "f", offset: 0 }], level: 0, range: { min: 0, max: 150 } } });
    const message = async (lang: "fr" | "en", where = "look l") => ((await inLang(lang, () => run("show.lint"))) as { issues: { where: string; message: string }[] }).issues.find((i) => i.where === where)!.message;
    expect(await message("fr", "fader gap")).to.equal("F · Red : la plage monte à 150, au-dessus du plafond 100");
    expect(await message("en", "fader gap")).to.equal("F · Red: the range goes up to 150, above the 100 ceiling");
    expect(await message("fr")).to.equal("F · Red : la valeur brute monte à 150, au-dessus du plafond 100");
    expect(await message("en")).to.equal("F · Red: the raw value goes up to 150, above the 100 ceiling");
  });

  it("looks at every step of a look and at the whole travel of a fader for a function, not only at the highest value", async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-heads-steps-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    writeFileSync(
      join(dataRoot, "fixtures", "mid.qxf"),
      `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Mid</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="191">Strobe</Capability><Capability Min="192" Max="255">Red</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel></Mode></FixtureDefinition>`,
    );
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    await run("venue.fixture.put", { fixture: { id: "f", name: "F", manufacturer: "Test", model: "Mid", mode: "M", universe: 1, address: 1 } });
    await run("venue.canvas.auto", { id: "c", name: "C", fixtures: ["f"] });
    await run("look.put", { look: { id: "l", name: "l", canvas: "c", technique: { kind: "aucune" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, channels: { targets: [{ fixture: "f", offset: 0 }], steps: [[0], [160], [220]] } } });
    await run("fader.put", { fader: { id: "travel", name: "Travel", channels: [{ fixture: "f", offset: 0 }], level: 0, range: { min: 0, max: 220 } } });
    const message = async (where: string) => ((await inLang("fr", () => run("show.lint"))) as { issues: { where: string; message: string }[] }).issues.find((i) => i.where === where)!.message;
    expect(await message("look l")).to.equal("F · Red : la valeur brute monte à 220, au-dessus du plafond 127 (« Strobe ») : une fonction (strobe, programme…) se lance");
    expect(await message("fader travel")).to.equal("F · Red : la plage monte à 220, au-dessus du plafond 127 (« Strobe ») : une fonction (strobe, programme…) se lance");
  });

  it("warns in the show check about colours repeated out of any head, once per model", async () => {
    const { run } = plugin();
    await run("venue.fixture.put", { fixture: { id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 } });
    for (const [id, address] of [["blob-a", 100], ["blob-b", 110]] as const) await run("venue.fixture.put", { fixture: { id, name: id, manufacturer: "Test", model: "Blob", mode: "4 Channel", universe: 1, address } });
    const lint = (await run("show.lint")) as { issues: { level: string; where: string; message: string }[] };
    const escaping = lint.issues.filter((i) => i.message.includes("hors de toute tête"));
    expect(escaping).to.have.length(1); // the wash's zones are deduced: only the blob
    expect(escaping[0]!.where).to.equal("projecteur blob-a, blob-b");
    expect(escaping[0]!.level).to.equal("info"); // often meant so (a mono pixel, an extra channel)
    expect(escaping[0]!.message).to.contain("Red B, Green B");
    expect(escaping[0]!.message).to.contain("« … 1 », « … 2 »"); // numbering works in any language
  });

  it("says which head and whether it is the halo in dmx.explain", async () => {
    const { run, render } = plugin();
    await run("venue.fixture.put", { fixture: { id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 } });
    const zone = (await run("dmx.explain", { universe: 1, channel: 1 + ZONE(2).red })) as { fixture: { head?: number; accent?: boolean } };
    expect([zone.fixture.head, zone.fixture.accent]).to.deep.equal([1, undefined]);
    const halo = (await run("dmx.explain", { universe: 1, channel: 1 + HALO.red })) as { fixture: { head?: number; accent?: boolean } };
    expect([halo.fixture.head, halo.fixture.accent]).to.deep.equal([3, true]);
    // the look painting zone 2 is named on zone 2 and on the halo that follows it, not on zone 1
    await run("venue.canvas.put", { canvas: { id: "z2", name: "Z2", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "wash", head: 1 }] }] } });
    await run("look.put", { look: { id: "rouge", name: "Rouge", canvas: "z2", technique: { kind: "plat", color: "#ff0000" } } });
    await run("look.go", { id: "rouge" });
    render();
    type Why = { paintingLooks?: { name: string }[] };
    const names = async (offset: number) => (((await run("dmx.explain", { universe: 1, channel: 1 + offset })) as Why).paintingLooks ?? []).map((l) => l.name);
    expect([await names(ZONE(2).red), await names(HALO.red), await names(ZONE(1).red)]).to.deep.equal([["Rouge"], ["Rouge"], []]);
    // a whole-fixture look launched after it covers it (looksMerge « last »), and a look stopped with an exit fade is leaving
    await run("venue.canvas.put", { canvas: { id: "all", name: "All", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "wash", head: -1 }] }] } });
    await run("look.put", { look: { id: "bleu", name: "Bleu", canvas: "all", technique: { kind: "plat", color: "#0000ff" } } });
    await run("look.go", { id: "bleu" });
    render();
    type Painting = { paintingLooks?: { name: string; covered?: true; leaving?: true }[] };
    const why = async (offset: number) => ((await run("dmx.explain", { universe: 1, channel: 1 + offset })) as Painting).paintingLooks;
    expect(await why(ZONE(2).red)).to.deep.equal([{ id: "rouge", name: "Rouge", covered: true }, { id: "bleu", name: "Bleu" }]);
    expect(await why(ZONE(1).red)).to.deep.equal([{ id: "bleu", name: "Bleu" }]);
    await run("look.put", { look: { id: "bleu", name: "Bleu", canvas: "all", technique: { kind: "plat", color: "#0000ff" }, timing: { exitFade: 10 } } });
    await run("look.stop", { id: "bleu" });
    render();
    expect(await why(ZONE(2).red)).to.deep.equal([{ id: "bleu", name: "Bleu", leaving: true }, { id: "rouge", name: "Rouge" }]);
  });

  it("names in dmx.explain only the looks that paint the head now: not a look of raw channels, nor a step's empty cells", async () => {
    const { run, render } = plugin();
    await run("venue.fixture.put", { fixture: { id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 } });
    await run("venue.canvas.put", { canvas: { id: "zones", name: "Zones", cells: 3, render: [0, 1, 2].map((i) => ({ from: i, to: i, targets: [{ fixture: "wash", head: i }] })) } });
    await run("look.put", { look: { id: "rouge", name: "Rouge", canvas: "zones", technique: { kind: "plat", color: "#ff0000" } } });
    // on the same canvas, later: a look that only holds a raw channel, and steps painting zone 1 alone (zone 2 dark, zone 3 left empty)
    await run("look.put", { look: { id: "brut", name: "Brut", canvas: "zones", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "wash", offset: 17 }], steps: [[200]] } } });
    await run("look.put", { look: { id: "pas", name: "Pas", canvas: "zones", technique: { kind: "pas", steps: [["#00ff00", "-", ""]] } } });
    for (const id of ["rouge", "brut", "pas"]) await run("look.go", { id });
    render();
    type Painting = { paintingLooks?: { name: string; covered?: true }[] };
    const why = async (offset: number) => (((await run("dmx.explain", { universe: 1, channel: 1 + offset })) as Painting).paintingLooks ?? []).map((l) => `${l.name}${l.covered ? " (covered)" : ""}`);
    expect(await why(ZONE(1).red)).to.deep.equal(["Rouge (covered)", "Pas"]);
    expect(await why(ZONE(2).red)).to.deep.equal(["Rouge (covered)", "Pas"]); // « - » paints black: it covers
    expect(await why(ZONE(3).red)).to.deep.equal(["Rouge"]); // before: « Rouge (covered) », « Brut (covered) », « Pas »
  });

  it("keeps a QLC+ workspace fixture without <Head> aimed whole (-1)", () => {
    const ws: QxwWorkspace = {
      qlcVersion: "4",
      fixtures: [{ id: 0, name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 0, address: 0, channels: 18 }],
      functions: new Map(),
      widgets: [],
      soloFrames: [],
      fixtureGroups: [{ id: 1, name: "All", width: 1, height: 1, heads: [{ x: 0, y: 0, fixture: 0, head: 0 }] }],
    };
    const p = qxwToShow(ws, [wash()]);
    expect(p.canvas!.render.map((r) => r.targets[0]!.head)).to.deep.equal([-1]);
  });
});

/** A definition from channel names and presets (« Red » → IntensityRed; none: a speed channel), its modes listing channel names, and declared heads (names). */
function qxf(model: string, channels: [string, string?][], modes: { name: string; channels: string[]; heads?: string[][] }[] = [{ name: "Mode", channels: channels.map(([n]) => n) }]): string {
  const chans = channels.map(([n, p]) => (p ? `<Channel Name="${n}" Preset="Intensity${p}"/>` : `<Channel Name="${n}"><Group Byte="0">Speed</Group></Channel>`)).join("");
  const mode = (m: (typeof modes)[number]) =>
    `<Mode Name="${m.name}">${m.channels.map((n, i) => `<Channel Number="${i}">${n}</Channel>`).join("")}${(m.heads ?? []).map((h) => `<Head>${h.map((n) => `<Channel>${m.channels.indexOf(n)}</Channel>`).join("")}</Head>`).join("")}</Mode>`;
  return `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Color Changer</Type>${chans}${modes.map(mode).join("")}</FixtureDefinition>`;
}
/** Each head's channel names (accent ones starred), as headsOf finds them in a mode. */
function headNames(xml: string, overrides?: Parameters<typeof headsOf>[2], modeIndex = 0): string[] {
  const def = parseQxf(xml);
  const mode = def.modes[modeIndex]!;
  const h = headsOf(def, mode, overrides);
  return [...h.heads].map(([i, comps]) => `${h.accent.has(i) ? "*" : ""}${i}:${Object.values(comps).map((o) => mode.channels[o]).join("/")}`);
}

describe("heads: a cautious deduction", () => {
  it("keeps one colour for a fixture that repeats no colour component (RGB+UV, CMY+CTO, RGB+emulated white)", () => {
    expect(headNames(qxf("RGB UV", [["Red", "Red"], ["Green", "Green"], ["Blue", "Blue"], ["U.V.", "UV"]]))).to.deep.equal(["-1:Red/Green/Blue/U.V."]);
    expect(headNames(qxf("CMY CTO", [["Cyan", "Cyan"], ["Magenta", "Magenta"], ["Yellow", "Yellow"], ["CTO"]]))).to.deep.equal(["-1:Cyan/Magenta/Yellow"]);
    expect(headNames(qxf("RGB Emulated", [["Red", "Red"], ["Green", "Green"], ["Blue", "Blue"], ["Emulated White", "White"]]))).to.deep.equal(["-1:Red/Green/Blue/Emulated White"]);
  });

  it("keeps one colour when the parts are no zones: more parts than repetitions, or a lone colour beside full zones", () => {
    // single-colour LEDs numbered as pixels: 8 parts, each component twice
    const pixels = ["Red", "Green", "Blue", "White", "Red", "Green", "Blue", "White"].map((c, i): [string, string] => [`${c} (Pixel ${i + 1})`, c]);
    expect(headNames(qxf("Octa", pixels))).to.have.length(1);
    // a lone red beside one RGB part, with no two parts alike
    const lone = parseQxf(qxf("Lone", [["Red 1", "Red"], ["Red 2", "Red"], ["Green 2", "Green"], ["Blue 2", "Blue"]]));
    const h = headsOf(lone, lone.modes[0]!);
    expect([[...h.heads.keys()], h.deduced]).to.deep.equal([[-1], false]);
    expect(h.escaped.map((o) => lone.modes[0]!.channels[o])).to.deep.equal(["Red 2"]);
  });

  it("keeps zones alike and leaves a lone colour beside them out of any head (4 RGBW spots + a UV dimmer)", () => {
    const spots = [1, 2, 3, 4].flatMap((n): [string, string][] => [[`Spot ${n} Red`, "Red"], [`Spot ${n} Green`, "Green"], [`Spot ${n} Blue`, "Blue"], [`Spot ${n} White`, "White"]]);
    const def = parseQxf(qxf("Spots UV", [...spots, ["UV Dimmer", "UV"]]));
    const h = headsOf(def, def.modes[0]!);
    expect(h.deduced).to.equal(true);
    expect(headNames(qxf("Spots UV", [...spots, ["UV Dimmer", "UV"]]))).to.deep.equal([1, 2, 3, 4].map((n) => `${n - 1}:Spot ${n} Red/Spot ${n} Green/Spot ${n} Blue/Spot ${n} White`));
    expect(h.escaped).to.deep.equal([]); // UV is in no head: nothing repeats it out of one
    // a red for the whole fixture lights the 4 spots, not spot 1 alone
    const dir = mkdtempSync(join(tmpdir(), "light-heads-spots-"));
    mkdirSync(join(dir, "fixtures"));
    writeFileSync(join(dir, "fixtures", "spots.qxf"), qxf("Spots UV", [...spots, ["UV Dimmer", "UV"]]));
    const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
    venue.fixtures.put({ id: "spots", name: "Spots", manufacturer: "Test", model: "Spots UV", mode: "Mode", universe: 1, address: 1 });
    const frame = emptyFrame();
    frame.colors.set("spots", new Map([[-1, { red: 1 }]]));
    const buf = new Uint8Array(512);
    venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
    expect([0, 4, 8, 12].map((o) => buf[o])).to.deep.equal([255, 255, 255, 255]);
    expect(buf[16]).to.equal(0); // the UV
  });

  it("puts an unnumbered first zone first when only the others are numbered (« Red, Red 2, Red 3 »)", () => {
    const rgb = (suffix: string): [string, string][] => [[`Red${suffix}`, "Red"], [`Green${suffix}`, "Green"], [`Blue${suffix}`, "Blue"]];
    expect(headNames(qxf("Red 23", [...rgb(""), ...rgb(" 2"), ...rgb(" 3")]))).to.deep.equal(["0:Red/Green/Blue", "1:Red 2/Green 2/Blue 2", "2:Red 3/Green 3/Blue 3"]);
    expect(headNames(qxf("Red only", [["Red", "Red"], ["Red 2", "Red"], ["Red 3", "Red"]]))).to.deep.equal(["0:Red", "1:Red 2", "2:Red 3"]);
    // a part already numbered 1: the unnumbered one is 0, still first
    expect(headNames(qxf("Red 12", [...rgb(" 1"), ...rgb(""), ...rgb(" 2")]))).to.deep.equal(["0:Red/Green/Blue", "1:Red 1/Green 1/Blue 1", "2:Red 2/Green 2/Blue 2"]);
    // a halo stays after the numbered zones
    expect(headNames(qxf("Red halo", [...rgb(""), ...rgb(" 2"), ["Halo Red", "Red"], ["Halo Green", "Green"], ["Halo Blue", "Blue"]]))).to.deep.equal(["0:Red/Green/Blue", "1:Red 2/Green 2/Blue 2", "*2:Halo Red/Halo Green/Halo Blue"]);
  });

  it("never takes a laser or a colour channel running a function from 0 for a colour; one cut into level ranges is kept, capped", () => {
    const laser = (name: string, colour: string) =>
      `<Channel Name="${name}"><Group Byte="0">Intensity</Group><Colour>${colour}</Colour><Capability Min="0" Max="4">Blackout</Capability><Capability Min="5" Max="54">On</Capability><Capability Min="55" Max="255">Strobe slow-fast</Capability></Channel>`;
    const strobing = `<Channel Name="White"><Group Byte="0">Intensity</Group><Colour>White</Colour><Capability Min="0" Max="9">Off</Capability><Capability Min="10" Max="127">Dimmer</Capability><Capability Min="128" Max="255">Sound active</Capability></Channel>`;
    const plainRgb = `<Channel Name="Red" Preset="IntensityRed"/><Channel Name="Green" Preset="IntensityGreen"/><Channel Name="Blue" Preset="IntensityBlue"/>`;
    const switched = `<Channel Name="Amber"><Group Byte="0">Intensity</Group><Colour>Amber</Colour><Capability Min="0" Max="127">Off</Capability><Capability Min="128" Max="255">On</Capability></Channel>`;
    const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Bar</Model><Type>Effect</Type>${laser("Red Laser", "Red")}${laser("Green Laser", "Green")}${strobing}${plainRgb}${switched}
<Mode Name="M">${["Red Laser", "Green Laser", "White", "Red", "Green", "Blue", "Amber"].map((n, i) => `<Channel Number="${i}">${n}</Channel>`).join("")}</Mode></FixtureDefinition>`;
    const def = parseQxf(xml);
    const h = headsOf(def, def.modes[0]!);
    // before: « Red Laser / Green Laser » became a second zone; now one colour, the lasers left out. The white (Off, Dimmer
    // 10-127, then a sound mode) joins it, capped at 127 (decision of 2026-11-24)
    expect([...h.heads.entries()]).to.deep.equal([[-1, { white: 2, red: 3, green: 4, blue: 5, amber: 6 }]]);
    expect(colourCeiling(def.channels.get("White"))).to.equal(127);
    expect(h.escaped).to.deep.equal([]);
    expect(accentProblems(def, ["Red Laser"]).unknown).to.deep.equal(["Red Laser"]);
  });

  it("paints a fixture whose colour channels are all cut into functions, capped at their level range: its wheel untouched", () => {
    // a laser effect with RGB LEDs: each colour channel fades by itself above 127, and a « Color » channel picks the laser's colour
    const cut = (name: string) =>
      `<Channel Name="${name}"><Group Byte="0">Intensity</Group><Colour>${name}</Colour><Capability Min="0" Max="127">${name}</Capability><Capability Min="128" Max="169">Fade in (0~100%)</Capability><Capability Min="170" Max="209">Fade out (100%~0)</Capability><Capability Min="210" Max="255">Alternating fade</Capability></Channel>`;
    const wheel = `<Channel Name="Color"><Group Byte="0">Colour</Group><Capability Min="0" Max="4" Preset="ColorMacro" Res1="#000000">Blackout</Capability><Capability Min="5" Max="28" Preset="ColorMacro" Res1="#ff0000">Red</Capability><Capability Min="29" Max="56" Preset="ColorMacro" Res1="#00ff00">Green</Capability></Channel>`;
    const xml = (names: string[]) => `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Laser Wash</Model><Type>Effect</Type>${wheel}${cut("Red")}${cut("Green")}${cut("Blue")}<Channel Name="Dimmer" Preset="IntensityDimmer"/>
<Mode Name="M">${names.map((n, i) => `<Channel Number="${i}">${n}</Channel>`).join("")}</Mode></FixtureDefinition>`;
    const full = xml(["Color", "Red", "Green", "Blue", "Dimmer"]);
    const def = parseQxf(full);
    const h = headsOf(def, def.modes[0]!);
    expect([...h.heads.entries()]).to.deep.equal([[-1, { red: 1, green: 2, blue: 3 }]]); // painted, capped at 127
    expect(h.mixes).to.equal(true); // colour channels: no lamp
    const dir = mkdtempSync(join(tmpdir(), "light-heads-laser-"));
    mkdirSync(join(dir, "fixtures"));
    writeFileSync(join(dir, "fixtures", "laser-wash.qxf"), full);
    const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
    venue.fixtures.put({ id: "lw", name: "LW", manufacturer: "Test", model: "Laser Wash", mode: "M", universe: 1, address: 1 });
    expect(resolved(venue, "lw").lampOnly).to.equal(false);
    expect(venue.hasWheel("lw")).to.equal(false);
    // before: taken for a lamp, a red look turned the « Color » channel to its red slot (17: the laser, red) and left the LEDs dark
    const frame = emptyFrame();
    frame.colors.set("lw", new Map([[-1, { red: 1 }]]));
    const buf = new Uint8Array(512);
    venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
    expect([...buf.slice(0, 5)]).to.deep.equal([0, 127, 0, 0, 255]); // the wheel left to raw channels, red at the top of its level range
    // the same mode without its colour channels is a lamp, and its wheel answers the painted colour
    const lamp = parseQxf(xml(["Color", "Dimmer"]));
    expect(headsOf(lamp, lamp.modes[0]!).mixes).to.equal(false);
  });

  it("doses a fixture whose colour channels all run functions by its dimmer, as a lamp: no full white beam no look doses", () => {
    // a moving head whose CMY channels spin past their saturation range, with a dimmer and an open shutter (no wheel)
    const cmy = (name: string) =>
      `<Channel Name="${name}"><Group Byte="0">Intensity</Group><Colour>${name}</Colour><Capability Min="0" Max="0">Open white</Capability><Capability Min="1" Max="128">${name} (0% to 100% saturation)</Capability><Capability Min="129" Max="172">Media scan</Capability><Capability Min="173" Max="255">Forward spin (slow to fast)</Capability></Channel>`;
    const shutter = `<Channel Name="Shutter"><Group Byte="0">Shutter</Group><Capability Min="0" Max="0" Preset="ShutterOpen">Open</Capability><Capability Min="1" Max="255" Preset="StrobeRandom">Random</Capability></Channel>`;
    const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>CMY Beam</Model><Type>Moving Head</Type><Channel Name="Dim" Preset="IntensityDimmer"/>${shutter}${cmy("Cyan")}${cmy("Magenta")}${cmy("Yellow")}
<Mode Name="M">${["Dim", "Shutter", "Cyan", "Magenta", "Yellow"].map((n, i) => `<Channel Number="${i}">${n}</Channel>`).join("")}</Mode></FixtureDefinition>`;
    const dir = mkdtempSync(join(tmpdir(), "light-heads-cmy-"));
    mkdirSync(join(dir, "fixtures"));
    writeFileSync(join(dir, "fixtures", "cmy-beam.qxf"), xml);
    const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
    venue.fixtures.put({ id: "beam", name: "Beam", manufacturer: "Test", model: "CMY Beam", mode: "M", universe: 1, address: 1 });
    const r = resolved(venue, "beam");
    expect([...r.heads.entries()]).to.deep.equal([[-1, {}]]); // no plain colour
    expect(r.lampOnly).to.equal(false); // colour channels: no lamp, no wheel driven by the painted colour
    expect(r.levelDimmer).to.equal(true); // but nothing to paint: the dimmer follows the painted level
    const out = (color?: { red: number; green: number; blue: number }) => {
      const frame = emptyFrame();
      if (color) frame.colors.set("beam", new Map([[-1, color]]));
      const buf = new Uint8Array(512);
      venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
      return { dmx: [...buf.slice(0, 5)], display: venue.displayColors([buf]).beam };
    };
    const g = 32 / 255;
    // before: Dim 255 whatever the looks, CMY 0 and the shutter open: a full white beam, shown black in the preview
    expect(out({ red: g, green: g, blue: g })).to.deep.equal({ dmx: [32, 0, 0, 0, 0], display: ["#202020"] });
    expect(out({ red: 0, green: 0, blue: 0 })).to.deep.equal({ dmx: [0, 0, 0, 0, 0], display: ["#000000"] });
    expect(out()).to.deep.equal({ dmx: [0, 0, 0, 0, 0], display: ["#000000"] });
  });

  describe("colourCeiling", () => {
    const channel = (name: string, ranges: [number, number, string, string?][], colour = "Red") =>
      parseQxf(
        `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Ceil</Model><Type>Color Changer</Type><Channel Name="${name}"><Group Byte="0">Intensity</Group><Colour>${colour}</Colour>${ranges.map(([min, max, n, preset]) => `<Capability Min="${min}" Max="${max}"${preset ? ` Preset="${preset}"` : ""}>${n}</Capability>`).join("")}</Channel><Mode Name="M"><Channel Number="0">${name}</Channel></Mode></FixtureDefinition>`,
      ).channels.get(name);

    it("is 255 for a channel without a function, whatever its ranges", () => {
      expect(colourCeiling(channel("Red", [[0, 255, "Red"]]))).to.equal(255);
      expect(colourCeiling(channel("Red", [[0, 127, "Off"], [128, 255, "On"]]))).to.equal(255);
      expect(plainColour(channel("Red", [[0, 255, "Red"]]))).to.equal("red");
      expect(colourCeiling(undefined)).to.equal(undefined);
    });

    it("stops below the first function: Red 0-127 then Strobe gives 127", () => {
      const red = channel("Red", [[0, 127, "Red"], [128, 255, "Strobe"]]);
      expect(colourCeiling(red)).to.equal(127);
      expect(plainColour(red)).to.equal("red");
    });

    it("runs through contiguous level ranges: 0-99, 100-199, then a sound mode gives 199", () => {
      expect(colourCeiling(channel("Red", [[200, 255, "Sound"], [100, 199, "Red full"], [0, 99, "Red"]]))).to.equal(199);
    });

    it("is undefined when the range from 0 is a function, or when nothing starts at 0", () => {
      const fn = channel("Red", [[0, 127, "Strobe"], [128, 255, "Red"]]);
      expect(colourCeiling(fn)).to.equal(undefined);
      expect(plainColour(fn)).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[10, 127, "Red"], [128, 255, "Strobe"]]))).to.equal(undefined);
    });

    it("is undefined for a laser", () => {
      const laser = channel("Red Laser", [[0, 4, "Blackout"], [5, 54, "On"], [55, 255, "Strobe slow-fast"]]);
      expect(colourCeiling(laser)).to.equal(undefined);
      expect(plainColour(laser)).to.equal(undefined);
      expect(colourCeiling(channel("Red Laser", [[0, 255, "On"]]))).to.equal(undefined);
    });

    it("ends the level range at the first range no name says is a level: Rainbow, Colour fade", () => {
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 191, "Rainbow"], [192, 255, "Strobe"]]))).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 200, "Colour fade"], [201, 255, "Strobe"]]))).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 99, "Red"], [100, 149, "Blink"], [150, 199, "Red"], [200, 255, "Strobe"]]))).to.equal(99);
      // a nameless range, a percentage and an interval are levels
      expect(colourCeiling(channel("Red", [[0, 63, ""], [64, 127, "0-100%"], [128, 255, "Strobe"]]))).to.equal(127);
    });

    it("ends the level range at a range named by a colour and an effect: Red blink, Red rainbow, Red fade", () => {
      for (const effect of ["Red blink", "Red rainbow", "Red fade up"]) expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 200, effect], [201, 255, "Strobe"]])), effect).to.equal(127);
    });

    it("doses a raw value up to the ceiling by the grand master like any raw colour, and writes one above it as it is", () => {
      const layer = (value: number) => [{ look: "a", sheet: "a", weight: 1, raw: new Map([[0, value]]) }];
      for (const tracks of [undefined, ["Red", "Green"], []] as (string[] | undefined)[]) {
        const venue = strobing(tracks, false);
        const raw = (value: number, intensity: number) =>
          dmx(venue, (f) => {
            f.intensity.set("f", intensity);
            if (tracks) f.tracks.set("f", layer(value));
            else f.raw.set("f", new Map([[0, [{ value, weight: 1, look: "a", sheet: "a" }]]]));
          }).dmx[0];
        const tag = tracks ? `tracks ${tracks.join("+") || "none"}` : "no tracks";
        expect([raw(100, 1), raw(100, 0.5), raw(100, 0)], tag).to.deep.equal([100, 50, 0]);
        expect([raw(200, 1), raw(200, 0.5), raw(200, 0)], tag).to.deep.equal([200, 200, 200]);
      }
    });

    it("lets a raw function value of a capped channel bring the strobe up in the preview", () => {
      const venue = strobing();
      const on = (red: number) => {
        const buf = new Uint8Array(512);
        buf[0] = red;
        return Object.keys(venue.strobing([buf]));
      };
      expect([on(100), on(127), on(128), on(255)]).to.deep.equal([[], [], ["f"], ["f"]]);
    });

    it("ends the level range at an effect even when no range holds a function word: « Rainbow » after Red", () => {
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Rainbow"]]))).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Colour change speed"]]))).to.equal(127);
    });

    it("keeps every name that says a level, and none of the effects by their root (the 99 cases)", () => {
      const second = (name: string) => colourCeiling(channel("Red", [[0, 99, "Red"], [100, 199, name], [200, 255, "Strobe"]]));
      for (const effect of ["Red fading", "Red pulsing", "Red cycling", "Red changing", "Red chasing", "Red twinkling", "Red flicker", "Red breathing", "Red running", "Sweep 0-100%", "Flicker 1-20Hz", "Pattern 1-8", "Audio level", "Red shake"]) expect(second(effect), effect).to.equal(99);
      for (const level of ["Red 0-100%", "Red full", "Dimmer", "", "0-100%", "Brightness", "Rot", "White"]) expect(second(level), level).to.equal(199);
      const first = (name: string) => colourCeiling(channel("Red", [[0, 9, name], [10, 127, "Red"], [128, 255, "Strobe"]]));
      for (const off of ["Blackout", "Black", "Dark", "Closed", "No effect", "Not used", "Unused", "Nothing", "Min", "Off"]) expect(first(off), off).to.equal(127);
    });

    it("keeps paintable every range that names no function, known or not: an unknown name no longer ends the level range", () => {
      expect(colourCeiling(channel("Red", [[0, 99, "Red"], [100, 199, "Pink"], [200, 255, "Strobe"]]))).to.equal(199);
      expect(colourCeiling(channel("Red", [[0, 99, "Red"], [100, 199, "Master 0-100%"], [200, 255, "Strobe"]]))).to.equal(199);
      expect(colourCeiling(channel("Cyan", [[0, 128, "0-100%"], [129, 255, "Forward spin"]], "cyan"))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 128, "0-100%"], [129, 255, "Forward spin"]]))).to.equal(128);
    });

    it("names the function above the ceiling, never a level that comes back", () => {
      const red = channel("Red", [[0, 100, "Red"], [110, 200, "Red"], [201, 255, "Strobe"]])!;
      expect(functionAbove(red, 100)).to.equal("Strobe");
      expect(functionAbove(channel("Red", [[0, 255, "Red"]]), 100)).to.equal(undefined);
    });

    it("leaves unpainted a channel whose only range names a function, and keeps painted one that names none", () => {
      const only = channel("Red", [[0, 255, "Strobe"]]);
      expect(colourCeiling(only)).to.equal(undefined);
      expect(plainColour(only)).to.equal(undefined);
      // no function word: paintable, even unknown or ambiguous (« On », « R1 », « Percentage », « Color select », a progression word alone)
      for (const name of ["Red", "On", "R1", "Percentage", "Color select", "Strength 0-100%", "Amount 0-100%", "0-100%", "Red 0-100% increasing", "RGBW mode: 0-100% / CMY mode: 0-100%", "Slow", "Fast"]) expect(colourCeiling(channel("Red", [[0, 255, name]])), name).to.equal(255);
      // a function named anywhere, in brackets and « (or …) » alternatives too, partly negated or not, is a function
      for (const name of ["Amount 0-100% (or Strobe)", "Amount (Strobe)", "Strobe 0-100%", "Strobe speed 0 - 100%", "0-100% Strobe", "0 - 100% strobe speed", "100% strobe", "Rainbow", "Colour fade", "No dimmer - Strobe", "Sound active", "Red (or strobe)", "Red (strobe slow to fast)"])
        expect(colourCeiling(channel("Red", [[0, 255, name]])), name).to.equal(undefined);
      // what the library names as a fade or a program on a one-range channel is capped too
      for (const name of ["Green or Fade Time", "Red 1 / Program color select", "Cyan color fading", "0 - 100% (or FADE TIME when Custom is active)"]) expect(colourCeiling(channel("Red", [[0, 255, name]])), name).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "No dimmer - Strobe"]]))).to.equal(127);
    });

    it("keeps a cyan channel whose « No effect » range runs nothing, and only drops one with a real function", () => {
      expect(colourCeiling(channel("Cyan", [[0, 0, "No effect"], [1, 255, "Cyan"]], "cyan"))).to.equal(255);
      expect(plainColour(channel("Cyan", [[0, 0, "No effect"], [1, 255, "Cyan"]], "cyan"))).to.equal("cyan");
      expect(colourCeiling(channel("Cyan", [[0, 127, "Cyan 0-100%"], [128, 255, "Strobe"]], "cyan"))).to.equal(undefined);
    });

    it("names the range that holds the value, not the first function above the ceiling", () => {
      const red = channel("Red", [[0, 127, "Red"], [128, 191, "Strobe"], [192, 255, "Sound"]])!;
      expect(functionAt(red, 220)).to.equal("Sound");
      expect(functionAt(red, 130)).to.equal("Strobe");
      expect(functionAt(red, 100)).to.equal(undefined);
      expect(functionAbove(red, 127)).to.equal("Strobe");
    });

    it("classes a range by its preset too: « 1-20 Hz » with a StrobeSlowToFast preset is a strobe", () => {
      const red = channel("Red", [[0, 127, "Red"], [128, 255, "1-20 Hz", "StrobeSlowToFast"]])!;
      expect(colourCeiling(red)).to.equal(127);
      expect(plainColour(red)).to.equal("red");
      expect(functionAt(red, 200)).to.equal("1-20 Hz");
      expect(functionAbove(red, 127)).to.equal("1-20 Hz");
      // a name that looks like a level does not hide the preset, and a rotation preset is a function too
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Red 1-20 Hz", "StrobeSlowToFast"]]))).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Slow", "RotationClockwiseSlowToFast"]]))).to.equal(127);
      // tags are not read: they are deduced from the same label, without its negations (a « Full on / no strobe » carries the strobe tag)
      const tagged = channel("Red", [[0, 127, "Red"], [128, 255, "Mode 2"]])!;
      tagged.capabilities[1]!.tags = ["soundActive"];
      expect(colourCeiling(tagged)).to.equal(255);
      // the same label without the preset names no function
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Mode 2"]]))).to.equal(255);
      // a speed preset is a function too, and a lone percentage on a function preset is no level (the preset wins over any label)
      for (const preset of ["SlowToFast", "FastToSlow"]) expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "1-20 Hz", preset]])), preset).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 255, "0-100%", "StrobeSlowToFast"]]))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 255, "0-100%"]]))).to.equal(255);
      // « Program » is a function word: the label names it, with or without a tag
      expect(colourCeiling(channel("Red", [[0, 255, "Red 1 / Program color select"]]))).to.equal(undefined);
      // a bare function by its preset alone
      expect(colourCeiling(channel("Red", [[0, 255, "1-20 Hz", "StrobeSlowToFast"]]))).to.equal(undefined);
    });

    it("needs the level range to start at 0, not at 1", () => {
      expect(colourCeiling(channel("Red", [[1, 127, "Red"], [128, 255, "Strobe"]]))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Strobe"]]))).to.equal(127);
    });

    it("finds the function range that holds a value, whatever the order of overlapping ranges", () => {
      const ranges: [number, number, string][] = [[0, 200, "Red"], [128, 255, "Strobe"]];
      expect(functionAt(channel("Red", ranges), 150)).to.equal("Strobe");
      expect(functionAt(channel("Red", [...ranges].reverse()), 150)).to.equal("Strobe");
    });

    // The corpus: hard labels, one row each, read through the real import (preset and tags included).
    // level: a level of the colour; neutral: says nothing runs; unknown: no known word, no function; function: starts one;
    // mixed: a function beside a colour name with no preset against it (a channel with that one range stays a colour).
    const CORPUS: [label: string, preset: string | undefined, kind: "level" | "function"][] = [
      // levels, and what says nothing runs
      ["Red", undefined, "level"], ["0-100%", undefined, "level"], ["Dimmer", undefined, "level"], ["Intensity 0-100%", undefined, "level"],
      ["Full on", undefined, "level"], ["Red full", undefined, "level"], ["Dark to bright", undefined, "level"], ["Brightness", undefined, "level"],
      ["Off", undefined, "level"], ["Rouge 0-100 %", undefined, "level"], ["Rot", undefined, "level"], ["0 - 100% (or FADE TIME when Custom 1-10 is activated)", undefined, "function"],
      ["No effect", undefined, "level"], ["No strobe", undefined, "level"], ["No function", undefined, "level"], ["Not used", undefined, "level"], ["Nothing", undefined, "level"],
      ["No dimmer", undefined, "level"], ["No rotation / No strobe", undefined, "function"], ["No strobe", "StrobeSlowToFast", "function"],
      // unknown words: not a function, not a known level
      ["Amount 0-100%", undefined, "level"], ["Strength 0-100%", undefined, "level"], ["Mode 2", undefined, "level"], ["Amount 0-100% (or Strobe)", undefined, "function"],
      // functions, by the label
      ["Strobe", undefined, "function"], ["Rainbow", undefined, "function"], ["Colour fade", undefined, "function"], ["No dimmer - Strobe", undefined, "function"],
      ["Strobe 0-100%", undefined, "function"], ["0-100% Strobe", undefined, "function"], ["100% strobe", undefined, "function"], ["Strobe speed (min to max)", undefined, "function"],
      ["Strobe speed min to max", undefined, "function"], ["No function / Sound active", undefined, "function"], ["Sound active", undefined, "function"],
      ["Red strobe", undefined, "function"], ["Amount (Strobe)", undefined, "function"], ["Auto program", undefined, "function"], ["Random", undefined, "function"],
      ["Flicker 1-20Hz", undefined, "function"], ["Pattern 1-8", undefined, "function"], ["Sweep 0-100%", undefined, "function"], ["Audio level", undefined, "function"],
      ["1-20 Hz", undefined, "function"], ["Off / Strobe", undefined, "function"], ["No sound / Strobe", undefined, "function"], ["Dimmer - Auto", undefined, "function"],
      ["Slow rotation + Strobe", undefined, "function"], ["Blackout, strobe slow to fast", undefined, "function"], ["Fade in (0~100%)", undefined, "function"],
      // functions, by the preset
      ["1-20 Hz", "StrobeSlowToFast", "function"], ["0-100%", "StrobeSlowToFast", "function"], ["Red 1-20 Hz", "StrobeSlowToFast", "function"],
      ["Slow", "RotationClockwiseSlowToFast", "function"], ["1-20 Hz", "SlowToFast", "function"], ["Level", "FastToSlow", "function"],
      // a function beside a colour name
      ["Green or Fade Time", undefined, "function"], ["Red 1 / Program color select", undefined, "function"], ["Cyan color fading", undefined, "function"], ["Blue, auto colour change", undefined, "function"],
      // Fable's 73 tricky labels (review round 14), as the reading answers them. « Runway » is not an effect: the root « run » is tightened to running / runs / runner.
      // Bare speed qualifiers (« Slow », « Fast », « Faster ») remain levels; a complete speed ramp names a function.
      ["Strobe open", undefined, "level"],
      ["Strobe off", undefined, "level"],
      ["Strobe disabled", undefined, "level"],
      ["Strobe stop", undefined, "level"],
      ["Shutter open", undefined, "level"],
      ["Shutter", undefined, "level"],
      ["Open", undefined, "level"],
      ["On", undefined, "level"],
      ["LED on", undefined, "level"],
      ["Color wheel", undefined, "level"],
      ["Dimmer curve", undefined, "level"],
      ["Off (black out) / Red", undefined, "level"],
      ["Fade in", undefined, "function"],
      ["Pulse", undefined, "function"],
      ["Random strobe", undefined, "function"],
      ["1-20Hz", undefined, "function"],
      ["1-20 Hz", undefined, "function"],
      ["Red (strobe)", undefined, "function"],
      ["Red, no strobe", undefined, "function"],
      ["Sound-to-light", undefined, "function"],
      ["Music control", undefined, "function"],
      ["Red + Green", undefined, "level"],
      ["Warm white 3200K", undefined, "level"],
      ["Slow -> fast", undefined, "function"],
      ["Speed slow to fast", undefined, "function"],
      ["Macro 1", undefined, "function"],
      ["Stroboscope", undefined, "function"],
      ["Flash", undefined, "function"],
      ["Show 1", undefined, "function"],
      ["Color jumping", undefined, "function"],
      ["Colour temperature 2700K-6500K", undefined, "level"],
      ["Dimmer 0-100% - Strobe 1-25Hz", undefined, "function"],
      ["Intensity / Speed", undefined, "function"],
      ["Gobo shake", undefined, "function"],
      ["Wave", undefined, "function"],
      ["Ripple", undefined, "level"],
      ["Brightness 0–100%", undefined, "level"],
      ["Full on / no strobe", undefined, "function"],
      ["Red intensity", undefined, "level"],
      ["Linear dimming", undefined, "level"],
      ["Dimming with strobe", undefined, "function"],
      ["Blackout", undefined, "level"],
      ["Black out", undefined, "level"],
      ["Constant on", undefined, "level"],
      ["Mode 2", undefined, "level"],
      ["Auto", undefined, "function"],
      ["Automatic", undefined, "function"],
      ["Autumn orange", undefined, "level"],
      ["Red (auto)", undefined, "function"],
      ["Program", undefined, "function"],
      ["Pre-programmed 1", undefined, "function"],
      ["Chase 3", undefined, "function"],
      ["Chaser", undefined, "function"],
      ["Spin", undefined, "function"],
      ["Scan", undefined, "function"],
      ["Jump", undefined, "function"],
      ["Alternate", undefined, "function"],
      ["Random", undefined, "function"],
      ["Sound", undefined, "function"],
      ["Music", undefined, "function"],
      ["Fading", undefined, "function"],
      ["Faster", undefined, "level"],
      ["Running light", undefined, "function"],
      ["Rate", undefined, "function"],
      ["Moderate", undefined, "level"],
      ["Separate", undefined, "level"],
      ["Slow", undefined, "level"],
      ["Fast", undefined, "level"],
      ["Runway", undefined, "level"],
      ["Orange", undefined, "level"],
      ["Pink", undefined, "level"],
      ["Purple", undefined, "level"],
      ["Lavender", undefined, "level"],
      // review rounds 14 and 15: negations after the word count only when they are the whole label (« Strobe off »), anything after one (« Strobe off to fast ») is a function;
      // the words a negation can bear on are the function words themselves (« Random off », « No show », « Automatic off »).
      ["Shutter closed", undefined, "level"],
      ["Fade off", undefined, "function"],
      ["Effect off", undefined, "level"],
      ["Sound off", undefined, "level"],
      ["Auto off", undefined, "function"],
      ["Automatic off", undefined, "function"],
      ["Random off", undefined, "function"],
      ["Show off", undefined, "function"],
      ["Scan off", undefined, "function"],
      ["Jump off", undefined, "function"],
      ["Alternate off", undefined, "function"],
      ["Program stop", undefined, "function"],
      ["Rotation stop", undefined, "level"],
      ["Macro none", undefined, "function"],
      ["Red strobe off", undefined, "function"],
      ["LED strobe off", undefined, "function"],
      ["Strobe off, slow to fast", undefined, "function"],
      ["Strobe open to closed", undefined, "function"],
      ["Strobe closed", undefined, "level"],
      ["Strobe on", undefined, "function"],
      ["Strobe enabled", undefined, "function"],
      ["No show", undefined, "function"],
      ["No random", undefined, "function"],
      ["No automatic", undefined, "level"],
      ["No scan", undefined, "function"],
      ["Not automatic", undefined, "function"],
      ["Strobe (off)", undefined, "level"],
      ["Off (strobe)", undefined, "function"],
      ["Strobe: off", undefined, "level"],
      ["Strobe OFF", undefined, "level"],
      ["Sound inactive", undefined, "function"],
      ["Music off", undefined, "function"],
      ["Flash off", undefined, "function"],
      ["Pulse off", undefined, "function"],
      ["Chase stop", undefined, "function"],
      ["Spin stop", undefined, "level"],
      ["Function off", undefined, "level"],
      ["20hz", undefined, "function"],
      ["Run", undefined, "function"],
      ["Runs", undefined, "function"],
      ["Runner", undefined, "function"],
      ["Runway", undefined, "level"],
      ["Showtime", undefined, "level"],
      ["Show", undefined, "function"],
      ["10 Hz strobe", undefined, "function"],
      ["Automatic", undefined, "function"],
      ["Strobe off to fast", undefined, "function"],
      ["Strobe off -> fast", undefined, "function"],
      ["Strobe off - fast", undefined, "function"],
      ["Strobe off/slow/fast", undefined, "function"],
      ["Strobe stop to fast", undefined, "function"],
      ["Strobe off, slow to fast", undefined, "function"],
      ["Strobe off slow fast", undefined, "function"],
      ["Sound off or on", undefined, "function"],
      ["Program stop/start", undefined, "function"],
      ["Auto off / on", undefined, "function"],
      ["Effect off to max", undefined, "function"],
      ["Strobe off", undefined, "level"],
      ["Strobe slow to fast", undefined, "function"],
      ["Strobe", undefined, "function"],
      ["Strobe open", undefined, "level"],
      ["Strobe disabled", undefined, "level"],
      ["Strobe stop", undefined, "level"],
      // review round 16 (155 labels): a negation at the head counts only when the segment stops after the negated word, else the rest is read on its own;
      // a suffix negation beside a bracket that is no « (or …) » is no longer the whole label; more function words (rotation, prog, sequence, scene, preset, fx, beat, mic…).
      // Names with no word of any table (« Sparkle », « Lightning », « Tempo », « Swing »…) stay unknown: that door is kept on purpose (it spares 22 library channels).
      ["Strobe off (slow to fast)", undefined, "function"],
      ["Strobe off (to fast)", undefined, "function"],
      // a negation followed by an interval is no whole negation (token reading: a dash before a number): the safe side
      ["Strobe off 0-100%", undefined, "function"],
      ["Strobe off 1", undefined, "level"],
      ["Strobes off", undefined, "function"],
      ["Strobing off", undefined, "function"],
      ["Strobe is off", undefined, "function"],
      ["Strobe - off", undefined, "level"],
      ["Strobe / off", undefined, "level"],
      ["Off / strobe", undefined, "function"],
      ["Sound off (active above 200)", undefined, "function"],
      ["Effects off", undefined, "function"],
      ["Effect none", undefined, "function"],
      ["Change off", undefined, "function"],
      ["Fader off", undefined, "level"],
      ["No fade", undefined, "level"],
      ["No very fast strobe", undefined, "function"],
      ["No red strobe", undefined, "function"],
      ["Not strobe but pulse", undefined, "function"],
      ["Without strobe, with pulse", undefined, "function"],
      ["No strobe then strobe", undefined, "function"],
      ["No strobe to fast strobe", undefined, "function"],
      ["No strobe -> strobe", undefined, "function"],
      ["No strobe ... fast", undefined, "function"],
      ["No function (strobe above)", undefined, "function"],
      ["Unused strobe", undefined, "function"],
      ["Nothing / strobe", undefined, "function"],
      ["Red unused", undefined, "level"],
      ["Strobe unused", undefined, "function"],
      ["Not used (strobe)", undefined, "function"],
      ["Level (strobe)", undefined, "function"],
      ["Level, pulse", undefined, "function"],
      ["Dimmer + strobe", undefined, "function"],
      ["Dimmer strobe", undefined, "function"],
      ["Dimmer w/ strobe", undefined, "function"],
      ["Intensity w. strobe", undefined, "function"],
      ["R+G strobe", undefined, "function"],
      ["Full (flash)", undefined, "function"],
      ["Blinder", undefined, "function"],
      ["Blink", undefined, "function"],
      ["Shake", undefined, "function"],
      ["Chasing", undefined, "function"],
      ["Sequence", undefined, "function"],
      ["Sequence 1", undefined, "function"],
      ["Scene 1", undefined, "function"],
      ["Preset 1", undefined, "function"],
      ["Effect 1", undefined, "function"],
      ["FX 1", undefined, "function"],
      ["Fx", undefined, "function"],
      ["Twinkle", undefined, "function"],
      ["Sparkle", undefined, "level"],
      ["Glitter", undefined, "level"],
      ["Lightning", undefined, "level"],
      ["Thunder", undefined, "level"],
      ["Fire", undefined, "level"],
      ["Flame", undefined, "level"],
      ["Candle", undefined, "level"],
      ["Meteor", undefined, "level"],
      ["Rain", undefined, "level"],
      ["Snow", undefined, "level"],
      ["Party", undefined, "level"],
      ["Disco", undefined, "level"],
      ["Demo", undefined, "function"],
      ["Test", undefined, "level"],
      ["Self test", undefined, "function"],
      ["Reset", undefined, "function"],
      ["Lamp on", undefined, "level"],
      ["Fan", undefined, "level"],
      ["Hold", undefined, "level"],
      ["Freeze", undefined, "level"],
      ["Speed", undefined, "function"],
      ["Tempo", undefined, "function"],
      ["BPM", undefined, "function"],
      ["Time", undefined, "level"],
      ["Delay", undefined, "level"],
      ["Wait", undefined, "level"],
      ["Step", undefined, "level"],
      ["Loop", undefined, "level"],
      ["Bounce", undefined, "level"],
      ["Ping pong", undefined, "level"],
      ["Zig zag", undefined, "level"],
      ["Left to right", undefined, "level"],
      ["Clockwise", undefined, "level"],
      ["CW", undefined, "level"],
      ["Rotate", undefined, "function"],
      ["Rotation", undefined, "function"],
      ["Swing", undefined, "level"],
      ["Move", undefined, "level"],
      ["Motion", undefined, "level"],
      ["Slow motion", undefined, "level"],
      ["Color mix", undefined, "level"],
      ["Colour change", undefined, "function"],
      ["Color macro", undefined, "function"],
      ["Color 1", undefined, "level"],
      ["Colour 12", undefined, "level"],
      ["Mix 1", undefined, "level"],
      ["Gradient", undefined, "function"],
      ["Transition", undefined, "function"],
      ["Crossfade", undefined, "function"],
      ["Snap", undefined, "level"],
      ["Cut", undefined, "level"],
      ["Smooth", undefined, "level"],
      ["Linear", undefined, "level"],
      ["Square", undefined, "level"],
      ["Curve 2", undefined, "level"],
      ["Gamma", undefined, "level"],
      ["Open white", undefined, "level"],
      ["Max", undefined, "level"],
      ["Maximum", undefined, "level"],
      ["Minimum", undefined, "level"],
      ["Half", undefined, "level"],
      ["50%", undefined, "level"],
      ["Low", undefined, "level"],
      ["High", undefined, "level"],
      ["Medium", undefined, "level"],
      ["Bright", undefined, "level"],
      ["Dim", undefined, "level"],
      ["Dark red", undefined, "level"],
      ["Strobe 1", undefined, "function"],
      ["No strobe 1", undefined, "level"],
      ["Strobe: slow", undefined, "function"],
      ["Slow strobe", undefined, "function"],
      ["Strobe-effect", undefined, "function"],
      ["Strobe_fast", undefined, "function"],
      ["STROBE", undefined, "function"],
      ["Str.", undefined, "level"],
      ["Strb", undefined, "level"],
      ["Stroboscopic", undefined, "function"],
      ["Flashing", undefined, "function"],
      ["Blinking", undefined, "function"],
      ["Pulsing", undefined, "function"],
      ["Flicker", undefined, "function"],
      ["Sound 1", undefined, "function"],
      ["S2L", undefined, "function"],
      ["Sound2Light", undefined, "function"],
      ["Music trigger", undefined, "function"],
      ["Audio", undefined, "function"],
      ["Mic", undefined, "function"],
      ["Microphone", undefined, "function"],
      ["Beat", undefined, "function"],
      ["Auto 1", undefined, "function"],
      ["Auto-run", undefined, "function"],
      ["Autorun", undefined, "function"],
      ["Automode", undefined, "function"],
      ["Auto mode", undefined, "function"],
      ["Prog 1", undefined, "function"],
      ["Prg 3", undefined, "function"],
      ["Program 1-8", undefined, "function"],
      ["Built-in 1", undefined, "function"],
      ["Internal program", undefined, "function"],
      ["Macro", undefined, "function"],
      ["Chase", undefined, "function"],
      ["Chaser 1", undefined, "function"],
      ["Running", undefined, "function"],
      ["Run 1", undefined, "function"],
      // review round 17 (75 labels): punctuation, numbers and intervals after a negated word do not make it a function (« No function. », « No effect 1 »); « scene » and « built in » are bounded.
      ["No strobe", undefined, "level"],
      ["No strobe 1", undefined, "level"],
      ["No show active", undefined, "function"],
      ["No function", undefined, "level"],
      ["No function.", undefined, "level"],
      ["No function!", undefined, "level"],
      ["No function 0-10", undefined, "level"],
      ["No function (0-10)", undefined, "level"], ["Not function", undefined, "level"],
      ["No effect", undefined, "level"],
      ["No effect 1", undefined, "level"],
      ["No effect.", undefined, "level"],
      ["No strobe:", undefined, "level"],
      ["No strobe to fast strobe", undefined, "function"],
      ["No strobe -> strobe", undefined, "function"],
      ["Not strobe but pulse", undefined, "function"],
      ["No red strobe", undefined, "function"],
      ["No very fast strobe", undefined, "function"],
      ["No light", undefined, "level"],
      ["No light 1", undefined, "level"],
      ["No colour", undefined, "level"],
      ["No output", undefined, "level"],
      ["Not used", undefined, "level"],
      ["Not used.", undefined, "level"],
      ["Unused", undefined, "level"],
      ["Unused strobe", undefined, "function"],
      ["Strobe unused", undefined, "function"],
      ["Nothing", undefined, "level"],
      ["Nothing / strobe", undefined, "function"],
      ["No rotation", undefined, "level"],
      ["Rotation off", undefined, "function"],
      ["Rotation", undefined, "function"],
      ["Rotation stop", undefined, "level"],
      ["Strobe off (slow to fast)", undefined, "function"],
      ["Strobe off (to fast)", undefined, "function"],
      ["Strobe off (or sound)", undefined, "function"],
      ["Strobe off", undefined, "level"],
      ["Sound off (active above 200)", undefined, "function"],
      ["Scene 1", undefined, "function"],
      ["Scenery", undefined, "level"],
      ["Mic", undefined, "function"],
      ["Micro", undefined, "level"],
      ["Microscope", undefined, "level"],
      ["Microphone", undefined, "function"],
      ["Amber fx", undefined, "function"],
      ["FX", undefined, "function"],
      ["Beat", undefined, "function"],
      ["Upbeat", undefined, "level"],
      ["Beats", undefined, "function"],
      ["Preset 1", undefined, "function"],
      ["Preset white", undefined, "function"],
      ["Red preset", undefined, "function"],
      ["Sequence", undefined, "function"],
      ["Prog 1", undefined, "function"],
      ["Prg 3", undefined, "function"],
      ["Progressive", undefined, "level"],
      ["Autorun", undefined, "function"],
      ["Auto-run", undefined, "function"],
      ["Auto mode", undefined, "function"],
      ["Built-in 1", undefined, "function"],
      ["Built in", undefined, "function"],
      ["Crossfade", undefined, "function"],
      ["Red transition", undefined, "function"],
      ["Blinder", undefined, "function"],
      ["S2L", undefined, "function"],
      ["Sound2Light", undefined, "function"],
      ["No sound", undefined, "level"],
      ["Sound not active", undefined, "function"],
      ["No auto", undefined, "level"],
      ["No program", undefined, "level"],
      ["No macro 1", undefined, "level"],
      ["No strobe / red", undefined, "function"],
      ["Red / no strobe", undefined, "function"],
      ["Off, no strobe", undefined, "function"],
      ["No strobe, no sound", undefined, "function"],
      ["No strobe and no sound", undefined, "function"],
      // review round 18: a bracket that qualifies a colour by a function is a function, not an alternative (« Red (strobe slow to fast) »); what follows a negated function makes it a function only if it names one
      // (« No strobe to fast strobe » against « No strobe at any level »); a preset of function wins over a neutral label (« No strobe » on StrobeSlowToFast, above).
      ["No strobe 1-20 Hz", undefined, "function"],
      ["No strobe 1-20Hz", undefined, "function"],
      ["No strobe 50% fast", undefined, "function"],
      ["No strobe 0-255 strobe", undefined, "function"],
      ["No strobe 20 strobe", undefined, "function"],
      ["No strobe 1 strobe", undefined, "function"],
      ["No strobe 100% strobe", undefined, "function"],
      ["No strobe. Strobe", undefined, "function"],
      ["No strobe: strobe slow", undefined, "function"],
      ["No strobe; strobe", undefined, "function"],
      ["No strobe, strobe", undefined, "function"],
      ["No strobe - strobe", undefined, "function"],
      ["No strobe 1, strobe 2", undefined, "function"],
      ["No strobe? Strobe!", undefined, "function"],
      ["No strobe 1-20 fast", undefined, "function"],
      ["No strobe 0 fast 255", undefined, "function"],
      // an arrow is a destination, never an index: not a whole negation
      ["No strobe 0 -> 255", undefined, "function"],
      // token reading: after a negation only nothing, an index, or exactly « to <n> % » is a whole negation; an interval, a bare percentage or several numbers are a function (the safe side)
      ["No strobe 0-255", undefined, "function"],
      ["No strobe 100%", undefined, "function"],
      ["No strobe ... 100%", undefined, "function"],
      ["No strobe - 100%", undefined, "function"],
      ["No strobe ~ 100%", undefined, "function"],
      ["No strobe to 100%", undefined, "level"],
      ["No strobe 1-20", undefined, "function"],
      ["No strobe 1 2 3", undefined, "function"],
      ["No strobe 10hz", undefined, "function"],
      ["No strobe 10 hz", undefined, "function"],
      ["No strobe1", undefined, "function"],
      ["No strobe 1 pulse", undefined, "function"],
      ["No strobe 5 sound", undefined, "function"],
      ["No function 0-10 strobe 11-255", undefined, "function"],
      ["No function 0-10; strobe", undefined, "function"],
      ["No function 0-10 / strobe", undefined, "function"],
      ["No effect 1 rainbow", undefined, "function"],
      ["No effect 100% rainbow", undefined, "function"],
      ["No sound 1 mic", undefined, "function"],
      ["Not used 1", undefined, "level"],
      ["No function.", undefined, "level"],
      ["No function!", undefined, "level"],
      ["No function 0-10", undefined, "level"],
      ["No effect 1", undefined, "level"],
      ["No strobe 1", undefined, "level"],
      ["No strobe:", undefined, "level"],
      ["No strobe", undefined, "level"],
      ["No function", undefined, "level"],
      ["Scenery", undefined, "level"],
      ["Scene 1", undefined, "function"],
      ["Scenes", undefined, "function"],
      ["Scene", undefined, "function"],
      ["Scene12", undefined, "function"],
      ["Obscene", undefined, "level"],
      ["Built in", undefined, "function"],
      ["Built-in", undefined, "function"],
      ["Builtin", undefined, "function"],
      ["Rebuilt inside", undefined, "level"],
      ["No 1-20 Hz strobe", undefined, "function"],
      ["No fast strobe 1-20 Hz", undefined, "function"],
      ["Without strobe 1-20 Hz", undefined, "function"],
      ["Not strobing 1-20 Hz", undefined, "function"],
      ["Red (strobe slow to fast)", undefined, "function"],
      ["Red (random flash)", undefined, "function"],
      ["Amber (pulse effect)", undefined, "function"],
      ["No strobe at any level", undefined, "level"],
      ["No strobe at all", undefined, "function"],
      ["No strobe mode", undefined, "function"],
      ["Fixture reset (hold 3 seconds)", undefined, "function"],
      ["Reset", undefined, "function"],
      ["Green or Fade Time", undefined, "function"],
      ["Red or Step Time when Custom 1-10 in Channel 8 is active", undefined, "function"],
      ["0 - 100% (or STEP TIME when Custom 1-10 is activated)", undefined, "function"],
      ["Red 0 - 100 % / slow → fast", undefined, "function"],
      ["Green 0 - 100 % / slow → fast", undefined, "function"],
      ["Red / Strobe", undefined, "function"],
      // review round 19: a ramp to a number or a rate per second is a function again (« No strobe to 10 per second »), a negation widened by « at any speed » is not;
      // a reset switched off is a level (« Tilt reset off »), a reset the preset confirms with an unrecognised label is a function.
      ["No strobe to 10 per second", undefined, "function"], ["No strobe 10 /s", undefined, "function"], ["No strobe to 10 /s", undefined, "function"], ["No strobe 5 per sec", undefined, "function"], ["No strobe 8 fps", undefined, "function"], ["No strobe to 10", undefined, "function"],
      ["No strobe to 100%", undefined, "level"], ["No strobe at any speed", undefined, "level"], ["No strobe at any level", undefined, "level"], ["No strobe at all", undefined, "function"], ["No strobe at any speed to fast strobe", undefined, "function"],
      ["Tilt reset off", undefined, "level"], ["Reset P/T fade off", undefined, "level"], ["Pan tilt reset off", undefined, "function"], ["Reset", undefined, "function"], ["Reset pan/tilt", undefined, "function"],
      ["Machine Restoration", "ResetAll", "function"], ["Rest pan/tilt", "ResetPanTilt", "function"], ["Machine Restoration", undefined, "level"],
      // review round 20, the regression table: every label of the review rounds (Astra 1-7, Fable) is a row of this corpus, each read as the spec says;
      // a switched-off reset neutralises only its own segment (« Strobe / Reset P/T fade off » keeps its strobe), « to any … » keeps the ramp's destination
      // (« No strobe to any speed ») unlike « at any … », a reset needs a Reset* preset to be confirmed without its word, decimals are read whole (« to 10.5% »).
      ["No strobe to max", undefined, "function"],
      ["No strobe to full", undefined, "function"],
      ["No strobe -> max", undefined, "function"],
      ["No strobe -> full strobe", undefined, "function"],
      ["No strobe up to maximum", undefined, "function"],
      ["No strobe ... maximum", undefined, "function"],
      ["No strobe to quick", undefined, "function"],
      ["No strobe to rapid", undefined, "function"],
      ["No strobe increasing", undefined, "function"],
      ["No strobe, increasing", undefined, "function"],
      ["No effect to full effect", undefined, "function"],
      ["No effect to max", undefined, "function"],
      ["No sound to loud", undefined, "function"],
      ["No custom color", undefined, "level"],
      ["No fog output", undefined, "level"],
      ["No white light", undefined, "level"],
      ["No dimmer", undefined, "level"],
      ["Red (0-100%)", undefined, "level"],
      ["Red (or strobe)", undefined, "function"],
      ["Red 1 / Program color select", undefined, "function"],
      ["Cyan color fading", undefined, "function"],
      ["Reset off", undefined, "level"],
      ["No reset", undefined, "level"],
      ["Tilt reset off", undefined, "level"],
      ["Preset", undefined, "function"],
      ["Built-in programs", undefined, "function"],
      ["Slow to fast", undefined, "function"],
      ["Red slow to fast", undefined, "function"],
      ["Red slow", undefined, "level"],
      ["Fast red", undefined, "level"],
      ["Strobe / Reset P/T fade off", undefined, "function"],
      ["Strobe / Reset off", undefined, "function"],
      ["Reset off / Strobe", undefined, "function"],
      ["No reset / Strobe", undefined, "function"],
      ["No strobe to any speed", undefined, "function"],
      ["No strobe to any strobe", undefined, "function"],
      ["No strobe at any speed", undefined, "level"],
      ["No strobe at every speed", undefined, "function"],
      ["No strobe at every level", undefined, "function"],
      ["No strobe to every strobe", undefined, "function"],
      ["Without reset", undefined, "level"],
      ["Not reset", undefined, "level"],
      ["No strobe to 10.5%", undefined, "level"],
      ["No strobe to 50.5%", undefined, "level"],
      ["No strobe to 0.5 Hz", undefined, "function"],
      ["No strobe to 10 per second", undefined, "function"],
      ["Reset P/T fade off", undefined, "level"],
      ["Reset P/T Fade On", undefined, "function"],
      ["Pan tilt reset off", undefined, "function"],
      ["Strobe / Reset", undefined, "function"],
      // review round 21: an arrow or a dash before a number is a ramp (« No strobe -> 10 »), not an index; a full stop or an index after a percentage ramp does not cancel it;
      // the families of function words are bounded by a word start (« Spindle », « Wavelength », « Prefade in » name none) and keep their inflections (« Spinning », « Waves », « Fade-in »).
      ["No strobe -> 10", undefined, "function"],
      ["No strobe → 10", undefined, "function"],
      ["No strobe => 10", undefined, "function"],
      ["No strobe – 10", undefined, "function"],
      ["No strobe — 10", undefined, "function"],
      ["No strobe - 10", undefined, "function"],
      ["No strobe to 10,5%.", undefined, "level"],
      ["No strobe to 10% 2", undefined, "level"],
      ["No strobe to 10,5%", undefined, "level"],
      ["No strobe to 10%", undefined, "level"],
      ["No strobe 1", undefined, "level"],
      ["No strobe to 10", undefined, "function"],
      ["Spindle", undefined, "level"],
      ["Wavelength", undefined, "level"],
      ["Prefade in", undefined, "level"],
      ["Spinning gobo", undefined, "function"],
      ["Waves", undefined, "function"],
      ["Fade-in", undefined, "function"],
      ["Fade in", undefined, "function"],
      ["Spin", undefined, "function"],
      ["Wave", undefined, "function"],
      ["Strobing", undefined, "function"],
      ["Flashes", undefined, "function"],
      ["Fading", undefined, "function"],
      ["Prefade", undefined, "level"],
      ["Reset P/T fade on", undefined, "function"],
      ["Reset P/T fade off", undefined, "level"],
      ["Str\u00f4be", undefined, "function"], ["Scandium", undefined, "level"], ["Soundproof", undefined, "level"], ["Changeover", undefined, "level"],
      // NFKC and no dropped character: full-width forms read as plain, a symbol or a word of another script breaks a negation; a whole unit after « per »; « s2l » only whole
      ["\uff33\uff34\uff32\uff2f\uff22\uff25", undefined, "function"], ["Red 10\uff28\uff5a", undefined, "function"], ["Red \u3390", undefined, "function"],
      ["No strobe \u279c 10", undefined, "function"], ["No strobe \u2011 10", undefined, "function"], ["No strobe - (10)", undefined, "function"], ["No strobe \u6700\u5927", undefined, "function"],
      ["Red \u00b7 Strobe", undefined, "function"], ["No strobe 2.5", undefined, "function"], ["No strobe to 2.5%", undefined, "level"],
      ["Red per section", undefined, "level"], ["S2Light blue", undefined, "level"], ["Cyclamen pink", undefined, "level"], ["Cycling", undefined, "function"],
      // a Reset preset is a function only when the label confirms a reset (the import does the same): a neutral label keeps the range paintable
      ["Nothing", "ResetAll", "level"], ["No function", "ResetAll", "level"], ["Not used", "ResetAll", "level"], ["Fixture reset", "ResetAll", "function"], ["All", "ResetAll", "function"],
      // words of function by their root, with their inflections; the colour names near them stay levels
      ["Function 2", undefined, "function"], ["Special function", undefined, "function"], ["Functions", undefined, "function"], ["Frequency", undefined, "function"], ["Bpm", undefined, "function"], ["Tempo", undefined, "function"],
      ["Automatically", undefined, "function"], ["Automation", undefined, "function"], ["Automatic", undefined, "function"], ["Flasher", undefined, "function"], ["Demo", undefined, "function"], ["Self test", undefined, "function"], ["Selftest", undefined, "function"], ["Self-test", undefined, "function"],
      ["Flashlight", undefined, "level"], ["Impulse", undefined, "level"], ["Flame", undefined, "level"], ["Sunset", undefined, "level"], ["Shell pink", undefined, "level"], ["Self", undefined, "level"], ["Demonstration", undefined, "function"], ["Demonstration mode", undefined, "function"], ["Multifunction (see Manual)", undefined, "function"], ["Multifunction", undefined, "function"], ["Multi-function", undefined, "function"],
      // the counterparts of the full negations
      ["Program off", undefined, "level"], ["No change", undefined, "level"], ["No preset", undefined, "level"], ["Without effect", undefined, "level"], ["Function off", undefined, "level"],
      ["Auto off 1-20", undefined, "function"], ["Without effect \u2192 max", undefined, "function"],
      ["Fader", undefined, "level"],
      ["Rotating", undefined, "function"],
      ["Scanner", undefined, "function"],
      ["Scanning", undefined, "function"],
      ["Spins", undefined, "function"],
      // token reading (the label is split in words, numbers and signs; « _ » and punctuation separate words; a negation is whole or it is a function)
      ["Red_Strobe", undefined, "function"], ["Red-Strobe", undefined, "function"], ["Red.Strobe", undefined, "function"], ["STROBE", undefined, "function"], ["strobe", undefined, "function"],
      ["No strobe \u2192 (10)", undefined, "function"], ["No strobe-10", undefined, "function"], ["No strobe -10", undefined, "function"], ["No strobe \u2192 max", undefined, "function"],
      ["No strobe 1-20", undefined, "function"], ["No_strobe", undefined, "level"], ["No-strobe", undefined, "level"],
      ["Red scanned", undefined, "function"], ["Copper secondary", undefined, "level"], ["Red per sec", undefined, "function"], ["Red 10 / s", undefined, "function"],
      ["No strobe to 10%. 2", undefined, "level"], ["No strobe to 10% (2)", undefined, "level"], ["No strobe to 10,5%", undefined, "level"], ["No strobe to 10", undefined, "function"],
      ["CTO 3200 - 5600K", undefined, "level"], ["Red 0 - 100%", undefined, "level"], ["Red - Green", undefined, "level"],
      ["Fader", undefined, "level"], ["Showroom", undefined, "level"], ["Autumn", undefined, "level"], ["Spindle", undefined, "level"], ["Wavelength", undefined, "level"], ["Prefade", undefined, "level"],
    ];
    it("reads every label of the corpus the same way for one range, and for the ceiling", () => {
      for (const [label, preset, kind] of CORPUS) {
        const ch = channel("Red", [[0, 255, label, preset]])!;
        const read = readRange(ch.capabilities[0]!);
        const what = `${label}${preset ? ` [${preset}]` : ""}`;
        expect({ function: read.function, level: read.level }, what).to.deep.equal(kind === "function" ? { function: true, level: false } : { function: false, level: true });
        expect(colourCeiling(ch), what).to.equal(kind === "function" ? undefined : 255);
      }
    });

    it("reads a label by the same rule among several ranges: a function bounds the level range", () => {
      for (const [label, preset, kind] of CORPUS) {
        if (kind !== "function") continue;
        // the level range runs to 127, the label's range starts at 128: a function there, a colour name beside it included
        const ch = channel("Red", [[0, 127, "Red"], [128, 255, label, preset]])!;
        expect(colourCeiling(ch), `${label}${preset ? ` [${preset}]` : ""}`).to.equal(127);
      }
    });

    it("gives overlapping functions a fixed priority: the one that starts highest, whatever the order", () => {
      const ranges: [number, number, string][] = [[0, 127, "Red"], [128, 220, "Strobe"], [160, 255, "Sound"]];
      expect(functionAt(channel("Red", ranges), 190)).to.equal("Sound");
      expect(functionAt(channel("Red", [...ranges].reverse()), 190)).to.equal("Sound");
      expect(functionAt(channel("Red", ranges), 140)).to.equal("Strobe");
      expect(functionBetween(channel("Red", ranges), 0, 255)).to.equal("Strobe");
    });

    it("keeps a « No strobe » range out of the strobe preview on a capped channel", () => {
      const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>NS</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">No strobe</Capability><Capability Min="128" Max="191">Strobe</Capability><Capability Min="192" Max="255">Red</Capability></Channel>
<Mode Name="M"><Channel Number="0">Red</Channel></Mode></FixtureDefinition>`;
      const dir = mkdtempSync(join(tmpdir(), "light-heads-ns-"));
      mkdirSync(join(dir, "fixtures"));
      writeFileSync(join(dir, "fixtures", "ns.qxf"), xml);
      const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
      venue.fixtures.put({ id: "f", name: "F", manufacturer: "Test", model: "NS", mode: "M", universe: 1, address: 1 });
      const active = (value: number) => {
        const buf = new Uint8Array(512);
        buf[0] = value;
        return Object.keys(venue.strobing([buf]));
      };
      // 192-255 reads as a level but 128-191 is the function; the ceiling is 127: « No strobe » is the level range
      expect([active(64), active(160), active(220)]).to.deep.equal([[], ["f"], []]);
    });

    it("reads the full negations of the white list, a frequency without space, and a show", () => {
      for (const off of ["Strobe off", "Strobe open", "Strobe disabled", "Strobe stop", "Strobe closed"])
        expect(colourCeiling(channel("Red", [[0, 10, off], [11, 127, "Red"], [128, 255, "Strobe"]])), off).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "1-20Hz"]]))).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Show 1"]]))).to.equal(127);
      // a label that names a function and is no full negation of the list is a function, whatever its negation
      for (const label of ["Full on / no strobe", "Red, no strobe", "Sound none", "No strobe at all", "No strobe mode", "No red strobe"]) expect(readRange(channel("Red", [[0, 255, label]])!.capabilities[0]!).function, label).to.equal(true);
      expect(readRange(channel("Red", [[0, 255, "Runway"]])!.capabilities[0]!).function).to.equal(false);
    });

    it("lets a negation through only when the WHOLE label is a full negation of the list, optionally ramping to an explicit percentage", () => {
      for (const label of ["No strobe", "No function", "No effect", "Strobe off", "No strobe at any level", "No strobe at any speed", "No strobe to 10,5%", "No strobe to 10.5%", "No strobe to 100%", "No strobe 1", "No function (0-10)", "No strobe:"])
        expect(readRange(channel("Red", [[0, 255, label]])!.capabilities[0]!), label).to.deep.equal({ function: false, level: true });
      // anything else that names a function is a function: a ramp to a word or a plain number, a progression word beside the function
      for (const label of ["No strobe to max", "No strobe to full", "No strobe to quick", "No strobe to rapid", "No strobe, increasing", "No strobe to 10", "No strobe to 10 per second", "No strobe to any speed", "No strobe to any strobe", "No show", "No random", "No very bright strobe", "No strobe to fast strobe", "Not strobe but pulse", "No show active", "No strobe ... fast", "No strobe 1-20 Hz"])
        expect(readRange(channel("Red", [[0, 255, label]])!.capabilities[0]!), label).to.deep.equal({ function: true, level: false });
    });

    it("reads a strobe off with an aside as a function: the aside is part of what the label names", () => {
      for (const label of ["Strobe off (slow to fast)", "Strobe off (to fast)", "Strobe off (or on)"]) {
        expect(colourCeiling(channel("Red", [[0, 255, label]])), label).to.equal(undefined);
        expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, label]])), label).to.equal(127);
      }
    });

    it("reads the preset alone: an illustration colour on the range hides nothing, a reset is a function by its word", () => {
      const withColour = parseQxf(`<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Col</Model><Type>Color Changer</Type><Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255" Preset="StrobeSlowToFast" Color="#ff0000">Slow to fast</Capability></Channel><Mode Name="M"><Channel Number="0">Red</Channel></Mode></FixtureDefinition>`).channels.get("Red");
      expect(colourCeiling(withColour)).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "Fixture reset (hold 3 seconds)"]]))).to.equal(127);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "No reset"]]))).to.equal(255);
      // a preset of function wins even over a neutral label: the maker declared the function
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [128, 255, "No function", "StrobeSlowToFast"]]))).to.equal(127);
    });

    it("gives two functions of exactly the same range a fixed order: by name, never by the XML", () => {
      const ranges: [number, number, string][] = [[0, 127, "Red"], [128, 191, "Strobe"], [128, 191, "Sound"]];
      expect(functionAt(channel("Red", ranges), 150)).to.equal("Sound");
      expect(functionAt(channel("Red", [...ranges].reverse()), 150)).to.equal("Sound");
      expect(functionBetween(channel("Red", [...ranges].reverse()), 0, 255)).to.equal("Sound");
    });

    it("prefers the narrowest of two functions that start together, whatever their names or order", () => {
      const ranges: [number, number, string][] = [[0, 127, "Red"], [128, 220, "Sound"], [128, 160, "Strobe"]];
      expect(functionAt(channel("Red", ranges), 150)).to.equal("Strobe");
      expect(functionAt(channel("Red", [...ranges].reverse()), 150)).to.equal("Strobe");
    });

    it("orders the first function of a stretch as the function at a value: the narrowest of two that start together, then the name", () => {
      const ranges: [number, number, string][] = [[0, 127, "Red"], [128, 220, "Sound"], [128, 160, "Strobe"]];
      expect(functionBetween(channel("Red", ranges), 150, 150)).to.equal("Strobe");
      expect(functionBetween(channel("Red", [...ranges].reverse()), 150, 150)).to.equal("Strobe");
      expect(functionBetween(channel("Red", ranges), 150, 150)).to.equal(functionAt(channel("Red", ranges), 150));
    });

    it("keeps « No strobe » out of the strobe preview on a channel without ceiling too", () => {
      const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>NC</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="255">No strobe</Capability></Channel><Mode Name="M"><Channel Number="0">Red</Channel></Mode></FixtureDefinition>`;
      const dir = mkdtempSync(join(tmpdir(), "light-heads-nc-"));
      mkdirSync(join(dir, "fixtures"));
      writeFileSync(join(dir, "fixtures", "nc.qxf"), xml);
      const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
      venue.fixtures.put({ id: "f", name: "F", manufacturer: "Test", model: "NC", mode: "M", universe: 1, address: 1 });
      const buf = new Uint8Array(512);
      buf[0] = 200;
      expect(Object.keys(venue.strobing([buf]))).to.deep.equal([]);
    });

    it("takes the lowest bound of overlapping ranges, whatever their order", () => {
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [100, 255, "Strobe"]]))).to.equal(99);
      expect(colourCeiling(channel("Red", [[100, 255, "Strobe"], [0, 127, "Red"]]))).to.equal(99);
      expect(colourCeiling(channel("Red", [[0, 127, "Red"], [0, 255, "Strobe"]]))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 255, "Strobe"], [0, 127, "Red"]]))).to.equal(undefined);
    });

    it("stops the level range at a gap, and at a level that comes back after a function", () => {
      expect(colourCeiling(channel("Red", [[0, 100, "Red"], [110, 200, "Red"], [201, 255, "Strobe"]]))).to.equal(100);
      expect(colourCeiling(channel("Red", [[0, 100, "Red"], [101, 200, "Strobe"], [201, 255, "Red full"]]))).to.equal(100);
    });

    it("leaves a channel whose ceiling is under a quarter of the travel unpainted", () => {
      expect(colourCeiling(channel("Red", [[0, 0, "Off"], [1, 255, "Strobe"]]))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 9, "No function"], [10, 255, "Strobe"]]))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 62, "Red"], [63, 255, "Strobe"]]))).to.equal(undefined);
      expect(colourCeiling(channel("Red", [[0, 63, "Red"], [64, 255, "Strobe"]]))).to.equal(63);
    });

    it("never caps a subtractive channel: cyan, magenta and yellow cut into functions stay unpainted", () => {
      const cmy = [[0, 0, "Open white"], [1, 128, "Cyan (0% to 100% saturation)"], [129, 255, "Forward spin"]] as [number, number, string][];
      expect(colourCeiling(channel("Cyan", cmy, "Cyan"))).to.equal(undefined);
      expect(colourCeiling(channel("Cyan", [[0, 255, "Cyan"]], "Cyan"))).to.equal(255);
    });

    // a Red 0-127 / Strobe 128-255 channel beside a plain Green, and a dimmer; tracks as asked
    const strobing = (tracks?: string[], dimmer = true) => {
      const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>SR</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>${dimmer ? `<Channel Name="Dim" Preset="IntensityDimmer"/>` : ""}
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel>${dimmer ? `<Channel Number="2">Dim</Channel>` : ""}</Mode></FixtureDefinition>`;
      const dir = mkdtempSync(join(tmpdir(), "light-heads-sr-"));
      mkdirSync(join(dir, "fixtures"));
      writeFileSync(join(dir, "fixtures", "sr.qxf"), xml);
      const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
      venue.fixtures.put({ id: "f", name: "F", manufacturer: "Test", model: "SR", mode: "M", universe: 1, address: 1, ...(tracks ? { overrides: { tracks: { enabled: true, fade: tracks } } } : {}) } as never);
      return venue;
    };
    const dmx = (venue: Venue, set: (f: ReturnType<typeof emptyFrame>) => void) => {
      const frame = emptyFrame();
      set(frame);
      const buf = new Uint8Array(512);
      venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
      return { dmx: [...buf.slice(0, 3)], display: venue.displayColors([buf]).f };
    };

    it("never writes more than the ceiling, even for a colour above 1", () => {
      expect(dmx(strobing(), (f) => f.colors.set("f", new Map([[-1, { red: 2 }]]))).dmx[0]).to.equal(127);
    });

    it("caps the faded tracks too: a full red look writes 127, ticked or not", () => {
      const layer = (weight: number) => [{ look: "a", sheet: "a", weight, colors: new Map([[-1, { red: 1, green: 1 }]]), raw: new Map() }];
      for (const ticked of [["Red", "Green", "Dim"], ["Dim"], []]) {
        const venue = strobing(ticked);
        expect(venue.resolve("f") as ResolvedFixture).to.have.property("tracks");
        for (const weight of [1, 0.5]) {
          const out = dmx(venue, (f) => f.tracks.set("f", layer(weight)));
          expect(out.dmx[0], `ticked ${ticked.join("+")} weight ${weight}`).to.be.at.most(127);
          if (weight === 1) expect(out.dmx[0]).to.equal(127);
        }
      }
    });

    it("keeps the function over a colour level on a 16-bit capped channel too, in one sheet or two", () => {
      const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>SRF</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel><Channel Name="Red fine"><Group Byte="1">Intensity</Group><Colour>Red</Colour></Channel><Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Red fine</Channel><Channel Number="2">Green</Channel></Mode></FixtureDefinition>`;
      const dir = mkdtempSync(join(tmpdir(), "light-heads-srf-"));
      mkdirSync(join(dir, "fixtures"));
      writeFileSync(join(dir, "fixtures", "srf.qxf"), xml);
      const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
      venue.fixtures.put({ id: "f", name: "F", manufacturer: "Test", model: "SRF", mode: "M", universe: 1, address: 1, overrides: { tracks: { enabled: true, fade: ["Red"] } } } as never);
      expect([...(resolved(venue, "f").tracks?.fine ?? [])], "a ticked 16-bit pair").to.deep.equal([[0, 1]]);
      for (const sameSheet of [false, true])
        for (const merge of ["last", "highest"] as const) {
          const lvl = { look: "b", sheet: sameSheet ? "s" : "b", weight: 0.75, raw: new Map([[0, 100], [1, 0]]) };
          const fn = { look: "a", sheet: sameSheet ? "s" : "a", weight: 0.25, raw: new Map([[0, 200], [1, 0]]) };
          const frame = emptyFrame();
          frame.tracks.set("f", [fn, lvl]);
          const buf = new Uint8Array(512);
          venue.toDmx(frame, [buf], new Map(), { now: 0, merge });
          expect([buf[0], buf[1]], `${merge}${sameSheet ? " same sheet" : ""}`).to.deep.equal([200, 0]);
        }
    });

    it("counts only the layers that write a function on a capped channel: a painting or a look that does not touch it carries nothing there", () => {
      const venueOf = (fine: boolean, fade: string[]) => {
        const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>SRP</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel>${fine ? `<Channel Name="Red fine"><Group Byte="1">Intensity</Group><Colour>Red</Colour></Channel>` : ""}<Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel>${fine ? `<Channel Number="1">Red fine</Channel><Channel Number="2">Green</Channel>` : `<Channel Number="1">Green</Channel>`}</Mode></FixtureDefinition>`;
        const dir = mkdtempSync(join(tmpdir(), "light-heads-srp-"));
        mkdirSync(join(dir, "fixtures"));
        writeFileSync(join(dir, "fixtures", "srp.qxf"), xml);
        const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
        venue.fixtures.put({ id: "f", name: "F", manufacturer: "Test", model: "SRP", mode: "M", universe: 1, address: 1, overrides: { tracks: { enabled: true, fade } } } as never);
        return venue;
      };
      for (const fine of [false, true])
        for (const fade of [[], ["Red"]])
          for (const merge of ["last", "highest"] as const)
            for (const painterFirst of [true, false])
              for (const other of ["painting", "untouched"] as const)
                for (const weight of [0.25, 0.51, 0.75, 1]) {
                  const venue = venueOf(fine, fade);
                  const second = fine ? new Map([[0, 200], [1, 0]]) : new Map([[0, 200]]);
                  const fn = { look: "b", sheet: "s", weight, raw: second };
                  const first = other === "painting"
                    ? { look: "a", sheet: "s", weight: 1, colors: new Map([[-1, { red: 1, green: 0 }]]), raw: new Map<number, number>() }
                    : { look: "a", sheet: "s", weight: 1, raw: new Map([[fine ? 2 : 1, 100]]) };
                  const frame = emptyFrame();
                  frame.tracks.set("f", painterFirst ? [first, fn] : [fn, first]);
                  const buf = new Uint8Array(512);
                  venue.toDmx(frame, [buf], new Map(), { now: 0, merge });
                  expect(buf[0], `${fine ? "16" : "8"} bits, ticked ${fade.length}, ${merge}, ${other} ${painterFirst ? "first" : "second"}, weight ${weight}`).to.equal(200);
                }
    });

    it("keeps a layer that writes only another channel out of the jump ranges of a capped channel", () => {
      const venue = strobing(["Red"], false);
      const r = resolved(venue, "f");
      const tracks = { ...r.tracks!, ranges: new Map([[0, [{ offset: 0, min: 10, max: 20 }]]]) };
      const a = { look: "a", sheet: "s", weight: 1, raw: new Map([[0, 180]]) };
      const b = { look: "b", sheet: "s", weight: 1, raw: new Map([[0, 220]]) };
      const green = { look: "c", sheet: "s", weight: 1, raw: new Map([[1, 100]]) };
      const red = (layers: typeof a[]) => composeTracks(r, tracks, layers as never, { merge: "last", intensity: 1 }).get(0);
      expect(red([a, b])).to.equal(200);
      expect(red([a, b, green])).to.equal(red([a, b]));
      expect(red([green, a, b])).to.equal(red([a, b]));
    });

    it("classes a look's dimmer by the layers' own values: a function on red elsewhere does not change it, with or without tracks", () => {
      const level = (look: string, red: number, extra: [number, number][] = []) => ({ look, sheet: look, weight: 1, level: new Map([[0, 0.5], [2, 0.5]]), raw: new Map<number, number>([[0, red], ...extra]) });
      const dimmerOf = (tracks: boolean, withFunction: boolean) => {
        const venue = strobing(tracks ? [] : undefined, true);
        const frame = emptyFrame();
        const first = level("a", 100, [[2, 200]]);
        const second = level("b", 200);
        if (tracks) frame.tracks.set("f", withFunction ? [first, second] : [first]);
        else {
          const writes = (l: typeof first) => [...l.raw].map(([offset, value]) => [offset, { value, weight: l.weight, look: l.look, sheet: l.sheet, level: 0.5 }] as const);
          const byOffset = new Map<number, { value: number; weight: number; look: string; sheet: string; level: number }[]>();
          for (const l of withFunction ? [first, second] : [first]) for (const [offset, write] of writes(l)) byOffset.set(offset, [...(byOffset.get(offset) ?? []), write]);
          frame.raw.set("f", byOffset);
        }
        const buf = new Uint8Array(512);
        venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
        return [buf[0], buf[2]];
      };
      for (const tracks of [false, true]) {
        expect(dimmerOf(tracks, false)[1], `${tracks ? "tracks" : "no tracks"}, level look alone`).to.equal(200);
        expect(dimmerOf(tracks, true), `${tracks ? "tracks" : "no tracks"}, with a function on red`).to.deep.equal([200, 200]);
      }
    });

    it("keeps the dimmer carried by a look that writes it, whatever the order of looks writing red level and function", () => {
      const c = { look: "c", sheet: "c", weight: 1, raw: new Map([[2, 0]]) };
      const a = { look: "a", sheet: "a", weight: 1, raw: new Map([[0, 100]]) };
      const b = { look: "b", sheet: "b", weight: 1, raw: new Map([[0, 200]]) };
      const cases: [typeof c[], number[]][] = [[[c, a], [100, 255]], [[b, c, a], [200, 255]], [[c, a, b], [200, 255]]];
      for (const fade of [[], ["Dim"], ["Red", "Green", "Dim"]])
        for (const merge of ["last", "highest"] as const)
          for (const [layers, expected] of cases) {
            const venue = strobing(fade, true);
            const frame = emptyFrame();
            frame.tracks.set("f", layers as never);
            const buf = new Uint8Array(512);
            venue.toDmx(frame, [buf], new Map(), { now: 0, merge });
            // a ticked dimmer: the raw dimmer of look c replaces the painted one and holds, whatever launches after (decision of 2026-11-30,
            // « Canaux bruts de machine »); an unticked one keeps the dominance by weight (the dimmer is open at the last launched look)
            const held = fade.includes("Dim") ? [expected[0]!, 0] : expected;
            expect([buf[0], buf[2]], `${fade.join("+") || "none"} ${merge} ${layers.map((l) => l.look).join("")}`).to.deep.equal(held);
          }
    });

    it("lights the fixture by a layer writing a colour level on red, even beside another's function there, as without tracks", () => {
      const outputs = (tracks: boolean) => {
        const venue = strobing(tracks ? [] : undefined, true);
        const frame = emptyFrame();
        const lvl = { look: "a", sheet: "a", weight: 1, raw: new Map([[0, 100]]) };
        const fn = { look: "b", sheet: "b", weight: 1, raw: new Map([[0, 200]]) };
        if (tracks) frame.tracks.set("f", [lvl, fn] as never);
        else frame.raw.set("f", new Map([[0, [lvl, fn].map((l) => ({ value: l.raw.get(0)!, weight: l.weight, look: l.look, sheet: l.sheet }))]]));
        const buf = new Uint8Array(512);
        venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
        return [buf[0], buf[2]];
      };
      expect(outputs(true)).to.deep.equal(outputs(false));
    });

    it("scales the faded tracks' colour to the ceiling, and never past it", () => {
      const layer = (weight: number, red: number) => [{ look: "a", sheet: "a", weight, colors: new Map([[-1, { red, green: 0 }]]), raw: new Map() }];
      const venue = strobing([], false);
      expect(dmx(venue, (f) => f.tracks.set("f", layer(1, 1))).dmx[0]).to.equal(127);
      expect(dmx(venue, (f) => f.tracks.set("f", layer(1, 0.5))).dmx[0]).to.equal(64);
      expect(dmx(venue, (f) => f.tracks.set("f", layer(1, 2))).dmx[0]).to.equal(127);
    });

    const haloVenue = (dimmer: boolean) => {
      const cap = (name: string, colour: string) => `<Channel Name="${name}"><Group Byte="0">Intensity</Group><Colour>${colour}</Colour><Capability Min="0" Max="127">${name}</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel>`;
      const rgb = (n: string) => ["Red", "Green", "Blue"].map((c) => `<Channel Name="${c} ${n}" Preset="Intensity${c}"/>`).join("");
      const names = [..."123".split("").flatMap((n) => ["Red", "Green", "Blue"].map((c) => `${c} ${n}`)).slice(0, 6), "Halo Red", "Halo Green", "Halo Blue", ...(dimmer ? ["Dim"] : [])];
      const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Halo</Model><Type>Color Changer</Type>${rgb("1")}${rgb("2")}${cap("Halo Red", "Red")}${cap("Halo Green", "Green")}${cap("Halo Blue", "Blue")}${dimmer ? `<Channel Name="Dim" Preset="IntensityDimmer"/>` : ""}
<Mode Name="M">${names.map((n, i) => `<Channel Number="${i}">${n}</Channel>`).join("")}</Mode></FixtureDefinition>`;
      const dir = mkdtempSync(join(tmpdir(), "light-heads-halo-"));
      mkdirSync(join(dir, "fixtures"));
      writeFileSync(join(dir, "fixtures", "halo.qxf"), xml);
      const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
      venue.fixtures.put({ id: "f", name: "F", manufacturer: "Test", model: "Halo", mode: "M", universe: 1, address: 1 });
      return venue;
    };

    it("lets a function written by one track layer win a capped channel: the other layers' paint there is gone", () => {
      const painted = { look: "a", sheet: "a", weight: 1, colors: new Map([[-1, { red: 1, green: 0 }]]), raw: new Map<number, number>() };
      const fn = { look: "b", sheet: "b", weight: 1, raw: new Map([[0, 200]]) };
      for (const tracks of [["Red", "Green"], []]) {
        const venue = strobing(tracks, false);
        expect(dmx(venue, (f) => f.tracks.set("f", [painted])).dmx[0], `paint alone, ${tracks.length}`).to.equal(127);
        expect(dmx(venue, (f) => f.tracks.set("f", [painted, fn])).dmx[0], `with a function, ${tracks.length}`).to.equal(200);
      }
    });

    it("gives the same winner with and without tracks when a function and a colour level meet on a capped channel", () => {
      const fn = { look: "a", sheet: "a", weight: 1, raw: new Map([[0, 200]]) };
      for (const merge of ["last", "highest"] as const)
        for (const tracks of [undefined, [], ["Red", "Green"]] as (string[] | undefined)[])
          for (const lvlFirst of [false, true])
            for (const [weight, sameSheet] of [[1, false], [0.5, false], [0.75, true], [0.5, true]] as const) {
              const fnSheet = { ...fn, sheet: sameSheet ? "s" : "a", weight: sameSheet ? 0.25 : 1 };
              const lvl = { look: "b", sheet: sameSheet ? "s" : "b", weight, raw: new Map([[0, 100]]) };
              const layers = lvlFirst ? [lvl, fnSheet] : [fnSheet, lvl];
              const venue = strobing(tracks, false);
              const frame = emptyFrame();
              frame.intensity.set("f", 0.5);
              if (tracks) frame.tracks.set("f", layers);
              else frame.raw.set("f", new Map([[0, layers.map((l) => ({ value: l.raw.get(0)!, weight: l.weight, look: l.look, sheet: l.sheet }))]]));
              const buf = new Uint8Array(512);
              venue.toDmx(frame, [buf], new Map(), { now: 0, merge });
              expect(buf[0], `${merge} ${tracks ? `tracks ${tracks.join("+") || "none"}` : "no tracks"} ${lvlFirst ? "level first" : "function first"} weight ${weight}${sameSheet ? " same sheet" : ""}`).to.equal(200);
            }
    });

    it("classes a raw value on a capped halo channel by its value too", () => {
      const venue = haloVenue(false);
      const r = resolved(venue, "f");
      expect([...r.accent], "the halo is an accent head").to.deep.equal([2]);
      expect(r.colourCeil.get(6)).to.equal(127);
      const raw = (value: number, intensity: number) => {
        const frame = emptyFrame();
        frame.intensity.set("f", intensity);
        frame.raw.set("f", new Map([[6, [{ value, weight: 1, look: "a", sheet: "a" }]]]));
        const buf = new Uint8Array(512);
        venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
        return buf[6];
      };
      expect([raw(100, 0.5), raw(200, 0.5), raw(200, 0)]).to.deep.equal([50, 200, 200]);
    });

    it("fades the dimmer under a look that writes a function on a capped halo channel, as under a machine look", () => {
      const venue = haloVenue(true);
      const dim = (value: number, weight: number) => {
        const frame = emptyFrame();
        frame.raw.set("f", new Map([[6, [{ value, weight, look: "a", sheet: "a" }]]]));
        const buf = new Uint8Array(512);
        venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
        return [buf[6], buf[9]];
      };
      expect(dim(200, 1)).to.deep.equal([200, 255]);
      expect(dim(200, 0.5)).to.deep.equal([200, 128]); // a function: a machine look, its weight doses the dimmer
      expect(dim(100, 0.5)).to.deep.equal([50, 255]); // a colour level of the halo: dosed by its weight, no machine look
    });

    it("writes a look's raw value on a capped channel as it is, like a machine channel: no dosing by weight", () => {
      const venue = strobing();
      for (const [weight, dim] of [[0.25, 64], [0.5, 128], [1, 255]] as const)
        expect(dmx(venue, (f) => f.raw.set("f", new Map([[0, [{ value: 230, weight, look: "a", sheet: "a" }]]]))).dmx).to.deep.equal([230, 0, dim]);
    });

    it("shows a value past the ceiling no brighter than full under a dimmer", () => {
      const venue = strobing();
      const shown = (red: number) => {
        const buf = new Uint8Array(512);
        buf[0] = red;
        buf[2] = 128;
        return venue.displayColors([buf]).f;
      };
      expect(shown(255)).to.deep.equal(shown(127));
    });

    it("shows a raw value past the ceiling as a full red, never past it", () => {
      expect(dmx(strobing(), (f) => f.raw.set("f", new Map([[0, [{ value: 255, weight: 1, look: "a", sheet: "a" }]]]))).display).to.deep.equal(["#ff0000"]);
      expect(dmx(strobing(), (f) => f.colors.set("f", new Map([[-1, { red: 1 }]]))).display).to.deep.equal(["#ff0000"]);
    });

    it("writes the ceiling, never more, for a full red look on a Red 0-127 / Strobe 128-255 channel", () => {
      const xml = `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Strobing Red</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel></Mode></FixtureDefinition>`;
      const dir = mkdtempSync(join(tmpdir(), "light-heads-ceil-"));
      mkdirSync(join(dir, "fixtures"));
      writeFileSync(join(dir, "fixtures", "strobing-red.qxf"), xml);
      const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
      venue.fixtures.put({ id: "sr", name: "SR", manufacturer: "Test", model: "Strobing Red", mode: "M", universe: 1, address: 1 });
      expect([...resolved(venue, "sr").colourCeil.entries()]).to.deep.equal([[0, 127]]);
      for (const [level, expected] of [[1, 127], [0.5, 64], [0, 0]] as const) {
        const frame = emptyFrame();
        frame.colors.set("sr", new Map([[-1, { red: level, green: 1 }]]));
        const buf = new Uint8Array(512);
        venue.toDmx(frame, [buf], new Map(), { now: 0, merge: "last" });
        expect([buf[0], buf[1]]).to.deep.equal([expected, 255]);
      }
      // the preview shows that full colour as full red
      const full = emptyFrame();
      full.colors.set("sr", new Map([[-1, { red: 1 }]]));
      const out = new Uint8Array(512);
      venue.toDmx(full, [out], new Map(), { now: 0, merge: "last" });
      expect(venue.displayColors([out]).sr).to.deep.equal(["#ff0000"]);
    });
  });

  it("joins a qualified lone channel to the part sharing the most words (« Spot » and « Spot Inner » both prefix it)", () => {
    const rgb = (part: string): [string, string][] => [[`${part} - Red`, "Red"], [`${part} - Green`, "Green"], [`${part} - Blue`, "Blue"]];
    const xml = qxf("Spots", [...rgb("Spot"), ...rgb("Spot Inner"), ["Spot Inner - White - all pixels", "White"]]);
    const names = headNames(xml);
    expect(names).to.have.length(2);
    expect(names.some((n) => n.endsWith("Spot Inner - Blue/Spot Inner - White - all pixels"))).to.equal(true);
    expect(names.some((n) => n.includes("White") && n.startsWith("0:Spot - Red"))).to.equal(false);
  });

  it("shows white x dimmer only for subtractive colour channels: an RGB running a function from 0 stays dark at 0", () => {
    const fn = (name: string) => `<Channel Name="${name}"><Group Byte="0">Intensity</Group><Colour>${name}</Colour><Capability Min="0" Max="0">Open white / auto</Capability><Capability Min="1" Max="128">${name} (0% to 100%)</Capability><Capability Min="129" Max="255">Forward spin (slow to fast)</Capability></Channel>`;
    const defn = (model: string, colours: string[]) => `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Moving Head</Type><Channel Name="Dim" Preset="IntensityDimmer"/>${colours.map(fn).join("")}
<Mode Name="M">${["Dim", ...colours].map((n, i) => `<Channel Number="${i}">${n}</Channel>`).join("")}</Mode></FixtureDefinition>`;
    const dir = mkdtempSync(join(tmpdir(), "light-heads-eclipse-"));
    mkdirSync(join(dir, "fixtures"));
    writeFileSync(join(dir, "fixtures", "eclipse.qxf"), defn("Eclipse", ["Red", "Green", "Blue"]));
    writeFileSync(join(dir, "fixtures", "cmy.qxf"), defn("CMY", ["Cyan", "Magenta", "Yellow"]));
    const venue = new Venue(new FolderStore(join(dir, "venue")), [join(dir, "fixtures")]);
    venue.fixtures.put({ id: "ecl", name: "E", manufacturer: "Test", model: "Eclipse", mode: "M", universe: 1, address: 1 });
    venue.fixtures.put({ id: "cmy", name: "C", manufacturer: "Test", model: "CMY", mode: "M", universe: 1, address: 11 });
    expect(resolved(venue, "ecl").levelDimmer).to.equal(true); // a function from 0: nothing to paint
    const buf = new Uint8Array(512);
    buf[0] = 255; // Eclipse dimmer full, its colour channels at 0: dark
    buf[10] = 255; // CMY dimmer full, 0 = open white
    const shown = venue.displayColors([buf]);
    expect(shown.ecl).to.deep.equal(["#000000"]);
    expect(shown.cmy).to.deep.equal(["#ffffff"]);
  });

  it("never takes a resolution for a part number: « Flower Effect 1 - Red (8bit) » is part 1, « Background - Red (8bit) » no number", () => {
    expect(partOf("Flower Effect 1 - Red (8bit)")).to.deep.equal({ words: "flower effect", number: 1 });
    expect(partOf("Background - Red (8bit)")).to.deep.equal({ words: "background" });
    expect(partOf("Red 16 bit")).to.deep.equal({ words: "" });
    expect(partOf("Spot 2 Red (16-bit)")).to.deep.equal({ words: "spot", number: 2 });
    // a moving head with two flower effects and a background: the numbered effects first, then the background as
    // patched; its « White … - all pixels » only qualifies the background and joins it
    const rgbw = (part: string): [string, string][] => ["Red", "Green", "Blue", "White"].map((c) => [`${part} - ${c} (8bit)`, c]);
    const bg: [string, string][] = [...rgbw("Background").slice(0, 3), ["Background - White (8bit) - all pixels", "White"]];
    const xml = qxf("Flowers", [...bg, ...rgbw("Flower Effect 1"), ...rgbw("Flower Effect 2")]);
    expect(headNames(xml)).to.deep.equal([
      "0:Flower Effect 1 - Red (8bit)/Flower Effect 1 - Green (8bit)/Flower Effect 1 - Blue (8bit)/Flower Effect 1 - White (8bit)",
      "1:Flower Effect 2 - Red (8bit)/Flower Effect 2 - Green (8bit)/Flower Effect 2 - Blue (8bit)/Flower Effect 2 - White (8bit)",
      "2:Background - Red (8bit)/Background - Green (8bit)/Background - Blue (8bit)/Background - White (8bit) - all pixels",
    ]);
    const def = parseQxf(xml);
    expect(headsOf(def, def.modes[0]!).escaped).to.deep.equal([]);
  });

  it("names a part by its first number: « Spots 1+4 » comes before « Spots 2+3 »", () => {
    expect(partOf("Spots 2+3 Red")).to.deep.equal({ words: "spots", number: 2 });
    expect(partOf("Spots 1+4 Red")).to.deep.equal({ words: "spots", number: 1 });
    const pair = (n: string): [string, string][] => [[`Spots ${n} Red`, "Red"], [`Spots ${n} Green`, "Green"], [`Spots ${n} Blue`, "Blue"]];
    // before: the last number won (4 and 3), and « Spots 2+3 » became the first head
    expect(headNames(qxf("Pairs", [...pair("1+4"), ...pair("2+3")]))).to.deep.equal(["0:Spots 1+4 Red/Spots 1+4 Green/Spots 1+4 Blue", "1:Spots 2+3 Red/Spots 2+3 Green/Spots 2+3 Blue"]);
  });

  it("finds the zones by the number left once the colour words are out, in French or English, wherever it stands", () => {
    expect(partOf("Rouge 2")).to.deep.equal({ words: "", number: 2 });
    expect(partOf("LED 1 Red")).to.deep.equal({ words: "", number: 1 });
    expect(partOf("Red (1)")).to.deep.equal({ words: "", number: 1 });
    expect(partOf("1 Red")).to.deep.equal({ words: "", number: 1 });
    expect(partOf("Spot 1 Red")).to.deep.equal({ words: "spot", number: 1 });
    const fr = qxf("FR", [["Rouge 1", "Red"], ["Vert 1", "Green"], ["Bleu 1", "Blue"], ["Rouge 2", "Red"], ["Vert 2", "Green"], ["Bleu 2", "Blue"]]);
    expect(headNames(fr)).to.deep.equal(["0:Rouge 1/Vert 1/Bleu 1", "1:Rouge 2/Vert 2/Bleu 2"]);
    const led = qxf("LED", [["LED 1 Red", "Red"], ["LED 1 Green", "Green"], ["LED 2 Red", "Red"], ["LED 2 Green", "Green"]]);
    expect(headNames(led)).to.deep.equal(["0:LED 1 Red/LED 1 Green", "1:LED 2 Red/LED 2 Green"]);
    // a white told apart by its temperature is not a second zone
    expect(headNames(qxf("TW", [["Warm White", "White"], ["Cool White", "White"]]))).to.deep.equal(["-1:Warm White"]);
  });

  it("names accents carefully: no back face, no numbered ring, no declared ring; a declared halo or aura is one", () => {
    const sides = qxf("Sides", [["Front Red", "Red"], ["Front Green", "Green"], ["Back Red", "Red"], ["Back Green", "Green"]]);
    expect(headNames(sides)).to.deep.equal(["0:Front Red/Front Green", "1:Back Red/Back Green"]);
    const rings = qxf("Rings", [["Ring 1 Red", "Red"], ["Ring 1 Green", "Green"], ["Ring 2 Red", "Red"], ["Ring 2 Green", "Green"]]);
    expect(headNames(rings)).to.deep.equal(["0:Ring 1 Red/Ring 1 Green", "1:Ring 2 Red/Ring 2 Green"]);
    const chans: [string, string][] = [["Beam Red", "Red"], ["Beam Green", "Green"], ["Ring Red", "Red"], ["Ring Green", "Green"]];
    const declared = [{ name: "M", channels: chans.map(([n]) => n), heads: [["Beam Red", "Beam Green"], ["Ring Red", "Ring Green"]] }];
    expect(headNames(qxf("Declared ring", chans, declared))).to.deep.equal(["0:Beam Red/Beam Green", "1:Ring Red/Ring Green"]);
    const aura: [string, string][] = [["Beam Red", "Red"], ["Beam Green", "Green"], ["Aura Red", "Red"], ["Aura Green", "Green"]];
    const auraModes = [{ name: "M", channels: aura.map(([n]) => n), heads: [["Beam Red", "Beam Green"], ["Aura Red", "Aura Green"]] }];
    expect(headNames(qxf("Aura", aura, auraModes))).to.deep.equal(["0:Beam Red/Beam Green", "*1:Aura Red/Aura Green"]);
  });

  it("makes every part a full head when they are all named as accents, and keeps the head numbers whatever the accent", () => {
    const halos = qxf("Halos", [["Halo 1 Red", "Red"], ["Halo 1 Green", "Green"], ["Halo 2 Red", "Red"], ["Halo 2 Green", "Green"]]);
    expect(headNames(halos)).to.deep.equal(["0:Halo 1 Red/Halo 1 Green", "1:Halo 2 Red/Halo 2 Green"]);
    // zone 1 marked as the accent stays head 0: a canvas cell on head 1 keeps driving zone 2
    const marked = headNames(readFileSync(WASH, "utf8"), { accent: ["Red 1", "Green 1", "Blue 1", "White 1"] });
    expect(marked.slice(0, 2)).to.deep.equal(["*0:Red 1/Green 1/Blue 1/White 1", "1:Red 2/Green 2/Blue 2/White 2"]);
  });

  it("applies an accent list only to the modes that have one of its channels, detecting by name in the others", () => {
    const chans: [string, string][] = [["Red 1", "Red"], ["Green 1", "Green"], ["Red 2", "Red"], ["Green 2", "Green"], ["Halo Red", "Red"], ["Halo Green", "Green"], ["Halo R", "Red"], ["Halo G", "Green"]];
    const xml = qxf("Two modes", chans, [
      { name: "Full", channels: ["Red 1", "Green 1", "Red 2", "Green 2", "Halo Red", "Halo Green"] },
      { name: "Short", channels: ["Red 1", "Green 1", "Red 2", "Green 2", "Halo R", "Halo G"] },
    ]);
    expect(headNames(xml, { accent: ["Red 2", "Green 2"] }, 0).filter((h) => h.startsWith("*"))).to.deep.equal(["*1:Red 2/Green 2"]);
    expect(headNames(xml, { accent: ["Halo Red", "Halo Green"] }, 1).filter((h) => h.startsWith("*"))).to.deep.equal(["*2:Halo R/Halo G"]); // by name: none of its channels in this mode
    // a list covering part of a head, or naming no colour channel, is told
    const problems = accentProblems(parseQxf(xml), ["Halo Red", "Red 2", "Speed"]);
    expect(problems.unknown).to.deep.equal(["Speed"]);
    expect(problems.partial).to.deep.equal([
      { mode: "Full", head: ["Red 2", "Green 2"] },
      { mode: "Full", head: ["Halo Red", "Halo Green"] },
      { mode: "Short", head: ["Red 2", "Green 2"] },
    ]);
    expect(accentProblems(parseQxf(xml), ["Halo Red", "Halo Green", "Halo R", "Halo G"])).to.deep.equal({ unknown: [], partial: [], every: [] });
    // every head marked: no full head would be left beside the accent
    expect(accentProblems(parseQxf(xml), ["Red 1", "Green 1", "Red 2", "Green 2", "Halo Red", "Halo Green"]).every).to.deep.equal(["Full"]);
  });

  it("does not report colours a definition with declared heads keeps out of them (a master, a background)", () => {
    const chans: [string, string][] = [["Red (all pixels)", "Red"], ["Red 1", "Red"], ["Green 1", "Green"], ["Red 2", "Red"], ["Green 2", "Green"]];
    const def = parseQxf(qxf("Master", chans, [{ name: "M", channels: chans.map(([n]) => n), heads: [["Red 1", "Green 1"], ["Red 2", "Green 2"]] }]));
    expect(headsOf(def, def.modes[0]!).escaped).to.deep.equal([]);
  });
});

describe("a capped colour channel under faders, the grand master and the DCAs", () => {
  async function rig(dimmer: boolean) {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-heads-gm-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    writeFileSync(
      join(dataRoot, "fixtures", "sr.qxf"),
      `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>SR</Model><Type>Color Changer</Type>
<Channel Name="Red"><Group Byte="0">Intensity</Group><Colour>Red</Colour><Capability Min="0" Max="127">Red</Capability><Capability Min="128" Max="255">Strobe</Capability></Channel><Channel Name="Green" Preset="IntensityGreen"/>${dimmer ? `<Channel Name="Dim" Preset="IntensityDimmer"/>` : ""}
<Mode Name="M"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel>${dimmer ? `<Channel Number="2">Dim</Channel>` : ""}</Mode></FixtureDefinition>`,
    );
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
    await run("venue.fixture.put", { fixture: { id: "f", name: "F", manufacturer: "Test", model: "SR", mode: "M", universe: 1, address: 1 } });
    await run("venue.canvas.auto", { id: "c", name: "C", fixtures: ["f"] });
    const out = () => {
      const b = [new Uint8Array(512)];
      p.runtime.render(b);
      p.runtime.render(b);
      return [...b[0]!.slice(0, dimmer ? 3 : 2)];
    };
    const look = (id: string, steps: number[][], extra: number[] = []) => ({ id, name: id, canvas: "c", technique: { kind: "aucune" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, channels: { targets: [{ fixture: "f", offset: 0 }, ...extra.map((offset) => ({ fixture: "f", offset }))], steps } });
    return { run, out, look };
  }

  it("never doses a function a fader asks, by the grand master or a DCA", async () => {
    const { run, out } = await rig(false);
    await run("grandmaster.set", { level: 0.5 });
    await run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 128, max: 255 } } });
    expect(out()[0]).to.equal(255);
    await run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 0, range: { min: 128, max: 255 } } });
    expect(out()[0]).to.equal(128);
    // a colour level on the same channel is dosed as ever
    await run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 0, max: 127 } } });
    expect(out()[0]).to.equal(64);
  });

  it("never doses a function a look writes by the DCA of a fader on the channel", async () => {
    const { run, out, look } = await rig(false);
    await run("look.put", { look: look("fnl", [[200]]) });
    await run("look.go", { id: "fnl" });
    await run("group.put", { group: { id: "g", name: "G", members: { fixtures: [], looks: [], groups: [] }, master: { level: 0.5, mute: false }, presets: { included: [], excluded: [] } } });
    await run("fader.put", { fader: { id: "kept", name: "Kept", channels: [{ fixture: "f", offset: 0 }], level: 0, range: { min: 0, max: 127 }, dca: "g" } });
    expect(out()[0]).to.equal(200);
    await run("grandmaster.set", { level: 0.5 });
    expect(out()[0]).to.equal(200);
    // explain follows: the DCA of the fader does not reach what is sent, which no one doses
    const e = (await run("dmx.explain", { universe: 1, channel: 1 })) as { faderDcas?: unknown; undosed?: true };
    expect(e.faderDcas).to.equal(undefined);
    expect(e.undosed).to.equal(true);
  });

  it("sends the function a panel mode asks as it is, whatever the grand master", async () => {
    const { run, out } = await rig(false);
    await run("fixture.channel.mode", { fixture: "f", channel: "Red", mode: "Strobe" });
    const full = out()[0];
    await run("grandmaster.set", { level: 0.5 });
    expect(full).to.be.at.least(128);
    expect(out()[0]).to.equal(full);
  });

  it("counts a capped channel a look writes a function on as no colour in dmx.explain, at the step it is on", async () => {
    const { run, look } = await rig(true);
    await run("group.put", { group: { id: "half", name: "Half", members: { fixtures: [], looks: [], groups: [] }, master: { level: 0.5, mute: false }, presets: { included: ["both", "fnfirst"], excluded: [] } } });
    type Why = { rawLooks: { id: string; level?: number }[] };
    // red 200 (a function) and the dimmer at 255: the dimmer carries the level, the red does not
    await run("look.put", { look: look("both", [[200, 255]], [2]) });
    await run("look.go", { id: "both" });
    const dim = (await run("dmx.explain", { universe: 1, channel: 3 })) as Why;
    expect(dim.rawLooks.map((l) => [l.id, l.level])).to.deep.equal([["both", 0.5]]);
    const red = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why;
    expect(red.rawLooks.map((l) => [l.id, l.level])).to.deep.equal([["both", undefined]]);
    await run("look.stop", { id: "both" });
    // steps 200 then 100: it is on the first, a function, whatever the other
    await run("look.put", { look: look("fnfirst", [[200], [100]]) });
    await run("look.go", { id: "fnfirst" });
    const first = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why & { intensity?: { dosesRaw?: true } };
    expect(first.rawLooks.map((l) => [l.id, l.level])).to.deep.equal([["fnfirst", undefined]]);
    expect(first.intensity).to.not.have.property("dosesRaw");
  });

  it("says undosed, without a raw dose, as soon as a function reaches the channel, whatever sits beside it", async () => {
    type Why = { undosed?: true; intensity?: { dosesRaw?: true }; faderDcas?: unknown; rawLooks: { level?: number }[] };
    const check = async (setup: (r: Awaited<ReturnType<typeof rig>>) => Promise<void>, expected: number, name: string) => {
      const r = await rig(false);
      await r.run("grandmaster.set", { level: 0.5 });
      await r.run("group.put", { group: { id: "g", name: "G", members: { fixtures: [], looks: [], groups: [] }, master: { level: 0.5, mute: false }, presets: { included: ["fn", "lvl"], excluded: [] } } });
      await setup(r);
      expect(r.out()[0], name).to.equal(expected);
      const e = (await r.run("dmx.explain", { universe: 1, channel: 1 })) as Why;
      expect(e.undosed, name).to.equal(true);
      expect(e.intensity, name).to.not.have.property("dosesRaw");
      expect(e.faderDcas, name).to.equal(undefined);
      expect(e.rawLooks.map((l) => l.level), name).to.deep.equal(e.rawLooks.map(() => undefined));
    };
    await check(async (r) => { await r.run("look.put", { look: r.look("fn", [[200]]) }); await r.run("look.put", { look: r.look("lvl", [[100]]) }); await r.run("look.go", { id: "fn" }); await r.run("look.go", { id: "lvl" }); }, 200, "function look + level look");
    await check(async (r) => { await r.run("look.put", { look: r.look("lvl", [[100]]) }); await r.run("look.go", { id: "lvl" }); await r.run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 128, max: 255 }, dca: "g" } }); }, 128, "level look + function fader (its own DCA still doses it)");
    await check(async (r) => { await r.run("look.put", { look: r.look("fn", [[200]]) }); await r.run("look.go", { id: "fn" }); await r.run("fader.put", { fader: { id: "kept", name: "Kept", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 0, max: 100 }, dca: "g" } }); }, 200, "function look + level fader");
    // a function fader linked to a DCA, no look: undosed, and no DCA said to dose it
    await check(async (r) => { await r.run("fader.put", { fader: { id: "fnf", name: "Fnf", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 128, max: 255 }, dca: "g" } }); }, 128, "function fader alone (its own DCA still doses it)");
  });

  it("keeps the own DCA of a function fader, as on a machine channel: the grand master and the DCAs of the fixture or of a look do not dose it", async () => {
    type Why = { undosed?: true; faderDcas?: unknown; faders: { dcas: { id: string }[]; grandMaster?: number; effective: number }[] };
    const fader = (dca?: string) => ({ fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 128, max: 255 }, ...(dca ? { dca } : {}) } });
    const group = (level: number) => ({ group: { id: "g", name: "G", members: { fixtures: [], looks: [], groups: [] }, master: { level, mute: false }, presets: { included: [], excluded: [] } } });
    const { run, out } = await rig(false);
    await run("group.put", group(0.5));
    await run("fader.put", fader("g"));
    expect(out()[0]).to.equal(128);
    const e = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why;
    expect(e.undosed).to.equal(true);
    expect(e.faderDcas).to.equal(undefined); // nothing else doses the byte
    expect(e.faders[0]!.dcas.map((d) => d.id)).to.deep.equal(["g"]); // the fader's own DCA does
    expect(e.faders[0]!.grandMaster).to.equal(undefined);
    await run("group.put", group(0));
    expect(out()[0]).to.equal(0); // a DCA at 0 cuts the strobe
    await run("fader.put", fader());
    await run("grandmaster.set", { level: 0.5 });
    expect(out()[0]).to.equal(255); // the grand master alone does not
  });

  it("judges a function fader by the byte it really sends after its own DCA, in dmx.explain", async () => {
    type Why = { undosed?: true; intensity?: { dosesRaw?: true }; faderDcas?: { dcas: { id: string }[] }; faders: { dcas: { id: string }[] }[] };
    const cases: [number, number, boolean][] = [[0.5, 128, true], [0.4, 102, false], [0, 0, false]];
    for (const [dca, byte, isFunction] of cases) {
      const rg = await rig(false);
      await rg.run("grandmaster.set", { level: 0.5 });
      await rg.run("group.put", { group: { id: "g", name: "G", members: { fixtures: [], looks: [], groups: [] }, master: { level: dca, mute: false }, presets: { included: [], excluded: [] } } });
      await rg.run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 128, max: 255 }, dca: "g" } });
      expect(rg.out()[0], `dca ${dca}`).to.equal(byte);
      const why = (await rg.run("dmx.explain", { universe: 1, channel: 1 })) as Why;
      expect(why.undosed === true, `dca ${dca}`).to.equal(isFunction);
      expect(why.faders[0]!.dcas.map((d) => d.id), `dca ${dca}`).to.deep.equal(["g"]);
    }
    // DCA at 0 and a raw level look: the byte is 0, and the DCA of the fader is what says so
    const { run, out, look } = await rig(false);
    await run("group.put", { group: { id: "g", name: "G", members: { fixtures: [], looks: [], groups: [] }, master: { level: 0, mute: false }, presets: { included: [], excluded: [] } } });
    await run("fader.put", { fader: { id: "fn", name: "Fn", channels: [{ fixture: "f", offset: 0 }], level: 1, range: { min: 128, max: 255 }, dca: "g" } });
    await run("look.put", { look: look("lvl", [[100]]) });
    await run("look.go", { id: "lvl" });
    expect(out()[0]).to.equal(0);
    const e = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why;
    expect(e.undosed).to.equal(undefined);
    expect(e.faderDcas!.dcas.map((d) => d.id)).to.deep.equal(["g"]);
  });

  it("explains the write the render keeps when a look has two targets on a capped channel", async () => {
    const { run, out, look } = await rig(false);
    await run("look.put", { look: look("dup", [[100, 200]], [0]) });
    await run("look.go", { id: "dup" });
    expect(out()[0]).to.equal(200);
    type Why = { undosed?: true; intensity?: { dosesRaw?: true } };
    const why = (await run("dmx.explain", { universe: 1, channel: 1 })) as Why;
    expect(why.undosed).to.equal(true);
    expect(why.intensity).to.not.have.property("dosesRaw");
  });
});
