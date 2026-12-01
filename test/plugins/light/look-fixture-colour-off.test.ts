import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import type { Look } from "../../../src/plugins/light/show/model.js";

/**
 * « Éteint » (look.fixtureColour « off », docs/specs/engine-effects-timing.md, « Couleur par appareil ») on the real
 * engine, with and without fadeable tracks: every dimmer at 0 besides the black colours, as a value of the look under the
 * usual merge; a shutter closed on a lamp without a dimmer; its black no colour for a dimmer look staying dark; and how
 * it composes with fades, « highest », a halo that does not follow, a group's exclusion and auto white.
 * Synthetic fixtures: gobo-spot (lamp, colour wheel, dimmer) at 1, bar4 (Dimmer, Strobe, four RGB heads) at 100,
 * wash-zones (three RGBW zones, an RGB halo) at 200, and two written here: a lamp with a wheel and a shutter but no
 * dimmer (its closed value named « Blackout ») at 300, a wheel with an RGB ring and a dimmer at 320, a lamp whose shutter
 * names no closed value at 360; capped-red (red cut into a strobe above 127) at 340.
 */
const SPOT_WHEEL = 4;
const SPOT_DIM = 7;
const BAR = 99;
const BAR_COLOURS = Array.from({ length: 12 }, (_, k) => BAR + 3 + k);
const WASH = 199;
const SHUTTER_LAMP = 299;
const RING = 319;
const CAPPED = 339;
const OPEN_LAMP = 359;
const SHUTTER_PAR = 379;

