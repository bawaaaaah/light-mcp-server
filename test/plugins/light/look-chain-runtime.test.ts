import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import type { LookSchema } from "../../../src/plugins/light/show/model.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";

type LookInput = z.input<typeof LookSchema>;
const steps = [16, 32, 48, 64, 80, 96, 112, 128].map((level) => [`#${level.toString(16).padStart(2, "0")}0000`]);

function rig(dir: string) {
  const venue = new Venue(new FolderStore(join(dir, "venue")), [fileURLToPath(new URL("../../fixtures/", import.meta.url))]);
  const clock = { now: 0, beats: 0, bpm: 120 };
  const show = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => clock }, () => clock.now);
  for (const [i, id] of ["one", "two"].entries()) {
    venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 + 3 * i });
    venue.canvases.put({ id, name: id, cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: id, head: -1 }] }] });
  }
  const look = (id: string, patch: Partial<LookInput> = {}) => show.looks.put({ id, name: id, canvas: "one", technique: { kind: "aucune" }, ...patch });
  /** Eight steps of half a second: one cycle is four seconds. */
  const sequence = (id: string, patch: Partial<LookInput> = {}) => look(id, { technique: { kind: "pas", steps }, timing: { every: { seconds: 0.5 } }, ...patch });
  const solid = (id: string, patch: Partial<LookInput> = {}) => look(id, { technique: { kind: "plat", color: "#ff0000" }, ...patch });
  /** Advances the injected clock by `seconds`, in frames of 100 ms (a hand-over needs real frames). */
  const play = (seconds: number) => {
    let last = new Uint8Array(512);
    for (let left = Math.round(seconds * 10); left > 0; left--) {
      clock.now += 100;
      clock.beats += 100 * clock.bpm / 60_000;
      last = new Uint8Array(512);
      show.render([last]);
    }
    return last;
  };
  return { show, venue, look, sequence, solid, play };
}

