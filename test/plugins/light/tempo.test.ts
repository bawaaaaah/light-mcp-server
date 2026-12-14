import { expect } from "chai";
import { TempoClock } from "../../../src/plugins/light/timing/tempo.js";

/** A tempo clock on a fake time, fed with MIDI clock like Ableton (24 ticks per beat). */
function setup() {
  let now = 0;
  const tempo = new TempoClock(() => now);
  const ticks = (beats: number, bpm = 120) => {
    const interval = 60000 / (bpm * 24);
    for (let i = 0; i < Math.round(beats * 24); i++) {
      now += interval;
      tempo.handleMidi({ type: "clock" });
    }
  };
  const wait = (ms: number) => void (now += ms);
  return { tempo, ticks, wait };
}

describe("tempo clock", () => {
  it("free-runs in manual and tap modes", () => {
    const { tempo, wait } = setup();
    wait(1000);
    expect(tempo.state()).to.deep.include({ beats: 2, position: null, clockMissing: false });
  });

  it("follows the MIDI clock while the DAW plays, with the song position", () => {
    const { tempo, ticks } = setup();
    tempo.setSource("midi");
    tempo.handleMidi({ type: "start" });
    ticks(8);
    const s = tempo.state();
    expect(s.bpm).to.be.closeTo(120, 0.5);
    expect(s.position).to.be.closeTo(8, 1e-6);
    expect(s.beats).to.be.closeTo(8, 0.05);
  });

  it("keeps the looks going when the clock is missing (never frozen), and says so", () => {
    const { tempo, wait } = setup();
    tempo.setSource("midi");
    const before = tempo.state().beats;
    wait(2000);
    const s = tempo.state();
    expect(s.clockMissing).to.equal(true);
    expect(s.beats - before).to.be.closeTo(4, 1e-6); // free-runs at the manual tempo (120)
    expect(s.position).to.equal(null);
  });

  it("free-runs at the last received tempo when the DAW stops, then follows again without jumping", () => {
    const { tempo, ticks, wait } = setup();
    tempo.setSource("midi");
    tempo.handleMidi({ type: "start" });
    ticks(8, 100);
    const atStop = tempo.state().beats;
    tempo.handleMidi({ type: "stop" });
    wait(3000); // between two songs: no clock at all
    const between = tempo.state();
    expect(between.beats - atStop).to.be.closeTo(5, 0.1); // 3 s at the last tempo (100 BPM)
    expect(between.position).to.equal(null);
    tempo.handleMidi({ type: "songposition", sixteenths: 0 }); // next song from the start of the arrangement
    tempo.handleMidi({ type: "start" });
    ticks(1, 100);
    const after = tempo.state();
    expect(after.position).to.be.closeTo(1, 1e-6);
    expect(after.beats).to.be.at.least(between.beats); // the engine never goes back
    expect(after.beats - between.beats).to.be.closeTo(1, 0.1);
  });

  it("ignores a scrub backwards for the looks, not for the song position", () => {
    const { tempo, ticks } = setup();
    tempo.setSource("midi");
    tempo.handleMidi({ type: "start" });
    ticks(64);
    const before = tempo.state().beats;
    tempo.handleMidi({ type: "songposition", sixteenths: 16 }); // jump back to beat 4 while playing
    ticks(1);
    const s = tempo.state();
    expect(s.position).to.be.closeTo(5, 1e-6);
    expect(s.beats - before).to.be.closeTo(1, 0.05); // looks keep their pace
  });

  it("follows the tempo heard by a microphone, and catches its beats up without a jump", () => {
    const { tempo, wait } = setup();
    wait(1100); // 2.2 beats at 120
    // the music plays 100 BPM; one of its beats fell 150 ms ago (a quarter of a beat at 100)
    tempo.follow(100, 150);
    const start = tempo.state();
    expect(start).to.deep.include({ bpm: 100, source: "audio" });
    // never backward, never a jump: sampled every 10 ms through the catch-up
    let last = start.beats;
    for (let i = 0; i < 200; i++) {
      wait(10);
      const b = tempo.state().beats;
      expect(b).to.be.greaterThan(last);
      expect(b - last).to.be.lessThan(0.03); // 10 ms at 100 BPM is 0.017 beat, a little faster at most
      last = b;
    }
    // two beats later the count is whole on the music's beats: 150 ms + 2 s after a beat is 3.58 beats
    wait(400); // 2.55 s after the heard beat: 4.25 beats
    expect(tempo.state().beats % 1).to.be.closeTo(0.25, 0.01);
  });

  it("leaves the audio tempo for a manual one", () => {
    const { tempo } = setup();
    tempo.follow(90);
    tempo.setSource("manual");
    expect(tempo.state()).to.deep.include({ bpm: 90, source: "manual" });
  });

  /** Ticks at 169 BPM on their due times, those of `blockedMs` handled together once it ends. */
  function stalled(blockedMs: number) {
    let now = 0;
    const tempo = new TempoClock(() => now);
    tempo.setSource("midi");
    tempo.handleMidi({ type: "start" });
    const interval = 60000 / (169 * 24);
    const from = 100 * interval;
    const seen: number[] = [];
    let free = 0;
    for (let i = 0; i < 300; i++) {
      const due = i * interval;
      now = Math.max(due >= from && due < from + blockedMs ? from + blockedMs : due, free);
      free = now + 0.05;
      tempo.handleMidi({ type: "clock" });
      if (i >= 48) seen.push(tempo.state().bpm);
    }
    return seen;
  }

  it("keeps the tempo through late ticks handled in one batch", () => {
    for (const blockedMs of [30, 60, 100, 200, 300, 450]) {
      const seen = stalled(blockedMs);
      expect(Math.min(...seen), `${blockedMs} ms`).to.be.greaterThan(167);
      expect(Math.max(...seen), `${blockedMs} ms`).to.be.lessThan(171);
    }
  });

  it("never reads an impossible tempo after a stall long enough to lose the clock", () => {
    for (const blockedMs of [600, 1500, 3000]) {
      const seen = stalled(blockedMs);
      expect(Math.min(...seen), `${blockedMs} ms`).to.be.greaterThan(150);
      expect(Math.max(...seen), `${blockedMs} ms`).to.be.lessThan(200);
    }
  });

  it("follows a tempo change within a few beats", () => {
    const { tempo, ticks } = setup();
    tempo.setSource("midi");
    ticks(4, 120);
    ticks(4, 140);
    expect(tempo.state().bpm).to.be.closeTo(140, 0.5);
  });

  it("never moves the count back while the clock ticks without a transport", () => {
    const { tempo, wait } = setup();
    tempo.setSource("midi");
    wait(600_000);
    let last = tempo.state().beats;
    for (let i = 0; i < 200; i++) {
      wait(i % 2 ? 19 : 23); // jitter, no Start: free-run at the measured tempo
      tempo.handleMidi({ type: "clock" });
      const beats = tempo.state().beats;
      expect(beats - last).to.be.within(0, 0.1);
      last = beats;
    }
  });

  it("counts the ticks when the clock runs without a Start (the server joins a DAW already playing)", () => {
    const { tempo, ticks } = setup();
    tempo.setSource("midi");
    ticks(1);
    const from = tempo.state().beats;
    for (let beat = 0; beat < 8; beat++) {
      ticks(1, beat % 2 ? 118 : 122);
      tempo.state();
    }
    expect(tempo.state().beats - from).to.be.closeTo(8, 1e-6);
    expect(tempo.state().position).to.equal(null);
  });

  it("lets a Start or a Continue take over from a device that only ticks, or one just stopped", () => {
    let now = 0;
    const tempo = new TempoClock(() => now);
    tempo.setSource("midi");
    const run = (input: string, ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        now += 60000 / (120 * 24);
        tempo.handleMidi({ type: "clock" }, input);
      }
    };
    run("synth", 48);
    tempo.handleMidi({ type: "songposition", sixteenths: 64 }, "daw");
    tempo.handleMidi({ type: "continue" }, "daw");
    run("daw", 24);
    expect(tempo.state().position).to.be.closeTo(17, 1e-6);
    tempo.handleMidi({ type: "stop" }, "daw");
    now += 300;
    tempo.handleMidi({ type: "start" }, "other");
    run("other", 24);
    expect(tempo.state().position).to.be.closeTo(1, 1e-6);
  });

  it("stays steady when every beat holds a stall", () => {
    let now = 0;
    const tempo = new TempoClock(() => now); // 120 until something is read: the clock is at 140
    tempo.setSource("midi");
    const interval = 60000 / (140 * 24);
    const seen: number[] = [];
    let free = 0;
    for (let i = 0; i < 24 * 24; i++) {
      const due = i * interval;
      const from = (Math.floor(i / 24) * 24 + 6) * interval;
      now = Math.max(due >= from && due < from + 150 ? from + 150 : due, free);
      free = now + 0.05;
      tempo.handleMidi({ type: "clock" });
      if (i >= 8 * 24) seen.push(tempo.state().bpm);
    }
    expect(Math.min(...seen)).to.be.greaterThan(135);
    expect(Math.max(...seen)).to.be.lessThan(145);
  });

  it("follows one clock only when two inputs send it", () => {
    let now = 0;
    const tempo = new TempoClock(() => now);
    tempo.setSource("midi");
    tempo.handleMidi({ type: "start" }, "a");
    for (let i = 0; i < 96; i++) {
      now += 60000 / (120 * 24);
      tempo.handleMidi({ type: "clock" }, "a");
      tempo.handleMidi({ type: "clock" }, "b");
    }
    const s = tempo.state();
    expect(s.bpm).to.be.closeTo(120, 0.5);
    expect(s.position).to.be.closeTo(4, 1e-6);
  });

  it("takes the transport from the input whose clock it follows, another one's only once it is silent", () => {
    let now = 0;
    const tempo = new TempoClock(() => now);
    tempo.setSource("midi");
    tempo.handleMidi({ type: "start" }, "a");
    for (let i = 0; i < 48; i++) {
      now += 60000 / (120 * 24);
      tempo.handleMidi({ type: "clock" }, "a");
    }
    tempo.handleMidi({ type: "songposition", sixteenths: 64 }, "b");
    tempo.handleMidi({ type: "stop" }, "b");
    expect(tempo.state()).to.include({ running: true });
    expect(tempo.state().position).to.be.closeTo(2, 1e-6);
    now += 600; // "a" is gone: "b" takes over
    tempo.handleMidi({ type: "start" }, "b");
    tempo.handleMidi({ type: "clock" }, "b");
    expect(tempo.state().position).to.be.closeTo(1 / 24, 1e-6);
  });

  it("says when a MIDI clock arrives even while it is not followed (Ableton plays, a tempo was set by hand)", () => {
    const { tempo, ticks } = setup();
    tempo.setBpm(90);
    expect(tempo.state()).to.deep.include({ source: "manual", clock: false });
    ticks(2);
    expect(tempo.state()).to.deep.include({ source: "manual", clock: true, bpm: 90 }); // seen, not followed
  });

  it("peek reads the MIDI clock as state does, moving nothing (a preview reads it, look.frames)", () => {
    // two clocks fed alike, at a manual 90 BPM under a 120 BPM MIDI clock: one is only peeked at while it plays
    const [a, b] = [setup(), setup()];
    for (const c of [a, b]) {
      c.tempo.setBpm(90);
      c.tempo.setSource("midi");
      c.tempo.handleMidi({ type: "start" });
    }
    a.ticks(4);
    b.ticks(4);
    const peeked = a.tempo.peek();
    expect(peeked.bpm).to.be.closeTo(120, 0.5);
    expect(peeked.beats).to.be.closeTo(b.tempo.peek().beats, 1e-9);
    // the clock goes missing: the peeked one free-runs as the other, at the manual tempo it never followed
    a.wait(2000);
    b.wait(2000);
    const [sa, sb] = [a.tempo.state(), b.tempo.state()];
    expect(sa.bpm).to.equal(sb.bpm);
    expect(sa.bpm).to.equal(90);
    expect(sa.beats).to.be.closeTo(sb.beats, 1e-9);
  });
});