const def = (model: string, channels: string, mode: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE FixtureDefinition>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Creator><Name>Q Light Controller Plus</Name><Version>4.13.0</Version><Author>light-mcp-server tests</Author></Creator>
 <Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Moving Head</Type>
${channels}
 <Mode Name="Standard">${mode}</Mode>
</FixtureDefinition>`;
const WHEEL = `<Channel Name="Color Wheel"><Group Byte="0">Colour</Group>
  <Capability Min="0" Max="15" Preset="ColorMacro" Res1="#ffffff">White</Capability>
  <Capability Min="16" Max="31" Preset="ColorMacro" Res1="#ff0000">Red</Capability>
  <Capability Min="32" Max="47" Preset="ColorMacro" Res1="#0000ff">Blue</Capability></Channel>`;
const SHUTTER_LAMP_QXF = def("Shutter Lamp", `${WHEEL}
 <Channel Name="Shutter"><Group Byte="0">Shutter</Group>
  <Capability Min="0" Max="7" Preset="ShutterOpen">Open</Capability>
  <Capability Min="8" Max="15">Blackout</Capability>
  <Capability Min="16" Max="255" Preset="StrobeSlowToFast">Strobe</Capability></Channel>`, `<Channel Number="0">Color Wheel</Channel><Channel Number="1">Shutter</Channel>`);
const OPEN_LAMP_QXF = def("Open Lamp", `${WHEEL}
 <Channel Name="Shutter"><Group Byte="0">Shutter</Group><Capability Min="0" Max="9" Preset="StrobeSlowToFast">Strobe</Capability><Capability Min="10" Max="255" Preset="ShutterOpen">Open</Capability></Channel>`, `<Channel Number="0">Color Wheel</Channel><Channel Number="1">Shutter</Channel>`);
const RING_QXF = def("Ring Wheel", ` <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
${WHEEL}
 <Channel Name="Red" Preset="IntensityRed"/><Channel Name="Green" Preset="IntensityGreen"/><Channel Name="Blue" Preset="IntensityBlue"/>
 <Channel Name="Shutter"><Group Byte="0">Shutter</Group><Capability Min="0" Max="7" Preset="ShutterOpen">Open</Capability><Capability Min="8" Max="15" Preset="ShutterClose">Closed</Capability><Capability Min="16" Max="255" Preset="StrobeSlowToFast">Strobe</Capability></Channel>`,
`<Channel Number="0">Dimmer</Channel><Channel Number="1">Color Wheel</Channel><Channel Number="2">Red</Channel><Channel Number="3">Green</Channel><Channel Number="4">Blue</Channel><Channel Number="5">Shutter</Channel>`);
const SHUTTER_PAR_QXF = def("Shutter Par", ` <Channel Name="Red" Preset="IntensityRed"/><Channel Name="Green" Preset="IntensityGreen"/><Channel Name="Blue" Preset="IntensityBlue"/>
 <Channel Name="Shutter"><Group Byte="0">Shutter</Group><Capability Min="0" Max="7" Preset="ShutterOpen">Open</Capability><Capability Min="8" Max="15" Preset="ShutterClose">Closed</Capability><Capability Min="16" Max="255" Preset="StrobeSlowToFast">Strobe</Capability></Channel>`, `<Channel Number="0">Red</Channel><Channel Number="1">Green</Channel><Channel Number="2">Blue</Channel><Channel Number="3">Shutter</Channel>`);

function setup(tracks: boolean, fade: string[] = ["Dimmer", "R1", "G1", "B1"]) {
  const dir = mkdtempSync(join(tmpdir(), "light-fixture-off-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  for (const f of ["gobo-spot.qxf", "bar4.qxf", "wash-zones.qxf", "capped-red.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(defs, f));
  writeFileSync(join(defs, "shutter-lamp.qxf"), SHUTTER_LAMP_QXF);
  writeFileSync(join(defs, "ring-wheel.qxf"), RING_QXF);
  writeFileSync(join(defs, "open-lamp.qxf"), OPEN_LAMP_QXF);
  writeFileSync(join(defs, "shutter-par.qxf"), SHUTTER_PAR_QXF);
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  const ov = tracks ? { overrides: { tracks: { enabled: true, fade } } } : {};
  const put = (id: string, model: string, mode: string, address: number) => venue.fixtures.put({ id, name: id, manufacturer: "Test", model, mode, universe: 1, address, ...ov });
  put("spot", "Gobo Spot", "Standard", 1);
  put("bar", "Bar 4", "15 Channel", BAR + 1);
  put("wash", "Wash Zones", "18 Channel", WASH + 1);
  put("lamp", "Shutter Lamp", "Standard", SHUTTER_LAMP + 1);
  put("ring", "Ring Wheel", "Standard", RING + 1);
  put("open", "Open Lamp", "Standard", OPEN_LAMP + 1);
  put("par", "Shutter Par", "Standard", SHUTTER_PAR + 1);
  put("capped", "Capped Red", "3 Channel", CAPPED + 1);
  const ids = ["spot", "bar", "wash", "lamp", "ring", "capped", "open", "par"];
  venue.canvases.put({ id: "all", name: "all", topology: "line", cells: ids.length, render: ids.map((fixture, i) => ({ from: i, to: i, targets: [{ fixture, head: -1 }] })) });
  let now = 0;
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: now / 500 }) }, () => now);
  const colour = (id: string, color: string, extra: Partial<Look> = {}) => show.looks.put({ id, name: id, canvas: "all", technique: { kind: "plat", color }, ...extra });
  const dmx = () => {
    const buffers = [new Uint8Array(512)];
    show.render(buffers);
    return buffers[0]!;
  };
  return { show, venue, colour, dmx, tick: (ms: number) => { now += ms; } };
}
const bar = (b: Uint8Array) => BAR_COLOURS.map((i) => b[i]!);
/** What the bar's first head shows: its dimmer × its red, green and blue. */
const barLight = (b: Uint8Array) => [0, 1, 2].map((k) => Math.round((b[BAR]! * b[BAR + 3 + k]!) / 255));

for (const tracks of [false, true]) {
  describe(`« Éteint » on every kind of fixture (tracks ${tracks})`, () => {
    it("puts the dimmer of an RGB bar at 0 besides its black colours, and a look launched after lifts both again", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000");
      colour("off", "#ffffff", { fixtureColour: { bar: "off" } });
      show.go("red");
      show.go("off");
      let b = dmx();
      expect([b[BAR], ...bar(b)]).to.deep.equal(Array(13).fill(0));
      colour("green", "#00ff00");
      show.go("green"); // the last launched colours the bar again
      b = dmx();
      expect([b[BAR], b[BAR + 4]]).to.deep.equal([255, 255]);
    });

    it("puts a wheel with an RGB ring (not a plain lamp) at 0: its dimmer and its ring", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000");
      colour("off", "#ffffff", { fixtureColour: { ring: "off" } });
      show.go("red");
      expect(dmx()[RING], "lit first").to.equal(255);
      show.go("off");
      const b = dmx();
      expect([RING, RING + 2, RING + 3, RING + 4].map((i) => b[i])).to.deep.equal([0, 0, 0, 0]);
    });

    it("closes the shutter of a lamp without a dimmer instead of leaving it open", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000");
      colour("off", "#ffffff", { fixtureColour: { lamp: "off" } });
      show.go("red");
      expect(dmx()[SHUTTER_LAMP + 1], "open while a colour plays").to.equal(0);
      show.go("off");
      expect(dmx()[SHUTTER_LAMP + 1], "closed").to.equal(8);
    });

    for (const order of [["dark", "off"], ["off", "dark"]] as const) {
      it(`gives no colour to a dimmer look staying dark: the lyre stays off (launched ${order.join(" then ")})`, () => {
        const { show, colour, dmx } = setup(tracks);
        colour("off", "#0000ff", { fixtureColour: { spot: "off" } });
        show.looks.put({ id: "dark", name: "dark", canvas: "all", technique: { kind: "aucune" }, dimmerAlone: "dark", channels: { targets: [{ fixture: "spot", offset: SPOT_DIM }], steps: [[150]] } });
        for (const id of order) show.go(id);
        expect(dmx()[SPOT_DIM]).to.equal(0);
        expect(show.explainChannel(1, SPOT_DIM + 1).rawLooks.find((l) => l.id === "dark")?.heldDark, "dmx.explain says it is held back").to.equal(true);
      });
    }

    it("keeps a function written above a capped colour channel's ceiling: a machine write, not a colour", () => {
      const { show, dmx } = setup(tracks);
      const raw = (id: string, value: number) => show.looks.put({ id, name: id, canvas: "all", technique: { kind: "plat", color: "#00ff00" }, fixtureColour: { capped: "others" }, channels: { targets: [{ fixture: "capped", offset: 0 }], steps: [[value]] } });
      raw("strobe", 200);
      show.go("strobe");
      expect(dmx()[CAPPED], "the strobe function stays").to.equal(200);
      show.stop("strobe");
      raw("level", 100);
      show.go("level");
      expect(dmx()[CAPPED], "a red level is dropped").to.equal(0);
    });

    it("loses to a group that excludes the look from the fixture, and blacks out RGBW zones under auto white", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000");
      colour("off", "#ffffff", { autoWhite: true, fixtureColour: { bar: "off", wash: "off" } });
      show.groups.put({ id: "g", name: "g", members: { fixtures: ["bar"], looks: [], groups: [] }, presets: { included: [], excluded: ["off"] } });
      show.go("red");
      show.go("off");
      const b = dmx();
      expect([b[BAR], b[BAR + 3]], "excluded: the bar keeps the red look").to.deep.equal([255, 255]);
      expect(Array.from(b.slice(WASH, WASH + 17)).slice(2), "zones and halo black, white included").to.deep.equal(Array(15).fill(0));
    });
  });
}

for (const tracks of [false, true]) {
  describe(`« Éteint » through a crossfade and an entry fade: as an ordinary black of the look (tracks ${tracks})`, () => {
    const run = (look: Partial<Look>, crossfade: boolean) => {
      const { show, colour, dmx, tick } = setup(tracks);
      colour("red", "#ff0000");
      show.looks.put({ id: "x", name: "x", canvas: "all", technique: { kind: "pas", steps: [["#ffffff", "#000000", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff"]] }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 2, exitFade: 2 }, ...look });
      if (crossfade) show.groups.put({ id: "x-red", name: "x-red", exclusive: true, members: { looks: ["red", "x"], groups: [] } });
      show.go("red");
      dmx();
      show.go("x");
      const seen: number[][] = [];
      for (let t = 0; t <= 2000; t += 250, tick(250)) seen.push(barLight(dmx()));
      return seen;
    };
    for (const crossfade of [true, false]) {
      it(`gives the bar the same light at every step of the ${crossfade ? "crossfade" : "entry fade"} as a black cell`, () => {
        const black = run({}, crossfade);
        const off = run({ fixtureColour: { bar: "off" } }, crossfade);
        expect(off, `${JSON.stringify(off)} vs ${JSON.stringify(black)}`).to.deep.equal(black);
        if (crossfade) expect(black[4]![0]!, "half way, the red is in between").to.be.within(20, 235);
      });
    }
  });
}

describe("« Éteint » under « highest » with tracks", () => {
  it("leaves the lyre lit by a look colouring it (black darkens nothing), its wheel on that colour", () => {
    const { show, colour, dmx } = setup(true);
    show.saveSettings({ looksMerge: "highest" });
    colour("red", "#ff0000");
    colour("off", "#0000ff", { fixtureColour: { spot: "off" } });
    show.go("red");
    show.go("off");
    const b = dmx();
    expect([b[SPOT_DIM], b[SPOT_WHEEL]]).to.deep.equal([255, 24]);
  });
});

for (const tracks of [false, true]) {
  describe(`« Éteint » on a halo that does not follow (tracks ${tracks})`, () => {
    it("blacks out the halo another look painted on its own", () => {
      const { show, venue, dmx } = setup(tracks);
      venue.fixtures.put({ ...venue.fixtures.get("wash")!, overrides: { ...venue.fixtures.get("wash")!.overrides, heads: { follow: false } } });
      venue.canvases.put({ id: "halo", name: "halo", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "wash", head: 3 }] }] });
      show.looks.put({ id: "halo", name: "halo", canvas: "halo", technique: { kind: "plat", color: "#00ff00" } });
      show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "plat", color: "#ffffff" }, fixtureColour: { wash: "off" } });
      show.go("halo");
      expect(dmx()[WASH + 15], "the halo is green").to.equal(255);
      show.go("off");
      expect(Array.from(dmx().slice(WASH + 14, WASH + 17))).to.deep.equal([0, 0, 0]);
    });
  });
}

for (const tracks of [false, true]) {
  describe(`« Éteint » holds the dimmer and the shutter only where its black really wins (tracks ${tracks})`, () => {
    it("opens the shutter of a lamp without a dimmer again under a look launched after it, under « highest », and never claps under a chaser", () => {
      const { show, colour, dmx, tick } = setup(tracks);
      const SHUTTER = SHUTTER_LAMP + 1;
      colour("off", "#ffffff", { fixtureColour: { lamp: "off" } });
      colour("red", "#ff0000");
      show.go("off");
      expect(dmx()[SHUTTER], "closed by « Blackout »").to.equal(8);
      show.go("red");
      expect(dmx()[SHUTTER], "the red look launched after opens it").to.equal(0);
      show.stop("red");
      show.saveSettings({ looksMerge: "highest" });
      show.go("red");
      show.stop("off");
      show.go("off");
      expect(dmx()[SHUTTER], "« highest »: a colour above 0 wins").to.equal(0);
      show.stopAll();
      show.saveSettings({ looksMerge: "last" });
      show.go("off");
      show.looks.put({ id: "chaser", name: "chaser", canvas: "all", technique: { kind: "pas", steps: [Array(8).fill("#ff0000"), Array(8).fill("#000000")] }, timing: { every: { seconds: 0.2 }, attack: 0, order: "loop", entryFade: 0, exitFade: 0 } });
      show.go("chaser");
      const seen = new Set<number>();
      for (let t = 0; t < 1000; t += 50, tick(50)) seen.add(dmx()[SHUTTER]!);
      expect([...seen], "the chaser's black steps never close it").to.deep.equal([0]);
    });

    it("leaves the shutter of a fixture with a dimmer alone, even one naming a closed value, and turns it off by its dimmer", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000");
      colour("off", "#ffffff", { fixtureColour: { ring: "off" } });
      show.go("red");
      show.go("off");
      const b = dmx();
      expect([b[RING], b[RING + 5]], "dimmer 0, shutter open").to.deep.equal([0, 0]);
    });

    for (const order of [["off", "raw"], ["raw", "off"]] as const) {
      it(`opens the shutter of a fixture without a dimmer whose red another look writes raw (launched ${order.join(" then ")})`, () => {
        const { show, dmx } = setup(tracks);
        show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "plat", color: "#ffffff" }, fixtureColour: { par: "off" } });
        show.looks.put({ id: "raw", name: "raw", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "par", offset: 0 }], steps: [[255]] } });
        show.go("off");
        expect(dmx()[SHUTTER_PAR + 3], "alone: closed").to.equal(8);
        if (order[0] === "raw") {
          show.stop("off");
          show.go("raw");
          show.go("off");
        } else show.go("raw");
        const b = dmx();
        if (order[1] === "raw") expect([b[SHUTTER_PAR], b[SHUTTER_PAR + 3]], "the raw red on top: open").to.deep.equal([255, 0]);
        else expect(b[SHUTTER_PAR + 3], tracks ? "under « off » laid on top, the raw red is covered: closed" : "a raw red always wins over painting: open").to.equal(tracks ? 8 : 0);
      });
    }

    it("writes nothing on a shutter that names no closed value", () => {
      const { show, colour, dmx } = setup(tracks);
      const strobe = (out: Uint8Array) => out[BAR + 1]!;
      colour("red", "#ff0000");
      show.go("red");
      const open = [strobe(dmx()), dmx()[OPEN_LAMP + 1]];
      colour("off", "#ffffff", { fixtureColour: { bar: "off", open: "off" } });
      show.go("off");
      const b = dmx();
      expect([strobe(b), b[OPEN_LAMP + 1]]).to.deep.equal(open);
      expect(b[BAR], "the bar goes off by its dimmer").to.equal(0);
    });

    it("closes the shutter of a lamp without a dimmer only once the look turning it off is in at full weight", () => {
      const { show, dmx, tick } = setup(tracks);
      show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "plat", color: "#ffffff" }, fixtureColour: { lamp: "off" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 1, exitFade: 0 } });
      show.go("off");
      tick(500);
      expect(dmx()[SHUTTER_LAMP + 1], "half way in: still open, as under a black cell").to.equal(0);
      tick(600);
      expect(dmx()[SHUTTER_LAMP + 1], "in at full: closed").to.equal(8);
    });

    for (const order of [["off", "raw"], ["raw", "off"]] as const) {
      it(`lights the bar as a black cell would when another look writes its red raw (launched ${order.join(" then ")})`, () => {
        const light = (choice: Partial<Look>) => {
          const { show, dmx } = setup(tracks);
          show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "pas", steps: [["#ffffff", "#000000", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff", "#ffffff"]] }, ...choice });
          show.looks.put({ id: "raw", name: "raw", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "bar", offset: 3 }], steps: [[255]] } });
          for (const id of order) show.go(id);
          return barLight(dmx());
        };
        expect(light({ fixtureColour: { bar: "off" } })).to.deep.equal(light({}));
      });
    }

    for (const order of [["off", "halo"], ["halo", "off"]] as const) {
      it(`keeps the shared dimmer of a wash up when a look colouring its halo wins it (launched ${order.join(" then ")})`, () => {
        const { show, venue, dmx } = setup(tracks);
        venue.canvases.put({ id: "halo", name: "halo", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "wash", head: 3 }] }] });
        show.looks.put({ id: "halo", name: "halo", canvas: "halo", technique: { kind: "plat", color: "#00ff00" } });
        show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "plat", color: "#ffffff" }, fixtureColour: { wash: "off" } });
        for (const id of order) show.go(id);
        const b = dmx();
        if (order[1] === "halo") expect([b[WASH], b[WASH + 15]], "the halo wins: the dimmer stays up, the halo green").to.deep.equal([255, 255]);
        else expect([b[WASH], b[WASH + 15]], "« off » wins every head").to.deep.equal([0, 0]);
      });
    }

    it("dmx.explain does not count a raw colour the look's own choice drops as a colour for a dark dimmer", () => {
      const { show } = setup(tracks);
      show.looks.put({ id: "dark", name: "dark", canvas: "all", technique: { kind: "aucune" }, dimmerAlone: "dark", channels: { targets: [{ fixture: "bar", offset: 0 }], steps: [[150]] } });
      show.looks.put({ id: "leave", name: "leave", canvas: "all", technique: { kind: "plat", color: "#0000ff" }, fixtureColour: { bar: "others" }, channels: { targets: [{ fixture: "bar", offset: 3 }], steps: [[200]] } });
      show.go("dark");
      show.go("leave");
      expect(show.explainChannel(1, BAR + 1).rawLooks.find((l) => l.id === "dark")?.heldDark).to.equal(true);
    });
  });
}

describe("« Éteint » decides on what the composition left", () => {
  it("tracks, RGB bar with a dimmer: a red rising over a full « off » gives half its light half way, never faded twice", () => {
    const { show, colour, dmx, tick } = setup(true);
    colour("off", "#ffffff", { fixtureColour: { bar: "off" } });
    colour("red", "#ff0000", { timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 2, exitFade: 0 } });
    show.go("off");
    dmx();
    show.go("red");
    tick(1000);
    const [light] = barLight(dmx());
    expect(light!, "about 50 %").to.be.within(110, 145);
  });

  it("tracks, RGB par without a dimmer: its shutter stays open while red is still composed in a crossfade to « off »", () => {
    const { show, colour, dmx, tick } = setup(true, ["Red", "Green", "Blue"]); // its colours fade
    colour("red", "#ff0000", { timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0, exitFade: 2 } });
    colour("off", "#ffffff", { fixtureColour: { par: "off" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 1, exitFade: 0 } });
    show.groups.put({ id: "x", name: "x", exclusive: true, members: { looks: ["red", "off"], groups: [] } });
    show.go("red");
    dmx();
    show.go("off");
    tick(1500);
    let b = dmx();
    expect(b[SHUTTER_PAR]!, "red still composed").to.be.greaterThan(0);
    expect(b[SHUTTER_PAR + 3], "open meanwhile").to.equal(0);
    tick(1000);
    b = dmx();
    expect([b[SHUTTER_PAR], b[SHUTTER_PAR + 3]], "red gone: closed").to.deep.equal([0, 8]);
  });

  it("no tracks, wash with a shared dimmer: a crossfade from a halo look to « off » keeps the dimmer up while the halo is lit", () => {
    const { show, venue, dmx, tick } = setup(false);
    venue.canvases.put({ id: "halo", name: "halo", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "wash", head: 3 }] }] });
    show.looks.put({ id: "halo", name: "halo", canvas: "halo", technique: { kind: "plat", color: "#00ff00" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0, exitFade: 2 } });
    show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "plat", color: "#ffffff" }, fixtureColour: { wash: "off" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 1, exitFade: 0 } });
    show.groups.put({ id: "x", name: "x", exclusive: true, members: { looks: ["halo", "off"], groups: [] } });
    show.go("halo");
    dmx();
    show.go("off");
    tick(1500);
    let b = dmx();
    expect(b[WASH + 15]!, "the halo still lit").to.be.greaterThan(0);
    expect(b[WASH], "the dimmer stays up").to.equal(255);
    tick(1000);
    b = dmx();
    expect([b[WASH], b[WASH + 15]], "the halo gone: off").to.deep.equal([0, 0]);
  });

  it("no tracks, lamp with a wheel and a shutter: a raw shutter write of the look turning it off does not reopen it", () => {
    const { show, dmx } = setup(false);
    show.looks.put({ id: "off", name: "off", canvas: "all", technique: { kind: "plat", color: "#ffffff" }, fixtureColour: { lamp: "off" }, channels: { targets: [{ fixture: "lamp", offset: 1 }], steps: [[0]] } });
    show.go("off");
    expect(dmx()[SHUTTER_LAMP + 1]).to.equal(8);
  });

  for (const tracks of [false, true]) {
    it(`lamp with a wheel and no dimmer: a look choosing a red slot by the raw wheel channel reopens its shutter (tracks ${tracks})`, () => {
      const { show, colour, dmx } = setup(tracks);
      colour("off", "#ffffff", { fixtureColour: { lamp: "off" } });
      show.looks.put({ id: "wheel", name: "wheel", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "lamp", offset: 0 }], steps: [[20]] } });
      show.go("off");
      expect(dmx()[SHUTTER_LAMP + 1], "closed").to.equal(8);
      show.go("wheel");
      const b = dmx();
      expect([b[SHUTTER_LAMP], b[SHUTTER_LAMP + 1]], "the red slot, the shutter open").to.deep.equal([20, 0]);
    });
  }
});

describe("« Éteint » on a shutter lamp in a crossfade", () => {
  for (const tracks of [false, true]) {
    it(`keeps its shutter open while the red it leaves is still painted (tracks ${tracks})`, () => {
      const { show, colour, dmx, tick } = setup(tracks);
      colour("red", "#ff0000", { timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0, exitFade: 2 } });
      colour("off", "#ffffff", { fixtureColour: { lamp: "off" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 1, exitFade: 0 } });
      show.groups.put({ id: "x", name: "x", exclusive: true, members: { looks: ["red", "off"], groups: [] } });
      show.go("red");
      dmx();
      show.go("off");
      tick(1500);
      expect(dmx()[SHUTTER_LAMP + 1], "red still painted: open").to.equal(0);
      tick(1000);
      expect(dmx()[SHUTTER_LAMP + 1], "red gone: closed").to.equal(8);
    });
  }
});
