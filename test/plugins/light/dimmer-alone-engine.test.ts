import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";

/**
 * A dimmer look staying dark without a colour (look.dimmerAlone « dark », docs/specs/engine-effects-timing.md, « Looks
 * partiels »), on the real engine, with and without fadeable tracks (Dimmer ticked): its level never overshoots in a
 * colour fade, never flashes at a colour look's launch, and the same rule says what colours a fixture on both paths.
 * Fixtures: gobo-spot (lamp with a colour wheel) at 1, bar4 (Dimmer, Strobe, Program, four RGB heads) at 100, wash-zones
 * (Dimmer, Strobe, three RGBW zones, an RGB halo as accent head) at 200.
 */
const SPOT_DIM = 7;
const BAR = 99;
const WASH = 199;
const HALO_RED = WASH + 14;

function setup(tracks: boolean, fade: string[] = ["Dimmer"]) {
  const dir = mkdtempSync(join(tmpdir(), "light-dimmer-alone-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  for (const f of ["gobo-spot.qxf", "bar4.qxf", "wash-zones.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(defs, f));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  const ov = tracks ? { overrides: { tracks: { enabled: true, fade } } } : {};
  venue.fixtures.put({ id: "spot", name: "spot", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 1, ...ov });
  venue.fixtures.put({ id: "bar", name: "bar", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: BAR + 1, ...ov });
  venue.fixtures.put({ id: "wash", name: "wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: WASH + 1, ...ov });
  const canvas = (id: string, targets: { fixture: string; head: number }[]) => venue.canvases.put({ id, name: id, topology: "line", cells: 1, render: [{ from: 0, to: 0, targets }] });
  canvas("spot", [{ fixture: "spot", head: -1 }]);
  canvas("bar", [{ fixture: "bar", head: -1 }]);
  canvas("halo", [{ fixture: "wash", head: 3 }]);
  let now = 0;
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: now / 500 }) }, () => now);
  const colour = (id: string, canvasId: string, color: string, timing: { entryFade?: number; exitFade?: number } = {}) =>
    show.looks.put({ id, name: id, canvas: canvasId, technique: { kind: "plat", color }, timing });
  const raw = (id: string, writes: [string, number, number][], dark = true) =>
    show.looks.put({ id, name: id, canvas: "spot", technique: { kind: "aucune" }, ...(dark ? { dimmerAlone: "dark" as const } : {}), channels: { targets: writes.map(([fixture, offset]) => ({ fixture, offset })), steps: [writes.map(([, , v]) => v)] } });
  const dmx = () => {
    const buffers = [new Uint8Array(512)];
    show.render(buffers);
    return buffers[0]!;
  };
  /** One byte every 100 ms over `ms`, the current frame first. */
  const path = (ms: number, read: (b: Uint8Array) => number) => {
    const out = [read(dmx())];
    for (let t = 0; t < ms; t += 100) {
      now += 100;
      out.push(read(dmx()));
    }
    return out;
  };
  return { show, colour, raw, dmx, path };
}