describe("look hand-over at play time (T59)", () => {
  let dir: string;
  let t: ReturnType<typeof rig>;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "light-look-chain-")); t = rig(dir); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("hands over after the cycles of its steps, not before", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { cycles: 2 } } });
    show.go("a");
    play(7.8);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    play(0.3);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    play(30);
    expect(show.activeLooks()).to.deep.equal(["b"]); // b has no hand-over: it loops
  });

  it("says each hand-over, so the screens read what plays again, and says nothing for a failed one", () => {
    const { show, sequence, solid, play } = t;
    const said: string[] = [];
    show.onHandOver = (from, to) => said.push(`${from}>${to}`);
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    sequence("lost", { then: { look: "missing", after: { seconds: 1 } } });
    show.go("lost");
    play(2);
    expect(said).to.deep.equal([]);
    show.stop("lost");
    show.go("a");
    play(2);
    expect(said).to.deep.equal(["a>b"]);
  });

  it("counts a ping-pong there and back, and half a cycle", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { timing: { every: { seconds: 0.5 }, order: "pingpong" }, then: { look: "b", after: { cycles: 1 } } }); // 2 × 8 − 2 = 14 steps = 7 s
    show.go("a");
    play(6.8);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    play(0.4);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    show.stop("b");
    sequence("c", { then: { look: "b", after: { cycles: 0.5 } } });
    show.go("c");
    play(1.8);
    expect(show.activeLooks()).to.deep.equal(["c"]);
    play(0.4);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("hands over after seconds, and after beats at the tempo", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("secs", { then: { look: "b", after: { seconds: 3 } } });
    show.go("secs");
    play(2.9);
    expect(show.activeLooks()).to.deep.equal(["secs"]);
    play(0.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    show.stop("b");
    sequence("beats", { then: { look: "b", after: { beats: 8 } } }); // 120 bpm: four seconds
    show.go("beats");
    play(3.8);
    expect(show.activeLooks()).to.deep.equal(["beats"]);
    play(0.4);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("counts the cycles of its move when it has no steps", () => {
    const { show, look, solid, play } = t;
    solid("b");
    look("a", { move: { shape: "cercle", every: { seconds: 2 } }, then: { look: "b", after: { cycles: 3 } } });
    show.go("a");
    play(5.8);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    play(0.4);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("takes the place of a look of its exclusive group without a hole in the output", () => {
    const { show, sequence, solid, play } = t;
    solid("b", { timing: { entryFade: 1 } });
    sequence("a", { then: { look: "b", after: { seconds: 2 } } });
    show.groups.put({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    play(2.0);
    for (let i = 0; i < 12; i++) {
      const bytes = play(0.1);
      expect(bytes[0], `frame ${i}`).to.be.greaterThan(0);
    }
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("keeps the look playing, in an exclusive group too, when the next one cannot be built", () => {
    const { show, sequence, solid, play } = t;
    solid("b", { palette: "ghost" });
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.groups.put({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["a", "b"] } });
    show.go("a");
    play(1.5);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    expect(show.lastErrors.join(" ")).to.contain("enchaînement de « a » impossible");
  });

  it("gives the next look to the playback fader that held the look, and lets the fader end it", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    const fader = (level: number) => {
      show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level }, presets: { included: ["a"] } });
      show.syncPlayback("fader");
    };
    fader(1);
    play(1.5);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    fader(1); // the fader touched again does not start the look it dosed over the one that took its place
    expect(show.activeLooks()).to.deep.equal(["b"]);
    fader(0);
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
    fader(1); // and up again, it starts its own look
    expect(show.activeLooks()).to.deep.equal(["a"]);
  });

  it("keeps a look the hand-over reached by hand when the fader that held the first goes down", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level: 1 }, presets: { included: ["a"] } });
    show.syncPlayback("fader");
    show.go("a"); // pinned by hand as well
    play(1.5);
    show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level: 0 }, presets: { included: ["a"] } });
    show.syncPlayback("fader");
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("hands over as a hand when a hand's fader holds the look and an automatic launch pinned it last", () => {
    const { show, sequence, solid, play } = t;
    solid("b", { manualOnly: true });
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level: 1 }, presets: { included: ["a"] } });
    show.syncPlayback("fader", { origin: "ui" });
    show.go("a", { auto: true });
    play(1.5);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("brings back, with a snapshot, the look a fader holds by a hand-over, and the fader still ends it", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    const fader = (level: number) => {
      show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level }, presets: { included: ["a"] } });
      show.syncPlayback("fader");
    };
    fader(1);
    play(1.5);
    const roots = show.captureRoots();
    show.stopAll();
    expect(show.activeLooks()).to.deep.equal([]);
    show.restoreRoots(roots);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    fader(0);
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
  });

  it("does nothing when the look is stopped, or replaced by hand, before the time", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    solid("other");
    sequence("a", { then: { look: "b", after: { seconds: 3 } } });
    show.go("a");
    play(2);
    show.stop("a");
    play(5);
    expect(show.activeLooks()).to.deep.equal([]);
    show.groups.put({ id: "radio", name: "Radio", exclusive: true, members: { looks: ["a", "other"] } });
    show.go("a");
    play(2);
    show.go("other");
    play(5);
    expect(show.activeLooks()).to.deep.equal(["other"]);
  });

  it("restarts the count only after a stop and a new launch", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 4 } } });
    show.go("a");
    play(3);
    show.go("a"); // already playing: nothing restarts
    play(1.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    show.stop("b");
    show.go("a");
    play(3);
    show.stop("a");
    play(2); // long enough for its exit fade to be over
    show.go("a");
    play(3.5);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    play(0.8);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("takes an edited hand-over without restarting the look, and restarts it when its steps change", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 8 } } });
    show.go("a");
    play(6);
    sequence("a", { then: { look: "b", after: { seconds: 10 } } });
    play(3);
    expect(show.activeLooks()).to.deep.equal(["a"]); // 9 s in, due at 10
    play(1.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    show.stop("b");
    sequence("c", { then: { look: "b", after: { seconds: 8 } } });
    show.go("c");
    play(6);
    sequence("c", { timing: { every: { seconds: 0.25 } }, then: { look: "b", after: { seconds: 8 } } }); // a played field: restarts
    play(3);
    expect(show.activeLooks()).to.deep.equal(["c"]);
    play(5.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("goes back and forth between two looks, one hop per frame", () => {
    const { show, sequence, play } = t;
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    sequence("b", { then: { look: "a", after: { seconds: 1 } } });
    show.go("a");
    const seen: string[] = [];
    for (let i = 0; i < 35; i++) { // hops at 1, 2 and 3 s
      play(0.1);
      const [id] = show.activeLooks();
      if (seen.at(-1) !== id) seen.push(id!);
    }
    expect(seen).to.deep.equal(["a", "b", "a", "b"]);
  });

  it("leaves a look already playing where it is, and releases the one that hands over", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 2 } } });
    show.go("b");
    show.go("a");
    play(2.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("keeps playing when the next look cannot start, says why once, and tries again only after an edit", () => {
    const { show, sequence, solid, play } = t;
    solid("b", { manualOnly: true });
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.go("a", { auto: true });
    play(1.5);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    expect(show.lastErrors.join(" ")).to.contain("enchaînement de « a » impossible");
    solid("b"); // the next look is fine now, but the hand-over is not tried again by itself
    play(3);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    sequence("a", { then: { look: "b", after: { seconds: 2 } } }); // its hand-over edited (already due): tried again
    play(0.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("keeps playing when the next look is gone", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.go("a");
    show.looks.delete("b");
    play(2);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    expect(show.lastErrors.join(" ")).to.contain("look inconnu");
  });

  it("ignores the hand-over of a look a parent holds", () => {
    const { show, sequence, solid, play } = t;
    solid("next");
    sequence("child", { then: { look: "next", after: { seconds: 1 } } });
    sequence("parent", { subLooks: [{ look: "child" }] });
    show.go("parent");
    play(3);
    expect(show.activeLooks().sort()).to.deep.equal(["child", "parent"]);
  });

  describe("rules", () => {
    const limit = (rigged: ReturnType<typeof rig>) => rigged.show.rules.put({ id: "max-red", name: "Max red", level: "show", scope: { fixture: "two" }, target: { color: "red" }, max: 100, onViolation: "reject" });

    it("checks the whole chain with the first launch, and refuses it when a next look would be bounded", () => {
      const { show, sequence, solid } = t;
      solid("b", { canvas: "two", then: { look: "c", after: { seconds: 1 } } });
      solid("c", { canvas: "two" });
      sequence("a", { then: { look: "b", after: { seconds: 1 } } });
      limit(t);
      expect(() => show.go("a", { checkRules: true })).to.throw();
      expect(show.activeLooks()).to.deep.equal([]);
    });

    it("does not check the next looks again when they come", () => {
      const { show, sequence, solid, play } = t;
      solid("b", { canvas: "two" });
      sequence("a", { then: { look: "b", after: { seconds: 1 } } });
      show.go("a", { checkRules: true });
      limit(t); // a rule added while a plays
      play(1.2);
      expect(show.activeLooks()).to.deep.equal(["b"]);
    });
  });
});
