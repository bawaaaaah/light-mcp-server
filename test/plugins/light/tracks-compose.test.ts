import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { Venue, type ResolvedFixture } from "../../../src/plugins/light/venue/venue.js";
import { composeTracks, dominantLayer, overSheets, trackChannels, tracksOf, type ResolvedTracks, type TrackLayer } from "../../../src/plugins/light/venue/tracks.js";
import type { WheelFrame } from "../../../src/plugins/light/venue/color-wheel.js";

/** A venue with a mixed bar (bar4: Dimmer, Strobe, Program, then four RGB heads), a 16-bit spot and a lamp with a wheel. */
function venue(): Venue {
  const dir = mkdtempSync(join(tmpdir(), "light-tracks-"));
  const defs = join(dir, "fixtures");
  mkdirSync(defs);
  for (const f of ["bar4.qxf", "spot.qxf", "wheel-spot.qxf", "gobo-spot.qxf"]) copyFileSync(new URL(`../../fixtures/${f}`, import.meta.url), join(defs, f));
  // a dimmer and a 16-bit zoom
  writeFileSync(
    join(defs, "zoom-par.qxf"),
    `<?xml version="1.0"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Zoom Par</Model><Type>Color Changer</Type><Channel Name="Dimmer" Preset="IntensityMasterDimmer"/><Channel Name="Zoom"><Group Byte="0">Beam</Group></Channel><Channel Name="Zoom fine"><Group Byte="1">Beam</Group></Channel><Mode Name="3 Channel"><Channel Number="0">Dimmer</Channel><Channel Number="1">Zoom</Channel><Channel Number="2">Zoom fine</Channel></Mode></FixtureDefinition>`,
  );
  const v = new Venue(new FolderStore(join(dir, "venue")), [defs]);
  v.fixtures.put({ id: "bar", name: "Bar", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 1 });
  v.fixtures.put({ id: "spot", name: "Spot", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 100 });
  v.fixtures.put({ id: "lamp", name: "Lamp", manufacturer: "Test", model: "Wheel Spot", mode: "Standard", universe: 1, address: 200 });
  v.fixtures.put({ id: "gobo", name: "Gobo", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 250 });
  v.fixtures.put({ id: "zoom", name: "Zoom", manufacturer: "Test", model: "Zoom Par", mode: "3 Channel", universe: 1, address: 300 });
  return v;
}
const resolved = (v: Venue, id: string) => v.resolve(id) as ResolvedFixture;
const tracks = (r: ResolvedFixture, fade: string[]): ResolvedTracks => tracksOf(r.def, r.mode, { enabled: true, fade })!;
/** One look's layer; `look` names it when two looks share a sheet (a crossfade), else the sheet does. */
const layer = (sheet: string, weight: number, o: { look?: string; colors?: [number, Record<string, number>][]; raw?: [number, number][]; level?: [number, number][] } = {}): TrackLayer => ({
  look: o.look ?? sheet,
  sheet,
  weight,
  raw: new Map(o.raw ?? []),
  ...(o.colors ? { colors: new Map(o.colors) } : {}),
  ...(o.level ? { level: new Map(o.level) } : {}),
});
const LIGHT = ["Dimmer", "R1", "G1", "B1", "R2", "G2", "B2", "R3", "G3", "B3", "R4", "G4", "B4"];
const opts = { merge: "last" as const, intensity: 1 };
// bar: 0 Dimmer, 1 Strobe, 2 Program, 3-5 R1 G1 B1
const RED = [-1, { red: 1 }] as [number, Record<string, number>];
const BLUE = [-1, { blue: 1 }] as [number, Record<string, number>];

