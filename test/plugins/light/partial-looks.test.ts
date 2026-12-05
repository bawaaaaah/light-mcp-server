import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { SnapshotSchema } from "../../../src/plugins/light/show/model.js";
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

function setup(tracks = false) {
  const dir = mkdtempSync(join(tmpdir(), "light-partial-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  copyFileSync(new URL("../../fixtures/gobo-spot.qxf", import.meta.url), join(defs, "gobo-spot.qxf"));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "spot", name: "spot", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 1, ...(tracks ? { overrides: { tracks: { enabled: true, fade: ["Dimmer"] } } } : {}) });
  venue.canvases.put({ id: "all", name: "all", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] });
  let now = 0;
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: now / 500 }) }, () => now);
  const colour = (id: string, color: string, timing: Timing = {}) => show.looks.put({ id, name: id, canvas: "all", technique: { kind: "plat", color }, timing });
  /** A partial look: no colour, raw channels of the spot (offset → value). */
  const partial = (id: string, raw: Record<number, number>, timing: Timing = {}, dimmerAlone?: "white" | "dark") => {
    const offsets = Object.keys(raw).map(Number);
    show.looks.put({ id, name: id, canvas: "all", technique: { kind: "aucune" }, timing, ...(dimmerAlone ? { dimmerAlone } : {}), channels: { targets: offsets.map((offset) => ({ fixture: "spot", offset })), steps: [offsets.map((o) => raw[o]!)] } });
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

  for (const tracks of [false, true]) {
    it(`recalls an adopted child at its original launch rank (tracks ${tracks})`, () => {
      const { show, partial, dmx } = setup(tracks);
      partial("child", { [GOBO]: 30 });
      partial("independent", { [GOBO]: 20 });
      for (const id of ["old-parent", "new-parent"]) {
        show.looks.put({ id, name: id, canvas: "all", technique: { kind: "aucune" }, subLooks: [{ look: "child", restart: "continue" }] });
      }
      show.go("old-parent");
      show.go("independent");
      show.go("new-parent");
      show.stop("old-parent");
      expect(show.heldBy("child")).to.deep.equal(["new-parent"]);
      expect(dmx().gobo).to.equal(20);

      const saved = SnapshotSchema.parse(JSON.parse(JSON.stringify({ id: "saved", name: "Saved", ...show.captureSnapshot(false) })));
      expect(show.applySnapshot(saved).skipped).to.deep.equal([]);
      expect(dmx().gobo).to.equal(20);
      show.stop("independent");
      expect(dmx().gobo).to.equal(30);
      show.go("independent");
      expect(dmx().gobo).to.equal(20);
    });
  }

  for (const tracks of [false, true]) {
    it(`ranks outgoing gobos by launch even when the groups release them in reverse order (tracks ${tracks})`, () => {
      const { show, partial, dmx, advance } = setup(tracks);
      partial("first", { [GOBO]: 30 }, { exitFade: 2 });
      partial("second", { [GOBO]: 20 }, { exitFade: 1 });
      partial("incoming", { [PRISM]: 80 }, { entryFade: 2 });
      show.groups.put({ id: "a", name: "A", exclusive: true, members: { looks: ["second", "incoming"] } });
      show.groups.put({ id: "b", name: "B", exclusive: true, members: { looks: ["first", "incoming"] } });
      show.go("first");
      show.go("second");
      show.go("incoming");
      advance(250);
      expect(dmx().gobo).to.equal(20);
      show.stop("incoming");
      expect(dmx().gobo).to.equal(20);
      advance(1000);
      expect(dmx().gobo).to.equal(30);
    });
  }

  for (const group of [false, true]) {
    it(`with tracks, an incoming gobo takes the channel at mid-fade (${group ? "crossfade" : "in parallel"})`, () => {
      const { show, partial, dmx, advance } = setup(true);
      partial("a", { [GOBO]: 3 }, { exitFade: 2 });
      partial("b", { [GOBO]: 5 }, { entryFade: 2 });
      if (group) show.groups.put({ id: "x", name: "X", exclusive: true, members: { looks: ["a", "b"] } });
      show.go("a");
      show.go("b");
      expect(dmx().gobo).to.equal(3);
      advance(900);
      expect(dmx().gobo).to.equal(3);
      advance(200);
      expect(dmx().gobo).to.equal(5);
      advance(2000);
      expect(dmx().gobo).to.equal(5);
    });
  }

  it("without tracks, an incoming gobo takes the channel at launch, even in a crossfade (a choice of 2026-12-01)", () => {
    const { show, partial, dmx, advance } = setup(false);
    partial("a", { [GOBO]: 3 }, { exitFade: 2 });
    partial("b", { [GOBO]: 5 }, { entryFade: 2 });
    show.groups.put({ id: "x", name: "X", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    show.go("b");
    expect(dmx().gobo).to.equal(5);
    advance(900);
    expect(dmx().gobo).to.equal(5);
  });

  for (const tracks of [false, true]) {
    it(`two partial looks without a fade: the last launched wins at once (tracks ${tracks})`, () => {
      const { show, partial, dmx } = setup(tracks);
      partial("a", { [GOBO]: 3 });
      partial("b", { [GOBO]: 5 });
      show.go("a");
      show.go("b");
      expect(dmx().gobo).to.equal(5);
      show.stop("a");
      show.go("a");
      expect(dmx().gobo).to.equal(3);
    });

    it(`an outgoing gobo holds to the end of its exit towards a look that does not write it (tracks ${tracks})`, () => {
      const { show, partial, dmx, advance } = setup(tracks);
      partial("a", { [GOBO]: 3 }, { exitFade: 2 });
      partial("b", { [PRISM]: 80 }, { entryFade: 2 });
      show.groups.put({ id: "x", name: "X", exclusive: true, members: { looks: ["a", "b"] } });
      show.go("a");
      show.go("b");
      expect(dmx().gobo).to.equal(3);
      advance(1100);
      expect(dmx().gobo).to.equal(3);
      advance(800);
      expect(dmx().gobo).to.equal(3);
      advance(300);
      expect(dmx()).to.include({ gobo: 0, prism: 80 });
    });
  }

  it("with tracks, two looks entering under half: the channel switches once, when the later one reaches half", () => {
    const { show, partial, dmx, advance } = setup(true);
    partial("a", { [GOBO]: 3 }, { entryFade: 4 });
    partial("b", { [GOBO]: 5 }, { entryFade: 4 });
    show.go("a");
    advance(500);
    show.go("b");
    const seen = [dmx().gobo];
    for (let t = 0; t < 4500; t += 50) {
      advance(50);
      seen.push(dmx().gobo);
    }
    const changes = seen.filter((v, k) => k === 0 || v !== seen[k - 1]);
    expect(changes).to.deep.equal([3, 5]);
  });

  it("with tracks, a look stopped before its mid-fade leaves the gobo where it was (no 3 → 5 → 3)", () => {
    const { show, partial, dmx, advance } = setup(true);
    partial("a", { [GOBO]: 3 });
    partial("b", { [GOBO]: 5 }, { entryFade: 2, exitFade: 2 });
    show.go("a");
    show.go("b");
    advance(400); // b at 20 % of its entry: it never took the gobo
    expect(dmx().gobo).to.equal(3);
    show.stop("b");
    const seen = [dmx().gobo];
    for (let t = 0; t < 2500; t += 50) {
      advance(50);
      seen.push(dmx().gobo);
    }
    expect(new Set(seen)).to.deep.equal(new Set([3]));
  });

  it("with tracks, a later look entering faster still waits for its own mid-fade", () => {
    const { show, partial, dmx, advance } = setup(true);
    partial("a", { [GOBO]: 3 }, { entryFade: 4 });
    partial("b", { [GOBO]: 5 }, { entryFade: 1 });
    show.go("a");
    advance(500);
    show.go("b");
    advance(400); // b at 0.4 s of 1 s: it already outweighs a, yet is under half
    expect(dmx().gobo).to.equal(3);
    advance(200); // b past half
    expect(dmx().gobo).to.equal(5);
  });

  it("with tracks, a look stopped with an exit fade keeps its gobo to the end of that fade (amended on 2026-12-01)", () => {
    const { show, partial, dmx, advance } = setup(true);
    partial("a", { [GOBO]: 3 });
    partial("b", { [GOBO]: 5 }, { exitFade: 2 });
    show.go("a");
    show.go("b");
    expect(dmx().gobo).to.equal(5);
    show.stop("b");
    expect(dmx().gobo).to.equal(5);
    advance(1900);
    expect(dmx().gobo).to.equal(5);
    advance(200);
    expect(dmx().gobo).to.equal(3);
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

  it("a DCA doses a dimmer look and leaves the gobo byte intact", () => {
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

  it("the grand master alone doses the raw dimmer and leaves the gobo byte intact", () => {
    const { show, partial, dmx } = setup();
    partial("d60", { [DIM]: 153, [GOBO]: 20 });
    show.go("d60");
    expect(dmx()).to.include({ dim: 153, gobo: 20 });
    show.saveSettings({ grandMaster: 0.25 });
    expect(dmx()).to.include({ dim: 38, gobo: 20 });
  });

  for (const tracks of [false, true]) {
    it(`a dimmer exit smoothly returns to the painted level (tracks ${tracks})`, () => {
      const { show, colour, partial, dmx, advance } = setup(tracks);
      colour("red", "#ff0000");
      partial("d60", { [DIM]: 153 }, { exitFade: 2 });
      show.go("red");
      show.go("d60");
      expect(dmx().dim).to.equal(153);
      show.stop("d60");
      expect(dmx().dim).to.equal(153);
      for (const expected of [169, 204, 239, 255]) {
        advance(500);
        expect(dmx().dim).to.equal(expected);
      }
    });
  }
});

describe("partial looks: a dimmer look alone, white or dark (look.dimmerAlone)", () => {
  for (const tracks of [false, true]) {
    for (const option of [undefined, "white"] as const) {
      it(`lights the lamp white at its level by default (${option ?? "no field"}, tracks ${tracks})`, () => {
        const { show, partial, dmx } = setup(tracks);
        partial("d60", { [DIM]: 153 }, {}, option);
        expect(show.looks.get("d60")!.dimmerAlone).to.equal(option);
        show.go("d60");
        expect(dmx()).to.deep.equal({ wheel: 0, gobo: 0, prism: 0, dim: 153 }); // the wheel at rest: open white
      });
    }

    it(`« dark » stays off without a colour, lights with a colour look and goes dark again when it stops (tracks ${tracks})`, () => {
      const { show, colour, partial, dmx } = setup(tracks);
      colour("red", "#ff0000");
      partial("d60", { [DIM]: 153, [GOBO]: 20 }, {}, "dark");
      show.go("d60");
      expect(dmx()).to.deep.equal({ wheel: 0, gobo: 20, prism: 0, dim: 0 }); // the gobo still written, the dimmer not
      show.go("red");
      const lit = dmx();
      expect(lit.dim).to.equal(153);
      expect(lit.wheel).to.be.within(16, 31); // the red slot
      show.stop("red");
      expect(dmx()).to.include({ dim: 0, gobo: 20 });
    });

    it(`« dark » lights with a look writing the colour wheel (tracks ${tracks})`, () => {
      const { show, partial, dmx } = setup(tracks);
      partial("d60", { [DIM]: 153 }, {}, "dark");
      partial("wheel", { [WHEEL]: 20 });
      show.go("d60");
      expect(dmx().dim).to.equal(0);
      show.go("wheel");
      expect(dmx()).to.include({ dim: 153, wheel: 20 });
    });

    it(`« dark » brings its dimmer in with a colour look fading in, without a jump (tracks ${tracks})`, () => {
      const { show, colour, partial, dmx, advance } = setup(tracks);
      colour("red", "#ff0000", { entryFade: 2 });
      partial("d60", { [DIM]: 153 }, {}, "dark");
      show.go("d60");
      show.go("red");
      const path = [dmx().dim];
      for (let k = 0; k < 25; k++) {
        advance(100);
        path.push(dmx().dim);
      }
      expect(path[0]).to.equal(0);
      expect(path.at(-1)).to.equal(153);
      // the value is dosed by the colour's weight: it climbs to its level, never past it
      for (let k = 1; k < path.length; k++) expect(path[k]!, `step ${k}: ${path.join(" ")}`).to.be.within(path[k - 1]!, 153);
    });
  }
});
