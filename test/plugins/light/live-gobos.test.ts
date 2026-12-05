import { expect } from "chai";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { managedGoboReference } from "../../../src/plugins/light/venue/gobo-reference.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import { PatchedFixtureSchema } from "../../../src/plugins/light/venue/venue.js";

const star = { id: "a".repeat(64), format: "svg" } as const;
const dots = { id: "b".repeat(64), format: "png" } as const;
const a = managedGoboReference(star);
const b = managedGoboReference(dots);
const pi = `<?light-gobo-image ref="${b}"?>`;
const channels = ["Colour", "Flash", "Wheel fine", "Wheel A", "Wheel B", "Generic", "Dimmer"];
const mode = (name: string, names: string[]) => `<Mode Name="${name}">${names.map((ch, i) => `<Channel Number="${i}">${ch}</Channel>`).join("")}</Mode>`;
const definition = `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>Wheel spot</Model>
  <Channel Name="Colour"><Group>Colour</Group><Capability Min="0" Max="255" Preset="ColorMacro" Res1="#ff0000">Red${pi}</Capability></Channel>
  <Channel Name="Flash"><Group>Shutter</Group><Capability Min="0" Max="255" Preset="StrobeFrequency" Res1="1">Flash${pi}</Capability></Channel>
  <Channel Name="Wheel fine"><Group Byte="1">Gobo</Group><Capability Min="0" Max="255" Preset="GoboMacro" Res1="${b}">Stars</Capability></Channel>
  <Channel Name="Wheel A"><Group>Gobo</Group>
    <Capability Min="0" Max="8" Preset="NoFunction" Res1="${b}">Open</Capability>
    <Capability Min="8" Max="32" Preset="GoboMacro" Res1="${a}">Star</Capability>
    <Capability Min="34" Max="35" Preset="GenericPicture" Res="vendor/dots.png" Res1="${a}">Circles</Capability>
    <Capability Min="36" Max="37" Preset="StrobeFrequency" Res1="2">Flash${pi}</Capability>
    <Capability Min="38" Max="39" Preset="ColorMacro" Res1="#00ff00">Green${pi}</Capability>
    <Capability Min="40" Max="41" Preset="GenericPicture" Res1="vendor/stars.png">Star${pi}</Capability>
    <Capability Min="42" Max="42" Preset="GoboMacro" Res1="${b}">No gobo</Capability>
    <Capability Min="43" Max="43" Preset="RotationCW">Gobo rotation${pi}</Capability>
  </Channel>
  <Channel Name="Wheel B"><Group>Gobo</Group>
    <Capability Min="0" Max="0" Res1="${b}">Dots</Capability>
    <Capability Min="255" Max="255" Preset="GoboShakeMacro" Res1="${b}">Shake</Capability>
  </Channel>
  <Channel Name="Generic"><Group>Effect</Group><Capability Min="0" Max="255" Preset="GenericPicture" Res1="${b}">Pattern</Capability></Channel>
  <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
  ${mode("Full", channels)}${mode("Reverse", ["Wheel B", "Wheel A"])}${mode("No wheel", ["Generic", "Colour"])}
</FixtureDefinition>`;