describe("fadeable tracks: names to offsets (tracksOf)", () => {
  it("is nothing unless enabled on the fixture", () => {
    const r = resolved(venue(), "bar");
    expect(tracksOf(r.def, r.mode, undefined)).to.equal(undefined);
    expect(tracksOf(r.def, r.mode, { fade: ["Dimmer"] })).to.equal(undefined);
    expect(tracksOf(r.def, r.mode, { enabled: false, fade: ["Dimmer"] })).to.equal(undefined);
    expect([...tracksOf(r.def, r.mode, { enabled: true })!.fade]).to.deep.equal([]);
  });

  it("names channels as the definition does, a fine channel following its coarse one, an unknown name ignored", () => {
    const v = venue();
    const bar = resolved(v, "bar");
    expect([...tracks(bar, ["Dimmer", "R1", "nope"]).fade]).to.deep.equal([0, 3]);
    const spot = resolved(v, "spot");
    // Standard: Pan, Pan fine, Tilt, Tilt fine…: ticking Pan ticks its fine channel
    const t = tracks(spot, ["Pan"]);
    expect([...t.fade]).to.deep.equal([0, 1]);
    expect(t.motion).to.deep.equal({ pan: "glide", tilt: "cut" });
    expect(tracks(spot, []).motion).to.deep.equal({ pan: "cut", tilt: "cut" });
  });

  it("lists the channels a user ticks by kind, fine ones left out", () => {
    const v = venue();
    expect(trackChannels(resolved(v, "bar")).slice(0, 4).map((c) => [c.name, c.kind])).to.deep.equal([
      ["Dimmer", "dimmer"],
      ["Strobe", "other"],
      ["Program", "other"],
      ["R1", "colour"],
    ]);
    expect(trackChannels(resolved(v, "spot")).map((c) => c.name)).to.not.include("Pan fine");
    expect(trackChannels(resolved(v, "lamp")).map((c) => [c.name, c.kind])).to.deep.equal([
      ["Pan", "position"],
      ["Tilt", "position"],
      ["Color Wheel", "wheel"],
      ["Dimmer", "dimmer"],
    ]);
  });
});

