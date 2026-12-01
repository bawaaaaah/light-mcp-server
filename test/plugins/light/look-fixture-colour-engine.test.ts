import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { LookSchema, type Look } from "../../../src/plugins/light/show/model.js";

/**
 * A look's colour choice per fixture (look.fixtureColour, docs/specs/engine-effects-timing.md, « Couleur par appareil »),
 * on the real engine, with and without fadeable tracks: « off » blacks a fixture out whatever the look paints (a lamp with
 * a colour wheel by its dimmer at 0, the wheel left where it is; an RGB bar by its colours at 0), « others » leaves its
 * colour to a look playing beside it, and a look without the field plays as before.
 * Fixtures: gobo-spot (lamp with a colour wheel) at 1, bar4 (Dimmer, Strobe, Program, four RGB heads) at 100.
 */
const SPOT_WHEEL = 4;
const SPOT_GOBO = 5;
const SPOT_DIM = 7;
const BAR = 99;
const BAR_COLOURS = Array.from({ length: 12 }, (_, k) => BAR + 3 + k);

function setup(tracks: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "light-fixture-colour-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  for (const f of ["gobo-spot.qxf", "bar4.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(defs, f));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  const ov = tracks ? { overrides: { tracks: { enabled: true, fade: ["Dimmer", "R1", "G1", "B1"] } } } : {};
  venue.fixtures.put({ id: "spot", name: "spot", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 1, ...ov });
  venue.fixtures.put({ id: "bar", name: "bar", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: BAR + 1, ...ov });
  venue.canvases.put({ id: "both", name: "both", topology: "line", cells: 2, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }, { from: 1, to: 1, targets: [{ fixture: "bar", head: -1 }] }] });
  let now = 0;
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: now / 500 }) }, () => now);
  const colour = (id: string, color: string, extra: Partial<Look> = {}) => show.looks.put({ id, name: id, canvas: "both", technique: { kind: "plat", color }, ...extra });
  const dmx = () => {
    const buffers = [new Uint8Array(512)];
    show.render(buffers);
    now += 40;
    return buffers[0]!;
  };
  const barColours = (b: Uint8Array) => BAR_COLOURS.map((i) => b[i]!);
  return { show, venue, colour, dmx, barColours };
}

for (const tracks of [false, true]) {
  describe(`look colour per fixture (tracks ${tracks})`, () => {
    it("« off » on a lamp with a colour wheel puts its dimmer at 0 and leaves its wheel where it is", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000");
      colour("blue", "#0000ff", { fixtureColour: { spot: "off" } });
      show.go("red");
      const before = dmx();
      expect([before[SPOT_DIM], before[SPOT_WHEEL]]).to.deep.equal([255, 24]); // lit, on the red slot
      show.go("blue"); // the last launched: it says the lyre is off
      const after = dmx();
      expect(after[SPOT_DIM], "dimmer").to.equal(0);
      expect(after[SPOT_WHEEL], "the wheel stays on its slot").to.equal(24);
      expect(after[BAR + 5], "the look still colours the bar").to.equal(255);
    });

    it("« off » on an RGB bar sends black on every colour, even with the look painting it", () => {
      const { show, venue, colour, dmx, barColours } = setup(tracks);
      colour("green", "#00ff00");
      colour("white", "#ffffff", { fixtureColour: { bar: "off" } });
      show.go("green");
      show.go("white");
      const b = dmx();
      expect(barColours(b)).to.deep.equal(Array(12).fill(0));
      expect(venue.displayColors([b]).bar).to.deep.equal(["#000000", "#000000", "#000000", "#000000"]);
      expect(b[SPOT_DIM], "the look still lights the lyre").to.equal(255);
    });

    it("« others » leaves the fixture to a look playing beside it", () => {
      const { show, colour, dmx, barColours } = setup(tracks);
      colour("red", "#ff0000");
      colour("green", "#00ff00", { fixtureColour: { bar: "others" } });
      show.go("red");
      show.go("green"); // the last launched, but it leaves the bar
      expect(barColours(dmx())).to.deep.equal([255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0]);
      show.stop("red");
      expect(barColours(dmx()), "alone, the bar is touched by no look").to.deep.equal(Array(12).fill(0));
    });

    it("a look without the choice stays as it was: stored without the field, its last launched colour covers", () => {
      const { show, colour, dmx, barColours } = setup(tracks);
      const old = { id: "green", name: "green", canvas: "both", technique: { kind: "plat", color: "#00ff00" } };
      expect(LookSchema.parse(old)).to.not.have.property("fixtureColour");
      colour("red", "#ff0000");
      show.looks.put(LookSchema.parse(old));
      expect(show.looks.get("green")).to.not.have.property("fixtureColour");
      show.go("red");
      show.go("green");
      const b = dmx();
      expect(barColours(b)).to.deep.equal([0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0]);
      expect([b[SPOT_DIM], b[SPOT_WHEEL]]).to.deep.equal([255, 40]);
    });

    it("« off » drops the look's raw dimmer on the fixture but keeps its gobo; « others » drops its raw colours only", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("red", "#ff0000", {
        fixtureColour: { spot: "off", bar: "others" },
        channels: { targets: [{ fixture: "spot", offset: SPOT_DIM }, { fixture: "spot", offset: SPOT_GOBO }, { fixture: "bar", offset: 0 }, { fixture: "bar", offset: 3 }], steps: [[200, 20, 120, 255]] },
      });
      show.go("red");
      const b = dmx();
      expect(b[SPOT_DIM], "the raw dimmer of a fixture turned off").to.equal(0);
      expect(b[SPOT_GOBO], "a machine channel stays").to.equal(20);
      expect(b[BAR + 3], "a raw colour on a fixture left to the others").to.equal(0);
      expect(b[BAR], "its raw dimmer stays").to.equal(120);
    });

    it("dmx.explain counts the look turning the bar off among those painting it (its cell untouched by the steps), without the raw colour it drops", () => {
      const { show, colour, dmx } = setup(tracks);
      colour("blue", "#0000ff", { technique: { kind: "pas", steps: [["#0000ff", ""]] }, fixtureColour: { bar: "off" }, channels: { targets: [{ fixture: "bar", offset: 3 }], steps: [[200]] } });
      colour("rawred", "#ffffff", { technique: { kind: "aucune" }, channels: { targets: [{ fixture: "bar", offset: 3 }], steps: [[90]] } });
      show.go("blue");
      show.go("rawred");
      dmx();
      const explained = show.explainChannel(1, BAR + 4); // the first head's red
      expect((explained.paintingLooks ?? []).map((l) => l.id)).to.deep.equal(["blue"]);
      expect(explained.rawLooks.map((l) => l.id)).to.deep.equal(["rawred"]);
    });
  });
}