describe("live gobo projection", () => {
  let root: string;
  let plugin: LightPlugin;
  const patch = PatchedFixtureSchema.parse({ id: "spot", name: "Spot", manufacturer: "Test", model: "Wheel spot", mode: "Full", universe: 2, address: 7, position: { x: 0, y: 2, z: 5 }, orientation: { pitch: -90 } });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "light-live-gobo-"));
    mkdirSync(join(root, "fixtures"));
    writeFileSync(join(root, "fixtures", "wheel.qxf"), definition);
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null });
    plugin.venue.fixtures.put(patch);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("marks an illustrated beam only when its endpoint is a real floor intersection", () => {
    const bytes = new Uint8Array(512);
    const beam = () => plugin.venue.beams([bytes, bytes]).spot!;
    expect(beam()).to.include({ goboOnFloor: true });
    plugin.venue.fixtures.put({ ...patch, orientation: { yaw: 0, pitch: 0 } });
    expect(beam().gobo).to.deep.equal(dots);
    expect(beam()).not.to.have.property("goboOnFloor");
    plugin.venue.fixtures.put(patch);
    bytes[patch.address - 1 + 4] = 1;
    expect(beam()).not.to.have.property("goboOnFloor");
  });

  it("encodes changes of illustrated wheel slot from the output frame alongside its colour", () => {
    const buffers = [new Uint8Array(512).fill(255), new Uint8Array(512)];
    const base = patch.address - 1;
    const bytes = buffers[1]!;
    const topic = plugin.liveTopics().preview!;
    const preview = () => topic.encode!({ buffers }, {});
    bytes[base + 3] = 9;
    bytes[base + 4] = 255;
    bytes[base + 6] = 255;
    expect(preview()).to.have.nested.property("beams.spot.gobo").deep.equal(star);
    bytes[base + 3] = 32;
    expect(preview()).to.equal(null); // same active range
    bytes[base + 3] = 33;
    expect(preview()).to.have.nested.property("beams.spot.gobo").deep.equal(dots);
    bytes[base + 4] = 1;
    const plain = preview();
    expect(plain).to.have.nested.property("beams.spot.to");
    expect(plain).not.to.have.nested.property("beams.spot.gobo");
    expect(plain).to.have.nested.property("fixtures.spot");
    expect(bytes.slice(base + 3, base + 5)).to.deep.equal(new Uint8Array([33, 1]));
  });

  it("honours native and app-only artwork, neutral ranges, exact byte bounds and the active function's overlap rule", () => {
    const bytes = new Uint8Array(512);
    const base = patch.address - 1;
    const beam = (first: number, second: number) => {
      bytes[base + 3] = first;
      bytes[base + 4] = second;
      return plugin.venue.beams([new Uint8Array(512), bytes]).spot!;
    };
    for (const v of [0, 7, 33, 34, 35, 36, 37, 38, 39, 42, 43, 255]) expect(beam(v, 1), String(v)).not.to.have.property("gobo");
    // Open 0-8 and Star 8-32 share 8: the range that starts highest names it, as the active function does
    expect(beam(8, 1).gobo).to.deep.equal(star);
    expect(beam(0, 0).gobo).to.deep.equal(dots);
    expect(beam(40, 1).gobo).to.deep.equal(dots);
    expect(beam(32, 255).gobo).to.deep.equal(star);
    expect(plugin.venue.beams([bytes])).to.deep.equal({});
    expect(plugin.venue.beams([bytes, bytes.subarray(0, base + 3)]).spot).not.to.have.property("gobo");
    plugin.venue.absent = new Set(["spot"]);
    expect(beam(9, 1)).to.equal(undefined);
  });

  it("lets a second wheel through an open position or wheel control and keeps illustrated moving patterns", () => {
    const skipped = [
      "Open / hole", "gobo 0 (open)", "empty position", "Clear", "Open / White", "Open Shake",
      "No rotation", "Gobo wheel rotation from slow to fast", "CW rotation slow to fast",
      "CCW rotation fast to slow", "Reverse rotation from slow to fast", "Wheel rotation forwards", "Backwards rotation",
    ];
    const kept = ["Rotating star", "Star rotation", "Stars shake", "Gobo 4 shake from slow to fast", "Black hole"];
    const slots = [...skipped, ...kept].map((name, i) => {
      const preset = /\bshake\b/i.test(name) ? ' Preset="GoboShakeMacro"' : "";
      return `<Capability Min="${i}" Max="${i}"${preset} Res1="${a}">${name}</Capability>`;
    });
    const xml = definition.replace(/(<Channel Name="Wheel A"><Group>Gobo<\/Group>)[^]*?<\/Channel>/, `$1${slots.join("")}</Channel>`);
    writeFileSync(join(root, "fixtures", "wheel.qxf"), xml);
    plugin.venue.refreshDefinitions(true);
    const bytes = new Uint8Array(512); // second wheel selects Dots at 0
    for (const [i, label] of [...skipped, ...kept].entries()) {
      bytes[patch.address - 1 + 3] = i;
      expect(plugin.venue.beams([bytes, bytes]).spot!.gobo, label).to.deep.equal(i < skipped.length ? dots : star);
    }
  });

  it("gives a byte to a nested neutral range and to the first of equal bounds, as the active function does", () => {
    const ranges = [
      `<Capability Min="0" Max="99" Preset="GoboMacro" Res1="${a}">Star</Capability>`,
      `<Capability Min="100" Max="255" Preset="GoboMacro" Res1="${a}">Star shake</Capability>`,
      `<Capability Min="110" Max="120">Open</Capability>`, // nested and neutral: no gobo there
      `<Capability Min="200" Max="210" Preset="GoboMacro" Res1="${a}">Star again</Capability>`,
      `<Capability Min="200" Max="210" Preset="GoboMacro" Res1="${b}">Dots</Capability>`, // the same bounds: the first declared names it
    ];
    const xml = definition.replace(/(<Channel Name="Wheel A"><Group>Gobo<\/Group>)[^]*?<\/Channel>/, `$1${ranges.join("")}</Channel>`);
    writeFileSync(join(root, "fixtures", "wheel.qxf"), xml);
    plugin.venue.refreshDefinitions(true);
    const bytes = new Uint8Array(512);
    bytes[patch.address - 1 + 4] = 1; // the second wheel shows nothing
    const gobo = (value: number) => {
      bytes[patch.address - 1 + 3] = value;
      return plugin.venue.beams([bytes, bytes]).spot!.gobo;
    };
    expect(gobo(109)).to.deep.equal(star);
    for (const value of [110, 115, 120]) expect(gobo(value), String(value)).to.equal(undefined);
    expect(gobo(121)).to.deep.equal(star);
    for (const value of [200, 210]) expect(gobo(value), String(value)).to.deep.equal(star);
  });

  it("uses an explicit channel preset before the group, the name, or an illustrated range", () => {
    const bytes = new Uint8Array(512);
    bytes[patch.address - 1 + 3] = 9; // both wheels select a shape
    const presets = ["GoboIndex", "GoboIndexFine", "GoboWheelFine", "ColorWheel", "ShutterStrobeSlowFast", "GoboWheel", "Custom"];
    for (const preset of presets) {
      const group = preset === "GoboWheel" ? "<Group>Colour</Group>" : ""; // a conflicting group cannot turn it into a colour channel
      const xml = definition.replace('<Channel Name="Wheel A"><Group>Gobo</Group>', `<Channel Name="Wheel A" Preset="${preset}">${group}`).replaceAll("Wheel A", "Gobo selection");
      writeFileSync(join(root, "fixtures", "wheel.qxf"), xml);
      plugin.venue.refreshDefinitions(true);
      const expected = preset === "GoboWheel" || preset === "Custom" ? star : dots;
      expect(plugin.venue.beams([bytes, bytes]).spot!.gobo, preset).to.deep.equal(expected);
    }
  });

  it("follows the aliased mode, then the newly loaded definition, with the first active DMX offset winning", () => {
    const from = { manufacturer: "Test", model: "Alias" };
    const to = { manufacturer: patch.manufacturer, model: patch.model };
    const alias = { id: modelKey(from.manufacturer, from.model), from, to, modes: { Original: "Reverse" } };
    plugin.venue.aliases.put(alias);
    plugin.venue.fixtures.put({ ...patch, ...from, mode: "Original" });
    const bytes = new Uint8Array(512);
    bytes.set([255, 9], patch.address - 1);
    const beam = () => plugin.venue.beams([new Uint8Array(0), bytes]).spot!;
    expect(beam().gobo).to.deep.equal(dots);
    bytes[patch.address - 1] = 1;
    expect(beam().gobo).to.deep.equal(star);
    writeFileSync(join(root, "fixtures", "wheel.qxf"), definition.replaceAll(a, b));
    plugin.venue.refreshDefinitions(true);
    expect(beam().gobo).to.deep.equal(dots);
    plugin.venue.aliases.put({ ...alias, modes: { Original: "No wheel" } });
    expect(beam()).not.to.have.property("gobo");
  });
});
