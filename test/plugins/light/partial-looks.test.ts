import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";

/**
 * Partial looks (technique « aucune » plus raw channels): they run beside a colour look and never take its colour
 * (docs/specs/engine-effects-timing.md, « Looks partiels »). Test/fixtures/gobo-spot.qxf, patched at 1: pan 0, pan fine 1,
 * tilt 2, tilt fine 3, colour wheel 4, gobo wheel 5, prism 6, dimmer 7, zoom 8.
 */
const WHEEL = 4;
const GOBO = 5;
const PRISM = 6;
const DIM = 7;

type Timing = { entryFade?: number; exitFade?: number };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "light-partial-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  copyFileSync(new URL("../../fixtures/gobo-spot.qxf", import.meta.url), join(defs, "gobo-spot.qxf"));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "spot", name: "spot", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 1 });
  venue.canvases.put({ id: "all", name: "all", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] });
  let now = 0;
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: now / 500 }) }, () => now);
  const colour = (id: string, color: string, timing: Timing = {}) => show.looks.put({ id, name: id, canvas: "all", technique: { kind: "plat", color }, timing });
  /** A partial look: no colour, raw channels of the spot (offset → value). */
  const partial = (id: string, raw: Record<number, number>, timing: Timing = {}) => {
    const offsets = Object.keys(raw).map(Number);
    show.looks.put({ id, name: id, canvas: "all", technique: { kind: "aucune" }, timing, channels: { targets: offsets.map((offset) => ({ fixture: "spot", offset })), steps: [offsets.map((o) => raw[o]!)] } });
  };
  const dmx = () => {
    const buffers = [new Uint8Array(512)];
    show.render(buffers);
    const b = buffers[0]!;
    return { wheel: b[WHEEL]!, gobo: b[GOBO]!, prism: b[PRISM]!, dim: b[DIM]! };
  };
  return { show, colour, partial, dmx, advance: (ms: number) => void (now += ms) };
}

describe("partial looks: raw machine channels, the last launched wins", () => {
  it("a gobo look over a colour look leaves the colour and the dimmer alone", () => {
    const { show, colour, partial, dmx } = setup();
    colour("red", "#ff0000");
    partial("gobo-a", { [GOBO]: 20 });
    show.go("red");
    const before = dmx();
    show.go("gobo-a");
    expect(dmx()).to.deep.equal({ ...before, gobo: 20 });
    expect(before.dim).to.equal(255);
    expect(before.wheel).to.be.within(16, 31); // the red slot
  });

  it("the later of two gobo looks wins even with the lower value, and stopping it hands the channel back to the earlier one", () => {
    const { show, partial, dmx } = setup();
    partial("high", { [GOBO]: 30 });
    partial("low", { [GOBO]: 20 });
    show.go("high");
    show.go("low");
    expect(dmx().gobo).to.equal(20); // the highest would say 30
    show.stop("low");
    expect(dmx().gobo).to.equal(30);
    show.stop("high");
    show.go("high"); // launched again: it is the last now
    show.go("low");
    show.stop("low");
    show.go("low");
    expect(dmx().gobo).to.equal(20);
    show.stop("low");
    expect(dmx().gobo).to.equal(30);
    show.stop("high");
    expect(dmx().gobo).to.equal(0);
  });

  it("the look that goes out in an exit fade does not take the channel back from the last launched", () => {
    const { show, partial, dmx, advance } = setup();
    partial("a", { [GOBO]: 30 }, { exitFade: 2 });
    partial("b", { [GOBO]: 20 });
    show.go("a");
    show.go("b");
    show.stop("a"); // leaves while b plays
    advance(500);
    expect(dmx().gobo).to.equal(20);
    advance(3000);
    expect(dmx().gobo).to.equal(20);
    show.stop("b");
    expect(dmx().gobo).to.equal(0);
  });

  it("the prism is a machine channel like the gobo: the last launched wins", () => {
    const { show, partial, dmx } = setup();
    partial("p1", { [PRISM]: 200 });
    partial("p2", { [PRISM]: 100 });
    show.go("p1");
    show.go("p2");
    expect(dmx().prism).to.equal(100);
  });
});

describe("partial looks: the dimmer", () => {
  it("between two dimmer looks the highest wins, in either order", () => {
    const { show, partial, dmx } = setup();
    partial("d60", { [DIM]: 153 });
    partial("d40", { [DIM]: 102 });
    show.go("d60");
    show.go("d40");
    expect(dmx().dim).to.equal(153);
    show.stop("d60");
    expect(dmx().dim).to.equal(102);
    show.stop("d40");
    show.go("d40");
    show.go("d60");
    expect(dmx().dim).to.equal(153);
  });

  it("a dimmer look replaces the painted dimmer, down and up, and gives it back when it stops", () => {
    const { show, colour, partial, dmx } = setup();
    colour("red", "#ff0000"); // dimmer 255
    colour("dark", "#4d0000"); // dimmer 77
    partial("d60", { [DIM]: 153 });
    show.go("red");
    show.go("d60");
    expect(dmx().dim).to.equal(153); // down
    show.stop("d60");
    expect(dmx().dim).to.equal(255);
    show.stop("red");
    show.go("dark");
    expect(dmx().dim).to.equal(77);
    show.go("d60");
    expect(dmx().dim).to.equal(153); // up
    show.stop("d60");
    expect(dmx().dim).to.equal(77);
  });

  it("a gobo look alone writes its channel only", () => {
    const { show, partial, dmx } = setup();
    partial("gobo-a", { [GOBO]: 20 });
    show.go("gobo-a");
    expect(dmx()).to.deep.equal({ wheel: 0, gobo: 20, prism: 0, dim: 0 }); // nothing paints: the fixture stays dark
  });

  it("the grand master and the DCAs dose a dimmer look, a gobo is not dosed", () => {
    const { show, colour, partial, dmx } = setup();
    colour("red", "#ff0000");
    partial("d60", { [DIM]: 153, [GOBO]: 20 });
    show.groups.put({ id: "dca", name: "DCA", members: { fixtures: ["spot"], looks: [], groups: [] }, master: { level: 0.5, mute: false } });
    show.go("red");
    show.go("d60");
    const out = dmx();
    expect(out.dim).to.equal(77); // 153 × 0.5
    expect(out.gobo).to.equal(20);
    show.groups.put({ id: "dca", name: "DCA", members: { fixtures: ["spot"], looks: [], groups: [] }, master: { level: 1, mute: false } });
    expect(dmx().dim).to.equal(153);
  });

  it("a dimmer look in an exit fade keeps its place until it is gone, then gives the painted dimmer back", () => {
    const { show, colour, partial, dmx, advance } = setup();
    colour("red", "#ff0000");
    partial("d60", { [DIM]: 153 }, { exitFade: 2 });
    show.go("red");
    show.go("d60");
    show.stop("d60");
    advance(1000);
    expect(dmx().dim).to.be.within(153, 255);
    advance(3000);
    expect(dmx().dim).to.equal(255);
  });
});