/** wash-zones (Dimmer, Strobe, three RGBW zones, an RGB halo as accent head) at 200, on a canvas of one cell per zone. */
function zones(tracks: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "light-fixture-colour-zones-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  copyFileSync(new URL("../../fixtures/wash-zones.qxf", import.meta.url), join(defs, "wash-zones.qxf"));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "wash", name: "wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 200, ...(tracks ? { overrides: { tracks: { enabled: true, fade: ["Dimmer"] } } } : {}) });
  venue.canvases.put({ id: "zones", name: "zones", topology: "line", cells: 3, render: [0, 1, 2].map((head) => ({ from: head, to: head, targets: [{ fixture: "wash", head }] })) });
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: 0 }) }, () => 0);
  const colour = (id: string, color: string, extra: Partial<Look> = {}) => show.looks.put({ id, name: id, canvas: "zones", technique: { kind: "plat", color }, ...extra });
  /** The zones' RGBW then the halo's RGB. */
  const colours = () => {
    const buffers = [new Uint8Array(512)];
    show.render(buffers);
    return Array.from(buffers[0]!.slice(199 + 2, 199 + 17));
  };
  return { show, colour, colours };
}

for (const tracks of [false, true]) {
  describe(`look colour per fixture on a fixture with several cells and a halo (tracks ${tracks})`, () => {
    const RED = [255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0];
    it("« off » blacks out every zone and the halo, whichever cell paints them", () => {
      const { show, colour, colours } = zones(tracks);
      colour("red", "#ff0000");
      colour("white", "#ffffff", { fixtureColour: { wash: "off" } });
      show.go("red");
      expect(colours()).to.deep.equal(RED);
      show.go("white");
      expect(colours()).to.deep.equal(Array(15).fill(0));
    });

    it("« others » touches none of its zones nor its halo", () => {
      const { show, colour, colours } = zones(tracks);
      colour("red", "#ff0000");
      colour("green", "#00ff00", { fixtureColour: { wash: "others" } });
      show.go("red");
      show.go("green");
      expect(colours()).to.deep.equal(RED);
    });
  });
}

describe("look colour per fixture under « highest »", () => {
  it("« off » darkens nothing another look lights (black never darkens there)", () => {
    const { show, colour, dmx, barColours } = setup(false);
    show.saveSettings({ looksMerge: "highest" });
    colour("red", "#ff0000");
    colour("dark", "#0000ff", { fixtureColour: { bar: "off" } });
    show.go("red");
    show.go("dark");
    expect(barColours(dmx())).to.deep.equal([255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0]);
  });
});