describe("fadeable tracks: composition (composeTracks)", () => {
  it("cuts across a protected program, including its boundaries, while ordinary programs glide", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, ["Program"]);
    t.ranges = new Map([[2, [{ offset: 2, min: 100, max: 104 }]]]);
    for (const merge of ["last", "highest"] as const) {
      const read = (layers: TrackLayer[]) => composeTracks(r, t, layers, { ...opts, merge }).get(2) ?? 0;
      const transition = (from: number, to: number) => [0.1, 0.45, 0.5, 0.9].map(weight =>
        Math.round(read([layer("x", 1 - weight, { look: "a", raw: [[2, from]] }), layer("x", weight, { look: "b", raw: [[2, to]] })])));
      for (const [from, to] of [[30, 209], [200, 20], [100, 102], [104, 180]] as const)
        expect(transition(from, to)).to.deep.equal([from, from, to, to]);
      expect(transition(10, 90)).to.deep.equal([18, 46, 50, 82]);
      expect(transition(110, 210)).to.deep.equal([120, 155, 160, 200]);
      expect([read([]), ...[0, 0.1, 1, 0.1].map(w => read([layer("a", w, { raw: [[2, 101]] })])), read([])])
        .to.deep.equal([0, 101, 101, 101, 101, 0]);
      expect(read([layer("x", 0.3, {look: "a", raw: [[2, 101]]}), layer("x", 0.45, {look: "b", raw: [[2, 200]]}),
        layer("x", 0.25, {look: "a", raw: [[2, 101]]})])).to.equal(101);
    }
  });

  it("glides over an opaque look when only the hidden layer would cross a protected range", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, ["Program"]);
    t.ranges = new Map([[2, [{ offset: 2, min: 90, max: 99 }]]]);
    const layers = [layer("a", 1, { raw: [[2, 20]] }), layer("b", 1, { raw: [[2, 120]] }),
      layer("c", 0.25, { raw: [[2, 180]] })];
    expect(composeTracks(r, t, layers, opts).get(2)).to.equal(135);
    expect(composeTracks(r, t, layers, { ...opts, merge: "highest" }).get(2)).to.equal(135);
  });

  it("holds an intervening program until the incoming look outweighs its masked predecessor", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, ["Program"]);
    t.ranges = new Map([[2, [{ offset: 2, min: 150, max: 160 }]]]);
    for (const w of [0.1, 0.49, 0.5, 0.51, 0.9]) {
      const layers = [layer("x", 1 - w, { look: "a", raw: [[2, 20]] }), layer("y", 1, { raw: [[2, 120]] }),
        layer("x", w, { look: "c", raw: [[2, 200]] })];
      expect(composeTracks(r, t, layers, opts).get(2)).to.equal(w < 0.5 ? 120 : 200);
    }
  });

  it("cuts a protected machine transition towards the last launch even in highest merge", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, ["Program"]);
    t.ranges = new Map([[2, [{ offset: 2, min: 150, max: 160 }]]]);
    for (const w of [0.25, 0.99, 1]) {
      const layers = [layer("a", 1, { raw: [[2, 120]] }), layer("b", 1, { raw: [[2, 20]] }),
        layer("c", w, { raw: [[2, 200]] })];
      expect(composeTracks(r, t, layers, { ...opts, merge: "highest" }).get(2)).to.equal(200);
    }
  });

  it("cuts a crossfade across a protected program even with an independent program underneath", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, ["Program"]);
    t.ranges = new Map([[2, [{ offset: 2, min: 50, max: 60 }]]]);
    const layers = [layer("a", 1, { raw: [[2, 140]] }), layer("x", 0.1, { look: "b", raw: [[2, 10]] }),
      layer("x", 0.9, { look: "c", raw: [[2, 220]] })];
    expect(composeTracks(r, t, layers, { ...opts, merge: "highest" }).get(2)).to.equal(220);
  });

  it("keeps the winning coarse and fine bytes together across a forbidden coarse range", () => {
    const r = resolved(venue(), "zoom");
    const t = tracks(r, ["Zoom"]);
    t.ranges = new Map([[1, [{ offset: 1, min: 77, max: 77 }]]]);
    for (const w of [0.2, 0.49, 0.5, 0.8]) {
      const values = composeTracks(r, t, [layer("x", 1-w, {look: "a", raw: [[1, 20], [2, 199]]}),
        layer("x", w, {look: "b", raw: [[1, 200], [2, 11]]})], opts);
      expect([values.get(1), values.get(2)]).to.deep.equal(w < 0.5 ? [20, 199] : [200, 11]);
    }
  });

  it("doses a painted look alone once: the fading dimmer carries its weight, its colour stays at full", () => {
    const r = resolved(venue(), "bar");
    const out = composeTracks(r, tracks(r, LIGHT), [layer("look:a", 0.5, { colors: [RED] })], opts);
    expect(out.get(0)).to.be.closeTo(127.5, 1e-9); // the dimmer: the weight
    expect(out.get(3)).to.equal(255); // the red at full: light = 0.5, not 0.25
    expect(out.get(4)).to.equal(0);
  });

  it("makes the colour carry the fade when the dimmer is not ticked (the dimmer jumps to full)", () => {
    const r = resolved(venue(), "bar");
    const out = composeTracks(r, tracks(r, LIGHT.slice(1)), [layer("look:a", 0.5, { colors: [RED] })], opts);
    expect(out.get(0)).to.equal(255);
    expect(out.get(3)).to.be.closeTo(127.5, 1e-9);
  });

  it("jumps on everything when nothing is ticked: the values at once", () => {
    const r = resolved(venue(), "bar");
    const out = composeTracks(r, tracks(r, []), [layer("look:a", 0.1, { colors: [RED], raw: [[2, 200]] })], opts);
    expect([out.get(0), out.get(2), out.get(3)]).to.deep.equal([255, 200, 255]);
  });

  it("gives an unchecked gobo to the last launched look at mid-fade of a crossfade, whatever the merge", () => {
    const r = resolved(venue(), "gobo");
    // decision of 2026-11-30, amended on 2026-12-01: the last launched wins, at mid-fade (the T5 rule of 2026-11-11)
    for (const merge of ["last", "highest"] as const) {
      const at = (w: number) => composeTracks(r, tracks(r, ["Dimmer"]), [layer("x:b", 1 - w, { look: "a", raw: [[5, 30]] }), layer("x:b", w, { look: "b", raw: [[5, 20]] })], { ...opts, merge }).get(5);
      expect([at(0), at(0.25), at(0.45), at(0.5), at(0.75)]).to.deep.equal([30, 30, 30, 20, 20]);
    }
  });

  for (const merge of ["last", "highest"] as const) {
    it(`keeps raw dimmers HTP and above painted dimmers (${merge}, ticked)`, () => {
      const r = resolved(venue(), "lamp");
      const bright = layer("bright", 1, { colors: [RED] });
      const dark = layer("dark", 1, { colors: [[-1, { red: 0.3 }]] });
      const high = layer("high", 1, { raw: [[3, 153]] });
      const low = layer("low", 1, { raw: [[3, 102]] });
      const read = (...layers: TrackLayer[]) => composeTracks(r, tracks(r, ["Dimmer"]), layers, { ...opts, merge }).get(3);
      expect(read(high, low)).to.equal(153);
      expect(read(low, high)).to.equal(153);
      expect(read(high, bright)).to.equal(153);
      expect(read(bright, high)).to.equal(153);
      expect(read(dark, high)).to.equal(153);
      expect(read(bright)).to.equal(255);
      expect(read(dark)).to.be.closeTo(76.5, 1e-9);
    });

    it(`an unchecked dimmer keeps the weights' dominance, raw writes included (${merge})`, () => {
      const r = resolved(venue(), "lamp");
      const read = (...layers: TrackLayer[]) => composeTracks(r, tracks(r, []), layers, { ...opts, merge }).get(3);
      const high = layer("high", 1, { raw: [[3, 153]] });
      const low = layer("low", 1, { raw: [[3, 102]] });
      expect(read(high, low)).to.equal(merge === "last" ? 102 : 153); // equal weights: the last launched, or the highest
      // an enchaîné from a painted look to a raw dimmer: the painted dimmer holds until half, then the raw one — never at t = 0
      const at = (w: number) => read(layer("x:b", 1 - w, { look: "a", colors: [RED] }), layer("x:b", w, { look: "b", raw: [[3, 153]] }));
      expect(at(0)).to.equal(255);
      expect(at(0.3)).to.equal(255);
      expect(at(0.7)).to.equal(153);
      expect(at(1)).to.equal(153);
      // an exact tie with an incoming value lower than the outgoing one: « last » gives it to the incoming look, « highest » to the higher value
      const swap = (w: number) => read(layer("x:b", 1 - w, { look: "a", raw: [[3, 153]] }), layer("x:b", w, { look: "b", raw: [[3, 102]] }));
      expect([swap(0.49), swap(0.5), swap(0.51)]).to.deep.equal(merge === "last" ? [153, 102, 102] : [153, 153, 102]);
    });
  }

  it("crossfades the ticked channels without a dip and without a jump", () => {
    const r = resolved(venue(), "bar");
    let prev: Map<number, number> | undefined;
    for (let w = 0; w <= 1.0001; w += 0.05) {
      const out = composeTracks(r, tracks(r, LIGHT), [layer("x:b", 1 - w, { colors: [RED] }), layer("x:b", w, { colors: [BLUE] })], opts);
      expect(out.get(0)).to.be.closeTo(255, 1e-9); // the dimmer never dips
      expect(out.get(3)! + out.get(5)!).to.be.closeTo(255, 1e-6); // red goes to blue
      if (prev) for (const o of [3, 5]) expect(Math.abs(out.get(o)! - prev.get(o)!)).to.be.at.most(255 * 0.05 + 1e-6);
      prev = out;
    }
  });

  it("gives an unchecked machine channel to a look fading in over another at mid-fade (« last »)", () => {
    const r = resolved(venue(), "bar");
    const read = (w: number) => composeTracks(r, tracks(r, LIGHT), [layer("look:a", 1, { colors: [RED], raw: [[2, 50]] }), layer("look:b", w, { colors: [BLUE], raw: [[2, 200]] })], opts);
    expect(read(0).get(2)).to.equal(50);
    expect(read(0).get(3)).to.equal(255); // the colours still A's: B weighs nothing yet
    expect([read(0.45).get(2), read(0.5).get(2), read(1).get(2)]).to.deep.equal([50, 200, 200]);
  });

  it("uses the last launch even across sheets with « highest », at mid-fade, a lower value included", () => {
    const r = resolved(venue(), "bar");
    const read = (w: number) => composeTracks(r, tracks(r, LIGHT), [layer("look:a", 1, { raw: [[2, 200]] }), layer("look:b", w, { raw: [[2, 50]] })], { ...opts, merge: "highest" }).get(2);
    expect([read(0.3), read(0.5), read(1)]).to.deep.equal([200, 50, 50]);
  });

  it("holds a queued look's machine channel to the end of its exit, unless a later look plays at half or more", () => {
    const r = resolved(venue(), "gobo");
    const read = (...layers: TrackLayer[]) => composeTracks(r, tracks(r, ["Dimmer"]), layers, opts).get(5);
    // an outgoing gobo towards a look that does not write it: held to the very end of its exit
    expect(read({ ...layer("x", 0.05, { look: "a", raw: [[5, 30]] }), queued: true }, layer("x", 0.95, { look: "b", raw: [[6, 80]] }))).to.equal(30);
    // a look stopped with an exit fade while another plays: it keeps the channel to the end of that fade
    expect(read(layer("a", 1, { raw: [[5, 30]] }), { ...layer("b", 0.05, { raw: [[5, 20]] }), queued: true })).to.equal(20);
    // … but one stopped before its mid-fade never held it: the playing one keeps it
    expect(read(layer("a", 1, { raw: [[5, 30]] }), { ...layer("b", 0.1, { raw: [[5, 20]] }), queued: true, leftFrom: 0.2 })).to.equal(30);
    expect(read(layer("a", 1, { raw: [[5, 30]] }), { ...layer("b", 0.1, { raw: [[5, 20]] }), queued: true, leftFrom: 0.6 })).to.equal(20);
    // a look leaving that was launched before a playing one: the playing one keeps it
    expect(read({ ...layer("a", 0.95, { raw: [[5, 30]] }), queued: true }, layer("b", 1, { raw: [[5, 20]] }))).to.equal(20);
    // a look entering alone has nothing to switch from: at once
    expect(read(layer("b", 0.05, { raw: [[5, 20]] }))).to.equal(20);
    // two looks entering, both under half: the first launched keeps it until the later one weighs half, even when the
    // later one enters faster and already weighs more
    expect(read(layer("a", 0.3, { raw: [[5, 30]] }), layer("b", 0.1, { raw: [[5, 20]] }))).to.equal(30);
    expect(read(layer("a", 0.3, { raw: [[5, 30]] }), layer("b", 0.3, { raw: [[5, 20]] }))).to.equal(30);
    expect(read(layer("a", 0.15, { raw: [[5, 30]] }), layer("b", 0.4, { raw: [[5, 20]] }))).to.equal(30);
    expect(read(layer("a", 0.15, { raw: [[5, 30]] }), layer("b", 0.5, { raw: [[5, 20]] }))).to.equal(20);
  });

  it("glides another ticked channel from one value to the other and holds it while a look leaves alone", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, [...LIGHT, "Program"]);
    expect(composeTracks(r, t, [layer("x:b", 0.5, { raw: [[2, 100]] }), layer("x:b", 0.5, { raw: [[2, 200]] })], opts).get(2)).to.be.closeTo(150, 1e-9);
    expect(composeTracks(r, t, [layer("exit:a", 0.2, { raw: [[2, 100]] })], opts).get(2)).to.be.closeTo(100, 1e-9);
  });

  it("glides a ticked machine channel to the last launch even in highest merge", () => {
    const r = resolved(venue(), "bar");
    const read = (weight: number) => composeTracks(r, tracks(r, ["Program"]), [
      layer("first", 1, { raw: [[2, 200]] }),
      layer("last", weight, { raw: [[2, 100]] }),
    ], { ...opts, merge: "highest" }).get(2);
    expect([read(0), read(0.5), read(1)]).to.deep.equal([200, 150, 100]);
  });

  it("rests at the show's values without a layer, and never divides by a light of 0", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, LIGHT);
    const none = composeTracks(r, t, [], opts);
    expect([none.get(0), none.get(3)]).to.deep.equal([255, 0]); // the dimmer held (dark under no colour), no colour
    const zero = composeTracks(r, t, [layer("look:a", 0, { colors: [RED] })], opts);
    expect([zero.get(0), zero.get(3)]).to.deep.equal([0, 0]);
  });

  it("applies the fixture's intensity on the dimmer, and the groups' level of a look on its own light", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, LIGHT);
    expect(composeTracks(r, t, [layer("look:a", 1, { colors: [RED] })], { ...opts, intensity: 0.5 }).get(0)).to.be.closeTo(127.5, 1e-9);
    // a painting look its group doses at 50 % keeps that level through its fade, on its colours (the dimmer is shared):
    // its light is half of its weight
    const light = [0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
    const half = composeTracks(r, t, [layer("look:a", 0.5, { colors: [RED], level: light.map((o) => [o, 0.5]) })], opts);
    expect(half.get(0)).to.be.closeTo(127.5, 1e-9);
    expect(half.get(3)).to.be.closeTo(127.5, 1e-9);
    // a channel fader linked to that group holds R1 (its DCA doses R1 afterwards, the look gets 1 there): R1 at full,
    // the others at half
    const WHITE = [-1, { red: 1, green: 1, blue: 1 }] as [number, Record<string, number>];
    const fader = composeTracks(r, t, [layer("look:a", 1, { colors: [WHITE], level: light.map((o) => [o, o === 3 ? 1 : 0.5]) })], opts);
    expect([fader.get(0), fader.get(3), fader.get(4)]).to.deep.equal([255, 255, 127.5]);
    // a look lighting it by its raw dimmer only has that dimmer dosed
    expect(composeTracks(r, t, [layer("look:a", 1, { raw: [[0, 200]], level: light.map((o) => [o, 0.5]) })], opts).get(0)).to.equal(100);
  });

  it("holds an unchecked mode channel until its sole writer leaves the queue", () => {
    const r = resolved(venue(), "bar");
    const t = tracks(r, LIGHT);
    const at = (w: number, aWrites: boolean) =>
      composeTracks(r, t, [layer("x:b", 1 - w, { look: "a", colors: [RED], ...(aWrites ? { raw: [[2, 200]] as [number, number][] } : {}) }), layer("x:b", w, { look: "b", colors: [BLUE], ...(aWrites ? {} : { raw: [[2, 200]] as [number, number][] }) })], opts).get(2);
    expect([at(0.1, true), at(0.4, true), at(0.6, true), at(0.9, true)]).to.deep.equal([200, 200, 200, 200]);
    expect([at(0.1, false), at(0.4, false), at(0.6, false), at(0.9, false)]).to.deep.equal([200, 200, 200, 200]);
    // a look that leaves alone still holds it to the end
    expect(composeTracks(r, t, [layer("exit:a", 0.05, { colors: [RED], raw: [[2, 200]] })], opts).get(2)).to.equal(200);
  });

  it("writes no pan/tilt offset, coarse or fine, even raw or ticked", () => {
    const r = resolved(venue(), "spot");
    const out = composeTracks(r, tracks(r, ["Pan", "Tilt", "Dimmer"]), [layer("look:a", 0.5, { colors: [RED], raw: [[0, 10], [1, 20], [2, 30], [3, 40]] })], opts);
    for (const o of [0, 1, 2, 3]) expect(out.has(o), `offset ${o}`).to.equal(false);
  });

  it("takes the wheel's slot and « au noir » factor from its frame, ticked or not", () => {
    const r = resolved(venue(), "lamp");
    const wheel = { pick: { slot: r.wheel!.slots[1]!, value: 15, gap: 0 }, asked: "#ff0000", dim: 0.5, changedAt: undefined } as WheelFrame;
    for (const fade of [["Dimmer"], ["Dimmer", "Color Wheel"]]) {
      const out = composeTracks(r, tracks(r, fade), [layer("look:a", 0.5, { colors: [RED] })], { ...opts, wheel });
      expect(out.get(2)).to.equal(15);
      expect(out.get(3)).to.be.closeTo(255 * 0.5 * 0.5, 1e-9);
    }
  });

  it("glides a ticked 16-bit channel as one value: 0x00FF to 0x0100 never passes by 0x0180", () => {
    const r = resolved(venue(), "zoom");
    const t = tracks(r, ["Dimmer", "Zoom"]);
    expect([...t.fade]).to.deep.equal([0, 1, 2]);
    for (let w = 0; w <= 1.0001; w += 0.05) {
      const out = composeTracks(r, t, [layer("x:b", 1 - w, { raw: [[1, 0x00], [2, 0xff]] }), layer("x:b", w, { raw: [[1, 0x01], [2, 0x00]] })], opts);
      const v16 = out.get(1)! * 256 + out.get(2)!;
      expect(v16, `at ${w.toFixed(2)}`).to.be.within(0x00ff, 0x0100);
    }
    // unticked, the pair jumps together, the fine channel with its coarse one
    const jump = composeTracks(r, tracks(r, ["Dimmer"]), [layer("x:b", 0.4, { raw: [[1, 0x00], [2, 0xff]] }), layer("x:b", 0.6, { raw: [[1, 0x01], [2, 0x00]] })], opts);
    expect([jump.get(1), jump.get(2)]).to.deep.equal([1, 0]);
  });

  it("lays sheets over each other (« last ») and keeps the highest (« highest »)", () => {
    const c = (sheet: string, weight: number, value: number, order: number) => ({ sheet, weight, value, order });
    expect(overSheets([c("a", 1, 100, 0), c("b", 0.5, 200, 1)], "last", 0)).to.deep.equal({ value: 150, opacity: 1 });
    expect(overSheets([c("a", 1, 200, 0), c("b", 0.5, 100, 1)], "highest", 0).value).to.equal(200);
    expect(dominantLayer([c("a", 1, 1, 0), c("b", 0, 2, 1)], "last")!.value).to.equal(2);
    expect(dominantLayer([c("a", 1, 1, 0), c("b", 0, 2, 1)], "highest")!.value).to.equal(1);
  });
});
