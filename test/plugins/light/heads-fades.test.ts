import { expect } from "chai";
import { copyFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { mergeColors, type FrameColors } from "../../../src/plugins/light/venue/frame-merge.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { extractWhite } from "../../../src/plugins/light/engine/techniques.js";

/** Zones 1-3 (RGBW) at offsets 2-13, the halo (RGB) at 14-16 (test/fixtures/wash-zones.qxf, patched at 1). */
const ZONE = (z: number) => [2 + 4 * (z - 1), 3 + 4 * (z - 1), 4 + 4 * (z - 1)];
const HALO = [14, 15, 16];
/** Bar 4 (declared heads, no accent), patched at 30: head h's RGB. */
const BAR = (h: number) => [29 + 3 + 3 * h, 29 + 4 + 3 * h, 29 + 5 + 3 * h];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "light-heads-fades-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  copyFileSync(new URL("../../fixtures/wash-zones.qxf", import.meta.url), join(defs, "wash-zones.qxf"));
  copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(defs, "bar4.qxf"));
  const venue = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 });
  venue.fixtures.put({ id: "bar", name: "Bar", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 30 });
  const canvas = (id: string, targets: { fixture: string; head: number }[]) => venue.canvases.put({ id, name: id, topology: "line", cells: targets.length, render: targets.map((t, i) => ({ from: i, to: i, targets: [t] })) });
  canvas("whole", [{ fixture: "wash", head: -1 }]);
  canvas("zone1", [{ fixture: "wash", head: 0 }]);
  canvas("zones", [0, 1, 2].map((head) => ({ fixture: "wash", head })));
  canvas("halo", [{ fixture: "wash", head: 3 }]);
  canvas("bar-whole", [{ fixture: "bar", head: -1 }]);
  canvas("bar-heads", [0, 1, 2, 3].map((head) => ({ fixture: "bar", head })));
  let now = 0;
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: now / 500 }) }, () => now);
  const look = (id: string, canvasId: string, color: string, timing: { entryFade?: number; exitFade?: number } = {}) => show.looks.put({ id, name: id, canvas: canvasId, technique: { kind: "plat", color }, timing });
  const dmx = () => {
    const buffers = [new Uint8Array(512)];
    show.render(buffers);
    return buffers[0]!;
  };
  /** Every 50 ms for `ms`: the largest step of each listed channel between two frames, and the last frame. */
  const sample = (ms: number, channels: number[]) => {
    let prev = dmx();
    let step = 0;
    for (let t = 0; t < ms; t += 50) {
      now += 50;
      const cur = dmx();
      for (const c of channels) step = Math.max(step, Math.abs(cur[c]! - prev[c]!));
      prev = cur;
    }
    return { step, last: prev };
  };
  return { venue, show, look, dmx, sample, advance: (ms: number) => void (now += ms) };
}
const at = (b: Uint8Array, offsets: number[]) => offsets.map((o) => b[o]);
/** A 2 s fade sampled every 50 ms moves no channel by more than this (eased: about 1.6 times the linear 6.4). */
const SMOOTH = 16;

