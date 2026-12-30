import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { LiveSnapshotSchema } from "../../../src/plugins/light/data/live-snapshot.js";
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

  /** A playback fader dosing `a`, moved to `level`. */
  const fader = (level: number, caller = {}) => {
    t.show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level }, presets: { included: ["a"] } });
    t.show.syncPlayback("fader", caller);
  };
  const climb = (then: LookInput["then"] = { look: "b", after: { seconds: 1 } }) => {
    t.solid("b");
    t.sequence("a", { then });
  };

  it("leaves a look a playback fader holds where it is, even pinned by hand too, and hands over once the fader lets go", () => {
    const { show, play } = t;
    climb();
    fader(1);
    show.go("a");
    play(3);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    fader(0.5); // nudged: nothing starts beside it
    expect(show.activeLooks()).to.deep.equal(["a"]);
    fader(0);
    play(0.2); // already due: at once
    expect(show.activeLooks()).to.deep.equal(["b"]);
    fader(1); // and up again, the fader starts its own look, which stays
    play(3);
    expect(show.activeLooks().sort()).to.deep.equal(["a", "b"]);
  });

  it("starts and ends with its fader a look that has a hand-over, without handing over", () => {
    const { show, play } = t;
    climb();
    fader(1);
    play(3);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    fader(0);
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
  });

  it("stops, with the look that began the chain, the one that took its place", () => {
    const { show, sequence, solid, play } = t;
    solid("c");
    sequence("b", { then: { look: "c", after: { seconds: 1 } } });
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.go("a");
    play(2.5);
    expect(show.activeLooks()).to.deep.equal(["c"]);
    expect(show.release("b")).to.equal(true); // any look of the chain it went through
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
    show.go("a");
    play(2.5);
    expect(show.release("a")).to.equal(true);
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
  });

  it("stops the successor too when the first look was started again meanwhile", () => {
    const { show, play } = t;
    climb();
    show.go("a");
    play(2);
    show.go("a");
    expect(show.release("a")).to.equal(true);
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
  });

  it("hands over as a hand a look launched automatically then by hand", () => {
    const { show, solid, play } = t;
    climb();
    solid("b", { manualOnly: true });
    show.go("a", { auto: true });
    show.go("a", { origin: "ui" });
    play(2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("keeps the automatic restriction in the live file read after a crash", () => {
    const { show, solid, play } = t;
    climb({ look: "b", after: { seconds: 5 } });
    show.go("a", { auto: true });
    play(1);
    const wire = LiveSnapshotSchema.parse(JSON.parse(JSON.stringify({ at: 0, show: "s", ...show.captureRoots() })));
    show.stopAll();
    solid("b", { manualOnly: true });
    show.restoreRoots(wire, { origin: "system" });
    play(7);
    expect(show.activeLooks()).to.deep.equal(["a"]);
  });

  it("does not stop, for an earlier look of the chain, a look asked for by itself before or since", () => {
    const { show, play } = t;
    climb();
    show.go("b");
    show.go("a");
    play(2);
    expect(show.release("a")).to.equal(false);
    expect(show.activeLooks()).to.deep.equal(["b"]);
    show.stop("b");
    play(2);
    show.go("a");
    play(2);
    show.go("b"); // taken over by hand
    expect(show.release("a")).to.equal(false);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("keeps the look that hands over when the next one holds it as a sub-look", () => {
    const { show, sequence, solid, play } = t;
    solid("b", { subLooks: [{ look: "a" }] });
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.go("a");
    play(3);
    expect(show.activeLooks().sort()).to.deep.equal(["a", "b"]);
    expect(show.release("a")).to.equal(true); // the button that began it: the successor goes, and its sub-look with it
    play(2);
    expect(show.activeLooks()).to.deep.equal([]);
  });

  it("leaves alone a look that names itself (a file written by hand)", () => {
    const { show, sequence, play } = t;
    sequence("a");
    show.looks.put({ ...show.looks.get("a")!, then: { look: "a", after: { seconds: 1 } } });
    show.go("a");
    play(3);
    expect(show.activeLooks()).to.deep.equal(["a"]);
  });

  it("recalls a look launched automatically with that restriction, so it never hands over to a manual-only one", () => {
    const { show, solid, play } = t;
    climb({ look: "b", after: { seconds: 5 } });
    show.go("a", { auto: true });
    play(1);
    const roots = show.captureRoots();
    show.stopAll();
    solid("b", { manualOnly: true });
    show.restoreRoots(roots, { origin: "ui" });
    play(7);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    expect(show.lastErrors.join(" ")).to.contain("manuel seulement");
  });

  it("hands over by the path of a move: one cycle is the whole tour", () => {
    const { show, look, solid, play } = t;
    solid("b");
    const stop = (pan: number) => ({ axes: { common: { pan, tilt: 0.5 } } });
    look("a", { move: { shape: "fixe", every: { seconds: 1 }, at: { path: { stops: [stop(0.2), stop(0.5), stop(0.8)] } } }, then: { look: "b", after: { cycles: 1 } } });
    show.go("a");
    play(2.8);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    play(0.4);
    expect(show.activeLooks()).to.deep.equal(["b"]);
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

  it("keeps playing when the next look cannot start, says why while it plays, and tries again only after an edit", () => {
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

  it("does not hand over while a fader raised after the launch counts the look", () => {
    const { show, sequence, solid, play } = t;
    solid("b");
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.go("a");
    show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level: 1 }, presets: { included: ["a"] } });
    play(2);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    show.groups.put({ id: "fader", name: "Fader", playback: true, master: { level: 0 }, presets: { included: ["a"] } });
    play(0.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("tries a failed hand-over again when the look is asked for again", () => {
    const { show, sequence, solid, play } = t;
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    show.go("a");
    play(1.5);
    solid("b");
    play(1);
    expect(show.activeLooks()).to.deep.equal(["a"]);
    show.go("a");
    play(0.2);
    expect(show.activeLooks()).to.deep.equal(["b"]);
  });

  it("keeps the cycles already counted when a parent sends the look back to its first step", () => {
    const { show, sequence, solid, play } = t;
    solid("b", { canvas: "two" });
    sequence("a", { then: { look: "b", after: { cycles: 1 } } });
    solid("p", { canvas: "two", subLooks: [{ look: "a", restart: "restart" }] });
    show.go("a");
    play(3);
    show.go("p");
    play(0.5);
    show.stop("p");
    show.go("a");
    play(0.8);
    expect(show.activeLooks()).to.include("b");
  });

  it("says which sub-looks a hand-over left out", () => {
    const { show, sequence, solid, play } = t;
    solid("child", { canvas: "two" });
    solid("b", { subLooks: [{ look: "child" }] });
    sequence("a", { then: { look: "b", after: { seconds: 1 } } });
    const said: string[] = [];
    show.onHandOver = (_from, _to, skipped) => said.push(...skipped.map((s) => s.id));
    show.go("a");
    show.looks.delete("child");
    play(1.2);
    expect(said).to.deep.equal(["child"]);
  });

  it("leaves a repeated Panic undoing to before the first, though the safe look handed over meanwhile", () => {
    const { show, sequence, solid, play } = t;
    solid("service", { canvas: "two" });
    solid("next");
    sequence("safe", { then: { look: "next", after: { seconds: 1 } } });
    show.go("service");
    show.rememberBeforePanic(false);
    show.stop("service");
    show.go("safe");
    show.notePanicDone(false);
    play(1.2);
    show.rememberBeforePanic(false);
    expect(show.takeBeforePanic()?.looks).to.deep.equal(["service"]);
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

    it("names the look of the chain it refuses", () => {
      const { show, sequence, solid } = t;
      solid("b", { canvas: "two" });
      sequence("a", { then: { look: "b", after: { seconds: 1 } } });
      limit(t);
      expect(() => show.go("a", { checkRules: true })).to.throw("« b »");
    });

    it("checks, when it comes, a next look chosen while the first was playing", () => {
      const { show, sequence, solid, play } = t;
      solid("b");
      solid("c", { canvas: "two" });
      sequence("a", { then: { look: "b", after: { seconds: 2 } } });
      limit(t);
      show.go("a", { checkRules: true });
      sequence("a", { then: { look: "c", after: { seconds: 2 } } });
      play(3);
      expect(show.activeLooks()).to.deep.equal(["a"]);
      expect(show.lastErrors.join(" ")).to.contain("Max red");
    });

    it("checks a next look at its turn after a recall, which did not check it", () => {
      const { show, sequence, solid, play } = t;
      solid("b", { canvas: "two" });
      sequence("a", { then: { look: "b", after: { seconds: 1 } } });
      limit(t);
      show.restoreRoots({ looks: ["a"] }, {});
      expect(show.activeLooks()).to.deep.equal(["a"]);
      play(1.2);
      expect(show.activeLooks()).to.deep.equal(["a"]);
      expect(show.lastErrors.join(" ")).to.contain("Max red");
    });

    it("says a look held by faders only when no raised fader holds it any more", () => {
      const { show, solid } = t;
      solid("a");
      const skipped = show.restoreRoots({ looks: ["a"], playbackHolds: { a: { groups: ["gone"], direct: false } } });
      expect(show.activeLooks()).to.deep.equal([]);
      expect(skipped.join(" ")).to.contain("a (");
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