for (const tracks of [false, true]) {
  describe(`dimmer look staying dark without a colour (tracks ${tracks})`, () => {
    it("rises with a colour look fading in and falls with it fading out, monotone, never above its level", () => {
      const { show, colour, raw, path } = setup(tracks);
      const V = 25;
      colour("red", "spot", "#ff0000", { entryFade: 2, exitFade: 2 });
      raw("dark", [["spot", SPOT_DIM, V]]);
      show.go("dark");
      show.go("red");
      const up = path(2500, (b) => b[SPOT_DIM]!);
      show.stop("red");
      const down = path(2500, (b) => b[SPOT_DIM]!);
      expect(Math.max(...up, ...down), `${up.join(" ")} | ${down.join(" ")}`).to.be.at.most(V);
      for (let k = 1; k < up.length; k++) expect(up[k]!, `up ${up.join(" ")}`).to.be.at.least(up[k - 1]!);
      for (let k = 1; k < down.length; k++) expect(down[k]!, `down ${down.join(" ")}`).to.be.at.most(down[k - 1]!);
      expect([up[0], up.at(-1), down.at(-1)]).to.deep.equal([0, V, 0]);
    });

    it("never flashes at a colour look's launch on an RGB head (the dark look also writes a machine channel)", () => {
      const { show, colour, raw, dmx, path } = setup(tracks);
      colour("red", "bar", "#ff0000", { entryFade: 2 });
      raw("dark", [["bar", 0, 153], ["bar", 2, 40]]);
      show.go("dark");
      show.go("red");
      const light = (b: Uint8Array) => Math.round((b[BAR]! * b[BAR + 3]!) / 255); // dimmer × red of the first head
      const first = dmx();
      expect(light(first), `dimmer ${first[BAR]} red ${first[BAR + 3]}`).to.be.at.most(5);
      // the colour look is there at weight 0: the dark look's write stays, dosed to 0 (not dropped back to the rest at full)
      expect(first[BAR]).to.equal(0);
      const rise = path(2500, light);
      for (let k = 1; k < rise.length; k++) expect(Math.abs(rise[k]! - rise[k - 1]!), rise.join(" ")).to.be.at.most(40);
      expect(dmx()[BAR]).to.equal(153);
    });

    it("keeps its level through a crossfade between two colour looks (the colour's weights add up)", () => {
      const { show, colour, raw, path } = setup(tracks);
      colour("red", "spot", "#ff0000", { entryFade: 2, exitFade: 2 });
      colour("blue", "spot", "#0000ff", { entryFade: 2, exitFade: 2 });
      show.groups.put({ id: "x", name: "X", exclusive: true, members: { looks: ["red", "blue"] } });
      raw("dark", [["spot", SPOT_DIM, 153]]);
      show.go("red");
      path(2500, () => 0); // red at full
      show.go("dark");
      show.go("blue");
      const levels = path(2500, (b) => b[SPOT_DIM]!);
      expect(new Set(levels), levels.join(" ")).to.deep.equal(new Set([153]));
    });

    it("is lit by a raw colour above 0 only", () => {
      const { show, raw, dmx } = setup(tracks);
      raw("dark", [["bar", 0, 153]]);
      raw("zero", [["bar", 3, 0]], false);
      raw("redraw", [["bar", 3, 200]], false);
      show.go("dark");
      show.go("zero");
      expect(dmx()[BAR]).to.not.equal(153);
      show.go("redraw");
      expect(dmx()[BAR]).to.equal(153);
    });

    it("dmx.explain marks the dark look whose dimmer is held back, and no longer once a colour look plays", () => {
      const { show, colour, raw } = setup(tracks);
      colour("red", "spot", "#ff0000");
      raw("dark", [["spot", SPOT_DIM, 153]]);
      raw("white", [["spot", SPOT_DIM, 100]], false);
      show.go("dark");
      show.go("white");
      const looks = () => show.explainChannel(1, SPOT_DIM + 1).rawLooks.map((l) => [l.id, l.heldDark ?? false]);
      expect(looks()).to.deep.equal([["dark", true], ["white", false]]);
      show.go("red");
      expect(looks()).to.deep.equal([["dark", false], ["white", false]]);
    });

    it("applies fixture by fixture: a colour it writes on another fixture leaves the lyre's dimmer held back", () => {
      const { show, raw, dmx } = setup(tracks);
      raw("mixed", [["spot", SPOT_DIM, 153], ["bar", 3, 200]]);
      show.go("mixed");
      const b = dmx();
      expect(b[SPOT_DIM]).to.equal(0); // the lyre gets no colour: dark
      expect(b[BAR + 3]).to.equal(200); // the bar's red is written
    });

    it("is not lit by a halo alone: an accent head gives the fixture no colour", () => {
      const { show, colour, raw, dmx } = setup(tracks);
      colour("halo", "halo", "#ff0000");
      raw("dark", [["wash", 0, 153]]);
      show.go("dark");
      show.go("halo");
      const b = dmx();
      expect(b[HALO_RED]).to.be.above(0); // the halo plays
      expect(b[WASH]).to.not.equal(153);
    });
  });
}

describe("dimmer look staying dark without a colour, on an unticked dimmer (tracks, nothing ticked)", () => {
  it("is never above its level at a colour look's launch, then rises with it, monotone, to its level", () => {
    const { show, colour, raw, path } = setup(true, []);
    const V = 25;
    colour("red", "spot", "#ff0000", { entryFade: 2 });
    raw("dark", [["spot", SPOT_DIM, V]]);
    show.go("dark");
    show.go("red");
    const up = path(2500, (b) => b[SPOT_DIM]!);
    expect(up[0], up.join(" ")).to.be.at.most(V);
    for (let k = 1; k < up.length; k++) expect(up[k]!, up.join(" ")).to.be.within(up[k - 1]!, V);
    expect(up.at(-1)).to.equal(V);
  });
});