describe("heads: the halo fades and merges like any head", () => {
  it("crossfades a whole red wash into a zone-1 green look of an exclusive group without a jump on the halo", () => {
    const { show, look, sample } = setup();
    look("a", "whole", "#ff0000");
    look("b", "zone1", "#00ff00", { entryFade: 2 });
    show.groups.put({ id: "ex", name: "Ex", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    show.go("b");
    const { step, last } = sample(3000, [...HALO, ...ZONE(1), ...ZONE(2)]);
    expect(step).to.be.at.most(SMOOTH);
    expect([at(last, HALO), at(last, ZONE(1)), at(last, ZONE(2))]).to.deep.equal([
      [0, 255, 0],
      [0, 255, 0],
      [0, 0, 0],
    ]); // the halo follows B's zone 1
  });

  it("fades out a whole red wash on its exit while a zone-1 green look comes in, the halo included", () => {
    const { show, look, sample } = setup();
    look("a", "whole", "#ff0000", { exitFade: 2 });
    look("b", "zone1", "#00ff00", { entryFade: 2 });
    show.groups.put({ id: "ex", name: "Ex", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    show.go("b");
    expect(sample(3000, [...HALO, ...ZONE(1)]).step).to.be.at.most(SMOOTH);
  });

  it("brings a halo-only look in over red zones and takes it out again, smoothly both ways", () => {
    const { show, look, sample } = setup();
    look("a", "zones", "#ff0000");
    look("b", "halo", "#0000ff", { entryFade: 2, exitFade: 2 });
    show.groups.put({ id: "ex", name: "Ex", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    sample(200, []);
    show.go("b");
    const entering = sample(3000, HALO);
    expect(entering.step).to.be.at.most(SMOOTH);
    expect(at(entering.last, HALO)).to.deep.equal([0, 0, 255]);
    show.go("a"); // back to the red zones: the halo follows them again
    const leaving = sample(3000, HALO);
    expect(leaving.step).to.be.at.most(SMOOTH);
    expect(at(leaving.last, HALO)).to.deep.equal([255, 0, 0]);
  });

  it("keeps the brightest on the halo with looksMerge « highest », like on the zones", () => {
    const { show, look, dmx } = setup();
    show.saveSettings({ looksMerge: "highest" });
    look("a", "whole", "#ff0000");
    look("b", "zone1", "#00ff00");
    show.go("a");
    show.go("b");
    const b = dmx();
    expect([at(b, ZONE(1)), at(b, HALO)]).to.deep.equal([
      [255, 255, 0],
      [255, 255, 0],
    ]);
  });
});

describe("heads: « last » covers every head the latest look reaches", () => {
  const sheet = (entries: [string, [number, Record<string, number>][]][]): FrameColors => new Map(entries.map(([f, heads]) => [f, new Map(heads)]));
  const plain = (c: FrameColors) => Object.fromEntries([...c].map(([f, heads]) => [f, Object.fromEntries(heads)]));

  it("lets a later whole-fixture colour replace the heads an earlier look painted", () => {
    const into = sheet([["bar", [[0, { red: 1 }], [1, { red: 1 }]]]]);
    mergeColors(into, sheet([["bar", [[-1, { blue: 1 }]]]]), "last");
    expect(plain(into)).to.deep.equal({ bar: { "-1": { blue: 1 } } });
  });

  it("on a declared-heads bar: heads first then whole, and whole first then heads", () => {
    const { show, look, dmx } = setup();
    look("heads", "bar-heads", "#ff0000");
    look("whole", "bar-whole", "#0000ff");
    show.go("heads");
    show.go("whole");
    expect([0, 1, 2, 3].map((h) => at(dmx(), BAR(h)))).to.deep.equal(Array(4).fill([0, 0, 255]));
    show.stop("heads");
    show.stop("whole");
    show.go("whole");
    show.go("heads");
    expect([0, 1, 2, 3].map((h) => at(dmx(), BAR(h)))).to.deep.equal(Array(4).fill([255, 0, 0]));
  });

  it("on a zoned wash: the later look covers the zones and the halo, whichever paints whole", () => {
    const { show, look, dmx } = setup();
    look("zones", "zones", "#ff0000");
    look("whole", "whole", "#0000ff");
    show.go("zones");
    show.go("whole");
    expect([at(dmx(), ZONE(1)), at(dmx(), ZONE(3)), at(dmx(), HALO)]).to.deep.equal(Array(3).fill([0, 0, 255]));
    show.stop("zones");
    show.stop("whole");
    show.go("whole");
    show.go("zones");
    expect([at(dmx(), ZONE(1)), at(dmx(), ZONE(3)), at(dmx(), HALO)]).to.deep.equal(Array(3).fill([255, 0, 0])); // not the older look's halo
  });

  it("leaves an older halo paint alone when the later whole colour does not reach the halo (follow false)", () => {
    const { venue, show, look, dmx } = setup();
    venue.fixtures.put({ ...venue.fixtures.get("wash")!, overrides: { heads: { follow: false } } });
    look("halo", "halo", "#00ff00");
    look("whole", "whole", "#0000ff");
    show.go("halo");
    show.go("whole");
    expect([at(dmx(), ZONE(1)), at(dmx(), HALO)]).to.deep.equal([
      [0, 0, 255],
      [0, 255, 0],
    ]);
  });
});

describe("T42: automatic white on RGBW heads", () => {
  const RGBW = (zone: number) => [...ZONE(zone), 5 + 4 * (zone - 1)];

  it("moves only the common RGB part, preserving amber, UV and explicit W", () => {
    const color = { red: 1, green: 0.75, blue: 0.5, amber: 0.25, uv: 0.1 };
    expect(extractWhite(color)).to.deep.equal({ red: 0.5, green: 0.25, blue: 0, white: 0.5, amber: 0.25, uv: 0.1 });
    for (const white of [0, 0.25]) {
      const explicit = { ...color, white };
      expect(extractWhite(explicit)).to.equal(explicit);
    }
  });

  it("is opt-in, applies palette colours per head, and keeps the screen colour on RGBW and RGB", () => {
    const { show, venue, look, dmx } = setup();
    look("a", "whole", "#ffffff");
    show.go("a");
    expect(at(dmx(), RGBW(1))).to.deep.equal([255, 255, 255, 0]);
    show.stop("a");
    show.palettes.put({ id: "pink", name: "Pink", colors: ["#ff8060"] });
    show.looks.put({ id: "b", name: "B", canvas: "whole", technique: { kind: "plat", color: "#000000" }, palette: "pink", autoWhite: true });
    show.go("b");
    const frame = dmx();
    expect(at(frame, RGBW(1))).to.deep.equal([159, 32, 0, 96]);
    expect(at(frame, RGBW(3))).to.deep.equal([159, 32, 0, 96]);
    expect(at(frame, HALO)).to.deep.equal([255, 128, 96]);
    expect(venue.displayColors([frame]).wash).to.deep.equal(["#ff8060", "#ff8060", "#ff8060"]);
  });

  it("keeps the two mixes separate when an entire mixed fixture meets another look in HTP", () => {
    const { show, venue, look, dmx } = setup();
    const fixture = venue.fixtures.get("wash")!;
    venue.fixtures.put({ ...fixture, overrides: { heads: { accent: [] } } });
    show.saveSettings({ looksMerge: "highest" });
    look("accent", "zone1", "#000033");
    show.looks.put({ id: "a", name: "A", canvas: "whole", technique: { kind: "plat", color: "#aaaaaa" }, autoWhite: true });
    show.go("accent");
    show.go("a");
    const frame = dmx();
    expect(at(frame, RGBW(1))).to.deep.equal([0, 0, 51, 170]);
    expect(at(frame, RGBW(2))).to.deep.equal([0, 0, 0, 170]);
    expect(at(frame, HALO)).to.deep.equal([170, 170, 170]);
  });

  for (const [whole, bytes] of [["#ff0000", [255, 0, 128]], ["#ff4040", [255, 64, 128]]] as const) {
    it(`keeps the whole colour ${whole} in HTP when the same auto-white look also paints the RGB head`, () => {
      const { show, venue, look, dmx } = setup();
      const fixture = venue.fixtures.get("wash")!;
      venue.fixtures.put({ ...fixture, overrides: { heads: { accent: [] } } });
      venue.canvases.put({
        id: "mixed",
        name: "Mixed",
        topology: "line",
        cells: 2,
        render: [
          { from: 0, to: 0, targets: [{ fixture: "wash", head: -1 }] },
          { from: 1, to: 1, targets: [{ fixture: "wash", head: 3 }] },
        ],
      });
      show.saveSettings({ looksMerge: "highest" });
      look("a", "whole", "#000001");
      show.looks.put({ id: "b", name: "B", canvas: "mixed", technique: { kind: "pas", steps: [[whole, "#000080"]] }, autoWhite: true });
      show.go("b");
      expect(at(dmx(), HALO)).to.deep.equal([0, 0, 128]);
      show.stop("b");
      show.go("a");
      show.go("b");
      expect(at(dmx(), HALO)).to.deep.equal(bytes);
    });
  }

  it("keeps a mixed whole-fixture projection when crossfading to one RGBW zone", () => {
    const { show, venue, look, dmx, advance } = setup();
    const fixture = venue.fixtures.get("wash")!;
    venue.fixtures.put({ ...fixture, overrides: { heads: { accent: [] } } });
    show.looks.put({ id: "a", name: "A", canvas: "whole", technique: { kind: "plat", color: "#808080" }, autoWhite: true });
    look("b", "zone1", "#808000", { entryFade: 2 });
    show.groups.put({ id: "ex", name: "Ex", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    show.go("b");
    advance(1000);
    const frame = dmx();
    expect(at(frame, RGBW(1))).to.deep.equal([64, 64, 0, 64]);
    expect(at(frame, RGBW(2))).to.deep.equal([0, 0, 0, 64]);
    expect(at(frame, HALO)).to.deep.equal([64, 64, 64]);
  });

  it("interpolates between automatic W and explicit W, including +w0", () => {
    const { show, dmx, advance } = setup();
    show.looks.put({
      id: "a",
      name: "A",
      canvas: "zone1",
      technique: { kind: "pas", steps: [["#ffffff"], ["#ffffff+w0"], ["#ff8060+w40"]] },
      timing: { every: { seconds: 1 }, attack: 1 },
      autoWhite: true,
    });
    show.go("a");
    expect(at(dmx(), RGBW(1))).to.deep.equal([0, 0, 0, 255]);
    advance(1500);
    expect(at(dmx(), RGBW(1))).to.deep.equal([128, 128, 128, 128]);
    advance(500);
    expect(at(dmx(), RGBW(1))).to.deep.equal([255, 255, 255, 0]);
    advance(1000);
    expect(at(dmx(), RGBW(1))).to.deep.equal([255, 128, 96, 40]);
  });

  it("honours a tracked fixture and raw W writes", () => {
    const { show, venue, dmx } = setup();
    const fixture = venue.fixtures.get("wash")!;
    venue.fixtures.put({ ...fixture, overrides: { tracks: { enabled: true, fade: ["Dimmer", "Red 1", "Green 1", "Blue 1", "White 1"] } } });
    show.looks.put({
      id: "a",
      name: "A",
      canvas: "zone1",
      technique: { kind: "plat", color: "#ff8060" },
      autoWhite: true,
    });
    show.looks.put({
      id: "raw",
      name: "Raw",
      canvas: "whole",
      technique: { kind: "aucune" },
      autoWhite: true,
      channels: { targets: [{ fixture: "wash", offset: 5 }], steps: [[130]] },
    });
    show.go("a");
    expect(at(dmx(), RGBW(1))).to.deep.equal([159, 32, 0, 96]);
    show.go("raw");
    expect(dmx()[5]).to.equal(130);
  });

  it("keeps a manual preset explicit and restores the look's white on release", () => {
    const { show, dmx, advance } = setup();
    show.looks.put({ id: "a", name: "A", canvas: "zone1", technique: { kind: "plat", color: "#ffffff" }, autoWhite: true });
    show.go("a");
    show.setColour(["wash"], "#ffffff", 1000);
    expect(at(dmx(), RGBW(1))).to.deep.equal([0, 0, 0, 255]);
    advance(1000);
    expect(at(dmx(), RGBW(1))).to.deep.equal([255, 255, 255, 0]);
    show.releaseColours(["wash"], 1000);
    expect(at(dmx(), RGBW(1))).to.deep.equal([255, 255, 255, 0]);
    advance(1000);
    expect(at(dmx(), RGBW(1))).to.deep.equal([0, 0, 0, 255]);
  });
  for (const [color, expected] of [
    ["#404040", "#404040"],
    ["#ff8060", "#ffffff"],
  ]) {
    it(`keeps the visible level of ${color} during manual takeover and release`, () => {
      const { show, venue, dmx, advance } = setup();
      show.looks.put({ id: "a", name: "A", canvas: "zone1", technique: { kind: "plat", color }, autoWhite: true });
      show.go("a");
      const current = () => venue.displayColors([dmx()]).wash?.[0];
      expect(current()).to.equal(color);
      show.setColour(["wash"], "#404040", 1000);
      advance(500);
      // Between two equivalent greys, RGB and W split the same brightness.
      if (color === "#404040") expect(current()).to.equal(color);
      else expect(current()?.slice(0, 3)).to.equal("#ff");
      advance(500);
      expect(current()).to.equal(expected);
      show.releaseColours(["wash"], 1000);
      advance(500);
      if (color === "#404040") expect(current()).to.equal(color);
      else expect(current()?.slice(0, 3)).to.equal("#ff");
      advance(500);
      expect(current()).to.equal(color);
    });
  }

  for (const tracks of [false, true]) {
    it(`keeps the held brightness measure when the HTP winner changes${tracks ? " on fadeable tracks" : ""}`, () => {
      const { show, venue, look, dmx, advance } = setup();
      const fixture = venue.fixtures.get("wash")!;
      const overrides = { heads: { accent: [] }, ...(tracks ? { tracks: { enabled: true, fade: ["Red 1", "Green 1", "Blue 1", "White 1"] } } : {}) };
      venue.fixtures.put({ ...fixture, overrides });
      show.saveSettings({ looksMerge: "highest" });
      look("a", "whole", "#800000");
      show.looks.put({ id: "b", name: "B", canvas: "zone1", technique: { kind: "plat", color: "#ff0000" }, timing: { exitFade: 1 }, autoWhite: true });
      show.go("a");
      show.go("b");
      show.setColour(["wash"], "#404040+w64", 0);
      const rendered = () => at(dmx(), RGBW(1));
      expect(rendered()).to.deep.equal([128, 128, 128, 128]);
      show.stop("b");
      advance(498);
      expect(rendered()).to.deep.equal([64, 64, 64, 64]);
      advance(1);
      expect(rendered()).to.deep.equal([64, 64, 64, 64]);
      advance(501);
      expect(rendered()).to.deep.equal([64, 64, 64, 64]);
      show.releaseColours(["wash"], 1000);
      advance(500);
      expect(rendered()).to.deep.equal([96, 32, 32, 32]);
      advance(500);
      expect(rendered()).to.deep.equal([128, 0, 0, 0]);
    });
  }

  it("does not remember a brightness measure from a speculative strictBounds frame", () => {
    const { show, look, dmx, advance } = setup();
    show.saveSettings({ looksMerge: "highest" });
    look("a", "zone1", "#800000");
    show.looks.put({ id: "b", name: "B", canvas: "zone1", technique: { kind: "pas", steps: [["#000000"], ["#ff0000"]] }, timing: { every: { seconds: 1 } }, autoWhite: true });
    look("check", "bar-whole", "#ff0000");
    show.rules.put({ id: "max-red", name: "Max red", level: "show", scope: { fixture: "bar" }, target: { color: "red" }, max: 128, onViolation: "reject" });
    show.go("a");
    show.go("b");
    show.setColour(["wash"], "#404040+w64", 0);
    expect(show.strictBounds("check")).to.have.length(1);
    advance(1000);
    // The first real frame sees the automatic red as the HTP winner.
    expect(at(dmx(), RGBW(1))).to.deep.equal([128, 128, 128, 128]);
  });

  it("ignores an automatic black look during its HTP exit fade under a held manual preset", () => {
    const { show, look, dmx, advance } = setup();
    show.saveSettings({ looksMerge: "highest" });
    look("a", "zone1", "#800000");
    show.looks.put({ id: "b", name: "B", canvas: "zone1", technique: { kind: "plat", color: "#000000" }, timing: { exitFade: 1 }, autoWhite: true });
    show.go("a");
    show.go("b");
    show.setColour(["wash"], "#404040+w64", 0);
    const rendered = () => at(dmx(), RGBW(1));
    expect(rendered()).to.deep.equal([128, 128, 128, 128]);
    show.stop("b");
    advance(999);
    expect(rendered()).to.deep.equal([128, 128, 128, 128]);
    advance(1);
    expect(rendered()).to.deep.equal([128, 128, 128, 128]);
  });

  it("drops automatic brightness when a third HTP look wins the auto look's only emitter", () => {
    const { show, look, dmx } = setup();
    show.saveSettings({ looksMerge: "highest" });
    look("a", "zone1", "#800000");
    show.looks.put({ id: "b", name: "B", canvas: "zone1", technique: { kind: "plat", color: "#004000" }, autoWhite: true });
    look("c", "zone1", "#006000");
    show.go("a");
    show.go("b");
    show.setColour(["wash"], "#404040+w64", 0);
    expect(at(dmx(), RGBW(1))).to.deep.equal([64, 64, 64, 64]);
    show.go("c");
    show.setColour(["wash"], "#404040+w64", 0);
    expect(at(dmx(), RGBW(1))).to.deep.equal([128, 128, 128, 128]);
  });

  for (const [dose, bytes] of [
    ["none", [64, 64, 64, 64]],
    ["uniform", [32, 32, 32, 32]],
    ["per-channel", [32, 16, 32, 32]],
  ] as const) {
    it(`uses the same manual intensity through a saturated endpoint with ${dose} DCA dose`, () => {
      const { show, venue, dmx, advance } = setup();
      const fixture = venue.fixtures.get("wash")!;
      venue.fixtures.put({ ...fixture, overrides: { heads: { accent: [] } } });
      if (dose !== "none") show.groups.put({ id: "g", name: "G", master: { level: 0.5 }, presets: { included: ["a"] } });
      // Green is absent from the painted steps. The linked fader still doses the green the manual colour adds.
      if (dose === "per-channel") show.faders.put({ id: "f", name: "F", channels: [{ fixture: "wash", offset: 3 }], level: 0, dca: "g" });
      show.looks.put({
        id: "a",
        name: "A",
        canvas: "whole",
        technique: { kind: "pas", steps: [["#808080"], ["#800000"]] },
        timing: { every: { seconds: 1 }, attack: 1 },
        autoWhite: true,
      });
      show.go("a");
      show.setColour(["wash"], "#404040+w64", 0);
      advance(1999);
      for (let i = 0; i < 3; i++) {
        expect(at(dmx(), RGBW(1))).to.deep.equal(bytes);
        advance(1);
      }
    });
  }
});
