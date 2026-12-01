import { expect } from "chai";
import { createAnnouncer, type Timers } from "../web/src/active-function-announcer.js";

/** A clock the test moves by hand: timers fire when it reaches them. */
function clock(): Timers & { advance: (ms: number) => void; pending: () => number } {
  let now = 1000;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimer: (run, ms) => { timers.set(++next, { at: now + ms, run }); return next; },
    clearTimer: (h) => void timers.delete(h as number),
    pending: () => timers.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = end;
    },
  };
}

describe("active function announcer: what a reader hears while a value is dragged", () => {
  it("says the first change at once, and nothing for the same text again", () => {
    const c = clock();
    const said: string[] = [];
    const a = createAnnouncer((s) => said.push(s), 600, c);
    a.push("Gobo 1");
    a.push("Gobo 1");
    expect(said).to.deep.equal(["Gobo 1"]);
    c.advance(5000);
    a.push("Gobo 1");
    expect(said).to.deep.equal(["Gobo 1"]);
  });

  it("holds the changes of an interval back and ends on the latest one, said when the interval is over", () => {
    const c = clock();
    const said: string[] = [];
    const a = createAnnouncer((s) => said.push(s), 600, c);
    a.push("Gobo 1");
    c.advance(100);
    for (const text of ["Gobo 2", "Gobo 3", "Shake"]) { a.push(text); c.advance(50); }
    expect(said).to.deep.equal(["Gobo 1"]); // 250 ms in: still held
    c.advance(349);
    expect(said).to.deep.equal(["Gobo 1"]); // 1 ms short of the interval
    c.advance(1);
    expect(said).to.deep.equal(["Gobo 1", "Shake"]); // the latest, not an older one
    expect(c.pending()).to.equal(0);
  });

  it("says nothing when the value came back to what was last said before the interval ended", () => {
    const c = clock();
    const said: string[] = [];
    const a = createAnnouncer((s) => said.push(s), 600, c);
    a.push("Gobo 1");
    c.advance(100);
    a.push("Gobo 2");
    a.push("Gobo 1");
    c.advance(1000);
    expect(said).to.deep.equal(["Gobo 1"]);
    expect(c.pending()).to.equal(0);
  });

  it("says a change at once when the interval has passed since the last one", () => {
    const c = clock();
    const said: string[] = [];
    const a = createAnnouncer((s) => said.push(s), 600, c);
    a.push("Gobo 1");
    c.advance(600);
    a.push("Gobo 2");
    expect(said).to.deep.equal(["Gobo 1", "Gobo 2"]);
  });

  it("drops what waits when cancelled, and starts again afterwards", () => {
    const c = clock();
    const said: string[] = [];
    const a = createAnnouncer((s) => said.push(s), 600, c);
    a.push("Gobo 1");
    a.push("Gobo 2");
    a.cancel();
    expect(c.pending()).to.equal(0);
    c.advance(2000);
    expect(said).to.deep.equal(["Gobo 1"]);
    a.push("Gobo 2");
    expect(said).to.deep.equal(["Gobo 1", "Gobo 2"]);
  });

  it("says the latest change when flushed, and nothing when none waits or it is what was said", () => {
    const c = clock();
    const said: string[] = [];
    const a = createAnnouncer((s) => said.push(s), 600, c);
    a.flush();
    a.push("Gobo 1");
    c.advance(100);
    a.push("Gobo 2");
    a.push("Gobo 3");
    a.flush();
    expect(said).to.deep.equal(["Gobo 1", "Gobo 3"]);
    expect(c.pending()).to.equal(0);
    c.advance(2000);
    a.flush();
    expect(said).to.deep.equal(["Gobo 1", "Gobo 3"]);
  });
});