describe("tap tempo bounds", () => {
  for (const gap of [0, 10, 149]) {
    it(`ignores taps ${gap} ms apart (past 400 BPM): the tempo and its source stay`, () => {
      const { tempo, wait } = setup();
      tempo.tap();
      wait(gap);
      expect(tempo.tap()).to.equal(null);
      expect(tempo.state()).to.deep.include({ bpm: 120, source: "manual" });
    });
  }

  it("does not count a refused tap: the next one is timed from the taps before it", () => {
    const { tempo, wait } = setup();
    tempo.tap();
    wait(10);
    tempo.tap();
    wait(490);
    expect(tempo.tap()).to.equal(120);
  });

  it("takes taps 150 ms apart: 400 BPM, the limit", () => {
    const { tempo, wait } = setup();
    tempo.tap();
    wait(150);
    expect(tempo.tap()).to.equal(400);
  });
});

describe("tap tempo with its bounds lifted", () => {
  function unbounded() {
    let now = 0;
    let lifted = true;
    const tempo = new TempoClock(() => now, () => lifted);
    const wait = (ms: number) => void (now += ms);
    const tapAfter = (ms: number) => (wait(ms), tempo.tap());
    return { tempo, wait, tapAfter, lift: (on: boolean) => void (lifted = on) };
  }

  it("takes taps past 400 and under 20 BPM", () => {
    const fast = unbounded();
    fast.tempo.tap();
    expect(fast.tapAfter(100)).to.equal(600);
    const slow = unbounded();
    slow.tempo.tap();
    expect(slow.tapAfter(5000)).to.equal(12);
    expect(slow.tapAfter(5000)).to.equal(12);
    expect(slow.tapAfter(5000)).to.equal(12);
  });

  it("stops at 10..1000 BPM: never an infinite, null or negative tempo, the count staying finite", () => {
    const { tempo, tapAfter } = unbounded();
    tempo.tap();
    for (const gap of [0, 1, 58]) expect(tapAfter(gap)).to.equal(null);
    expect(tempo.state()).to.deep.include({ bpm: 120, source: "manual" });
    const edge = unbounded();
    edge.tempo.tap();
    expect(edge.tapAfter(60)).to.equal(1000);
    const slowest = unbounded();
    slowest.tempo.tap();
    expect(slowest.tapAfter(6000)).to.equal(10);
    const late = unbounded();
    late.tempo.tap();
    expect(late.tapAfter(6001)).to.equal(null); // a new series
    expect(late.tapAfter(500)).to.equal(120);
    for (const t of [tempo, edge.tempo, late.tempo]) expect(Number.isFinite(t.state().beats)).to.equal(true);
  });

  it("starts a new series after a pause of twice the taps' own spacing, two seconds at least", () => {
    const { tempo, tapAfter } = unbounded();
    tempo.tap();
    tapAfter(500);
    expect(tapAfter(2001)).to.equal(null);
    expect(tapAfter(500)).to.equal(120);
  });

  it("goes back to 20..400 as soon as it is set again, the tempo left as it is", () => {
    const { tempo, tapAfter, lift } = unbounded();
    tempo.tap();
    tapAfter(100);
    lift(false);
    expect(tapAfter(100)).to.equal(null);
    expect(tempo.state().bpm).to.equal(600);
  });

  it("lifts the tap only: a tempo set or followed keeps to 20..400", () => {
    const { tempo } = unbounded();
    for (const bpm of [19, 401]) {
      expect(() => tempo.setBpm(bpm)).to.throw(RangeError);
      expect(() => tempo.follow(bpm)).to.throw(RangeError);
    }
  });
});
