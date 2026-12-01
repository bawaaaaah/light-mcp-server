import { expect } from "chai";
import { AUTOSCROLL_TUNING, boundChain, chooseScroll, createAnchorLocks, createDragFollower, replayTarget, shownView, createEdgeAutoscroller, edgeSpeed, edgeZone, type ScrollArea } from "../web/src/edge-autoscroll.js";

const MAX = AUTOSCROLL_TUNING.maxSpeed;

describe("edge autoscroll: the speed near an edge", () => {
  // an area shown from 0 to 800 px: 64 px zones at both ends
  it("is zero outside the zones", () => {
    expect(edgeSpeed(400, 0, 800, MAX)).to.equal(0);
    expect(edgeSpeed(64, 0, 800, MAX)).to.equal(0); // the zone's own border: not in it yet
    expect(edgeSpeed(800 - 64, 0, 800, MAX)).to.equal(0);
  });

  it("grows, quadratically, as the pointer nears the edge (signed: up is negative)", () => {
    const at = [60, 48, 32, 16, 4].map((gap) => edgeSpeed(800 - gap, 0, 800, MAX));
    for (let i = 1; i < at.length; i++) expect(at[i]!).to.be.greaterThan(at[i - 1]!);
    expect(edgeSpeed(800 - 32, 0, 800, MAX)).to.be.closeTo(MAX / 4, 1e-9); // half way in: a quarter of the top speed
    expect(edgeSpeed(32, 0, 800, MAX)).to.be.closeTo(-MAX / 4, 1e-9);
    expect(edgeSpeed(800 - 60, 0, 800, MAX)).to.be.lessThan(MAX / 100); // slow on entering
  });

  it("reaches the top speed on the edge and beyond it, never more", () => {
    expect(edgeSpeed(800, 0, 800, MAX)).to.equal(MAX);
    expect(edgeSpeed(900, 0, 800, MAX)).to.equal(MAX);
    expect(edgeSpeed(0, 0, 800, MAX)).to.equal(-MAX);
    expect(edgeSpeed(-50, 0, 800, MAX)).to.equal(-MAX);
    expect(edgeSpeed(800, 0, 800, AUTOSCROLL_TUNING.reducedMaxSpeed)).to.equal(AUTOSCROLL_TUNING.reducedMaxSpeed);
  });

  it("keeps the zones apart on a small area: a share of its length", () => {
    expect(edgeZone(800)).to.equal(64);
    expect(edgeZone(200)).to.equal(40);
    expect(edgeSpeed(100, 0, 200, MAX)).to.equal(0); // the middle of a small area never scrolls
    expect(edgeSpeed(200, 0, 200, MAX)).to.equal(MAX);
  });
});

const area = (top: number, bottom: number, room: { before: number; after: number } | null, x: { before: number; after: number } | null = null): ScrollArea => ({ view: { left: 0, top, right: 1000, bottom }, x, y: room });

describe("edge autoscroll: which area scrolls", () => {
  it("the nearest one whose zone the pointer is in, with room that way", () => {
    const areas = [area(100, 500, { before: 0, after: 300 }), area(0, 800, { before: 0, after: 2000 })];
    expect(chooseScroll(areas, "y", 50, 495, MAX)?.area).to.equal(0); // near the list's bottom
    expect(chooseScroll(areas, "y", 50, 300, MAX)).to.equal(null); // in the middle of both
    // in the zones of both (a list ending near the window's bottom): the list first
    expect(chooseScroll([area(100, 795, { before: 0, after: 300 }), area(0, 800, { before: 0, after: 2000 })], "y", 50, 790, MAX)?.area).to.equal(0);
  });

  it("an inner area against its stop hands over to the next one, and none at all stops", () => {
    const list = area(100, 795, { before: 300, after: 0 }); // at its bottom
    expect(chooseScroll([list, area(0, 800, { before: 0, after: 2000 })], "y", 50, 790, MAX)?.area).to.equal(1);
    expect(chooseScroll([list, area(0, 800, { before: 2000, after: 0 })], "y", 50, 790, MAX)).to.equal(null);
    expect(chooseScroll([area(0, 800, null)], "y", 50, 790, MAX)).to.equal(null); // overflow hidden that way
  });

  it("an area does not scroll for a pointer beside it", () => {
    const narrow: ScrollArea = { view: { left: 200, top: 0, right: 400, bottom: 800 }, x: null, y: { before: 0, after: 500 } };
    expect(chooseScroll([narrow], "y", 600, 790, MAX)).to.equal(null);
    expect(chooseScroll([narrow], "y", 300, 790, MAX)?.area).to.equal(0);
  });
});

describe("edge autoscroll: the chain of areas", () => {
  const link = (el: string, x: boolean, y: boolean, boundX = false, boundY = false) => ({ el, x, y, boundX, boundY });
  it("nearest first, then the page", () => {
    expect(boundChain([link("strip", false, true), link("grid", true, false)], "page")).to.deep.equal([
      { el: "strip", x: false, y: true },
      { el: "grid", x: true, y: false },
      { el: "page", x: true, y: true },
    ]);
  });

  it("stops at a boundary along that axis only: the page behind a dialog never scrolls that way", () => {
    expect(boundChain([link("strip", false, true), link("backdrop", true, true, true, true), link("main", false, true)], "page")).to.deep.equal([
      { el: "strip", x: false, y: true },
      { el: "backdrop", x: true, y: true },
    ]);
    // a boundary sideways (a strip of steps): the page still scrolls up and down
    expect(boundChain([link("steps", true, false, true, false)], "page")).to.deep.equal([
      { el: "steps", x: true, y: false },
      { el: "page", x: false, y: true },
    ]);
  });
});

/** A clock and a frame queue run by hand; one page of `height` px shown 800 px high. */
function rig(opts: { frameMs: number; room?: number; armed?: boolean; start?: number }) {
  let t = 0;
  let pending: (() => void) | null = null;
  let scrollTop = opts.start ?? 0;
  const total = opts.room ?? 100_000;
  const scrolledAt: { x: number; y: number }[] = [];
  const loop = createEdgeAutoscroller<number>({
    now: () => t,
    frame: (fn) => ((pending = fn), 1),
    cancelFrame: () => (pending = null),
    areas: () => [area(0, 800, { before: scrollTop, after: total - scrollTop })],
    scroll: (_i, _dx, dy) => (scrollTop = Math.max(0, Math.min(total, scrollTop + dy))),
    scrolled: (x, y) => scrolledAt.push({ x, y }),
    maxSpeed: () => MAX,
  }, AUTOSCROLL_TUNING, { armed: opts.armed });
  return {
    loop,
    scrolledAt,
    get scrollTop() {
      return scrollTop;
    },
    get pending() {
      return pending !== null;
    },
    /** Runs frames for `ms` of time, one every `frameMs`. */
    run(ms: number) {
      for (let elapsed = 0; elapsed < ms && pending; elapsed += opts.frameMs) {
        t += opts.frameMs;
        const fn = pending;
        pending = null;
        fn();
      }
    },
  };
}

describe("edge autoscroll: the loop", () => {
  const holdAtEdge = (r: ReturnType<typeof rig>) => {
    r.loop.point(500, 400);
    r.loop.point(500, 800); // on the bottom edge: top speed
  };

  it("scrolls the same distance per second whatever the frame rate", () => {
    const slow = rig({ frameMs: 1000 / 30 });
    const fast = rig({ frameMs: 1000 / 144 });
    holdAtEdge(slow);
    holdAtEdge(fast);
    slow.run(1000);
    fast.run(1000);
    expect(slow.scrollTop).to.be.closeTo(MAX, MAX * 0.03);
    expect(fast.scrollTop).to.be.closeTo(MAX, MAX * 0.03);
  });

  it("carries the fractions of a pixel: a slow speed at the zone's entry still moves", () => {
    const r = rig({ frameMs: 1000 / 120 });
    r.loop.point(500, 400);
    r.loop.point(500, 800 - 56); // speed (8/64)² × 1400 ≈ 21.9 px/s: 0.18 px per frame
    r.run(1000);
    expect(r.scrollTop).to.be.within(20, 23);
  });

  it("a frame after a long pause scrolls no more than the longest frame allowed", () => {
    const r = rig({ frameMs: 1000 });
    holdAtEdge(r);
    r.run(1000);
    expect(r.scrollTop).to.equal(Math.trunc((MAX * AUTOSCROLL_TUNING.maxFrameMs) / 1000));
  });

  it("places the dragged element again after each scroll, at the still pointer", () => {
    const r = rig({ frameMs: 16 });
    holdAtEdge(r);
    r.run(100);
    expect(r.scrolledAt.length).to.be.greaterThan(3);
    expect(r.scrolledAt.every((p) => p.x === 500 && p.y === 800)).to.equal(true);
  });

  it("stops against the stop: no more frames, nothing more scrolled", () => {
    const r = rig({ frameMs: 16, room: 300 });
    holdAtEdge(r);
    r.run(2000);
    expect(r.scrollTop).to.equal(300);
    expect(r.pending).to.equal(false);
    expect(r.loop.running()).to.equal(false);
  });

  it("stops out of the zone, and starts again when the pointer comes back", () => {
    const r = rig({ frameMs: 16 });
    holdAtEdge(r);
    r.run(100);
    const at = r.scrollTop;
    r.loop.point(500, 400);
    r.run(100);
    expect(r.loop.running()).to.equal(false);
    expect(r.scrollTop - at).to.be.lessThan(30); // at most the frame that saw the pointer leave
    const left = r.scrollTop;
    r.loop.point(500, 800);
    r.run(100);
    expect(r.scrollTop).to.be.greaterThan(left);
  });

  it("stops when the drag ends", () => {
    const r = rig({ frameMs: 16 });
    holdAtEdge(r);
    r.run(50);
    r.loop.stop();
    const at = r.scrollTop;
    r.run(500);
    expect(r.scrollTop).to.equal(at);
    expect(r.loop.running()).to.equal(false);
  });

  it("a drag already past its own threshold (armed) scrolls without 8 px more", () => {
    const r = rig({ frameMs: 16, armed: true });
    r.loop.point(500, 733);
    r.loop.point(500, 739); // 6 px, into the zone: 3 px/s
    r.run(3000);
    expect(r.scrollTop).to.be.greaterThan(0);
  });

  it("a drag that travelled its own threshold already (armed) scrolls from its first point, and again after a stop", () => {
    const r = rig({ frameMs: 16, armed: true });
    r.loop.point(500, 700);
    r.loop.point(500, 799);
    r.run(200);
    expect(r.scrollTop).to.be.greaterThan(100);
    r.loop.stop();
    const at = r.scrollTop;
    r.loop.point(500, 700);
    r.loop.point(500, 799);
    r.run(200);
    expect(r.scrollTop).to.be.greaterThan(at + 100);
  });

  it("a press that travelled 5 px is not a drag yet (8 px)", () => {
    // pressed just outside the zone (67 px from the edge): the travel alone decides, no edge begun in
    const r = rig({ frameMs: 16 });
    r.loop.point(500, 733);
    r.loop.point(500, 738); // 5 px: 62 px from the edge, in the zone, slowly
    r.run(3000);
    expect(r.scrollTop).to.equal(0);
    r.loop.point(500, 741); // 8 px from where it began
    r.run(3000);
    expect(r.scrollTop).to.be.greaterThan(0);
  });

  it("after a stop, the next drag must travel its 8 px again before it scrolls", () => {
    const r = rig({ frameMs: 16 });
    holdAtEdge(r);
    r.run(100);
    r.loop.stop();
    const at = r.scrollTop;
    r.loop.point(500, 733); // a new press, just outside the zone
    r.loop.point(500, 739); // 6 px, into the zone: not a drag yet
    r.run(3000);
    expect(r.scrollTop).to.equal(at);
    r.loop.point(500, 742); // 9 px: a drag
    r.run(3000);
    expect(r.scrollTop).to.be.greaterThan(at);
  });

  it("drops the fraction of a pixel carried when the direction turns", () => {
    // 21.9 px/s at 120 frames a second: 0.18 px a frame, a whole pixel every 5.5 frames
    const r = rig({ frameMs: 1000 / 120, start: 100 });
    r.loop.point(500, 400);
    r.loop.point(500, 800 - 56);
    r.run((1000 / 120) * 5); // 0.91 px carried down, none scrolled
    expect(r.scrollTop).to.equal(100);
    r.loop.point(500, 56); // as slow, upwards
    r.run((1000 / 120) * 6.5); // from zero: -1.09 after 6 frames (the 0.91 kept, it would take 11)
    expect(r.scrollTop).to.equal(99);
  });

  it("a drag begun in the bottom zone waits until it moves towards the edge: sideways, it does not scroll", () => {
    const r = rig({ frameMs: 16, armed: true });
    r.loop.point(500, 770); // in the zone already
    r.run(200);
    expect(r.scrollTop, "begun in the zone").to.equal(0);
    r.loop.point(620, 772); // sideways
    r.run(200);
    expect(r.scrollTop, "sideways").to.equal(0);
    r.loop.point(620, 760); // 10 px away from the edge, still in the zone
    r.run(200);
    expect(r.scrollTop, "away from it").to.equal(0);
    r.loop.point(620, 770); // back, no nearer than where it began
    r.loop.point(620, 779); // 9 px towards the edge
    r.run(200);
    expect(r.scrollTop).to.be.greaterThan(0);
  });

  it("... or until it leaves the zone and comes back", () => {
    const r = rig({ frameMs: 16, armed: true });
    r.loop.point(500, 770);
    r.loop.point(500, 600); // out of the zone
    r.loop.point(500, 768); // back, not nearer than where it began
    r.run(200);
    expect(r.scrollTop).to.be.greaterThan(0);
  });

  it("a press that has not travelled never scrolls, even in the zone", () => {
    const r = rig({ frameMs: 16 });
    r.loop.point(500, 733);
    r.loop.point(500, 739); // 6 px, into the zone
    r.run(3000);
    expect(r.scrollTop).to.equal(0);
    expect(r.loop.running()).to.equal(false);
  });
});

describe("edge autoscroll: the pointer followed", () => {
  const move = (pointerId: number) => ({ kind: "move" as const, pointerId, pointerType: "touch", buttons: 1 });
  it("follows the first pointer only: another finger moving or lifting changes nothing", () => {
    const f = createDragFollower();
    expect(f.feed(move(1))).to.equal("follow");
    expect(f.feed(move(2))).to.equal("ignore");
    expect(f.feed({ kind: "lift", pointerId: 2 })).to.equal("ignore");
    expect(f.feed(move(1))).to.equal("follow");
    expect(f.feed({ kind: "lift", pointerId: 1 })).to.equal("end");
  });

  it("given the pointer that pressed, follows it from the start: another one moving first is ignored", () => {
    const f = createDragFollower(5);
    expect(f.feed(move(7))).to.equal("ignore");
    expect(f.feed(move(5))).to.equal("follow");
    expect(f.feed({ kind: "lift", pointerId: 7 })).to.equal("ignore");
    expect(f.feed({ kind: "lift", pointerId: 5 })).to.equal("end");
  });

  it("ends on Escape, and when the release never comes: the window blurred or hidden, a mouse moving without its button", () => {
    for (const kind of ["escape", "blur", "hidden"] as const) {
      const f = createDragFollower();
      f.feed(move(1));
      expect(f.feed({ kind }), kind).to.equal("end");
    }
    const mouse = createDragFollower();
    expect(mouse.feed({ kind: "move", pointerId: 1, pointerType: "mouse", buttons: 1 })).to.equal("follow");
    expect(mouse.feed({ kind: "move", pointerId: 1, pointerType: "mouse", buttons: 0 })).to.equal("end");
    // a finger or a pen reports no button while it touches the glass: never read as a release
    expect(createDragFollower().feed({ kind: "move", pointerId: 1, pointerType: "pen", buttons: 0 })).to.equal("follow");
  });
});

describe("edge autoscroll: where the move is played again", () => {
  it("on the element holding the pointer by capture, otherwise on what is under the pointer now, otherwise the window", () => {
    expect(replayTarget("cell", true, "other", "window")).to.equal("cell");
    expect(replayTarget("row 3", false, "row 9", "window")).to.equal("row 9"); // scrolled: another row under the pointer
    expect(replayTarget(null, false, null, "window")).to.equal("window");
  });
});

describe("edge autoscroll: scroll anchoring off while dragging", () => {
  it("counted per element: two drags at once give the element's own value back after the last one only", () => {
    const styles = new Map<string, string>([["page", "auto"], ["strip", ""]]);
    const locks = createAnchorLocks<string>({ get: (el) => styles.get(el) ?? "", set: (el, v) => void styles.set(el, v) });
    const first = locks.hold(["page", "strip"]);
    expect([...styles.values()]).to.deep.equal(["none", "none"]);
    const second = locks.hold(["page"]);
    first();
    first(); // twice: nothing more
    expect(styles.get("page")).to.equal("none"); // the second drag still holds it
    expect(styles.get("strip")).to.equal("");
    second();
    expect(styles.get("page")).to.equal("auto");
  });
});

describe("edge autoscroll: sideways", () => {
  it("scrolls along x when the area scrolls that way, at the same speed as up and down", () => {
    let t = 0;
    let pending: (() => void) | null = null;
    let left = 0;
    let top = 0;
    const loop = createEdgeAutoscroller<number>({
      now: () => t,
      frame: (fn) => ((pending = fn), 1),
      cancelFrame: () => (pending = null),
      areas: () => [{ view: { left: 0, top: 0, right: 1000, bottom: 800 }, x: { before: left, after: 5000 - left }, y: null }],
      scroll: (_i, dx, dy) => ((left += dx), (top += dy)),
      scrolled: () => undefined,
      maxSpeed: () => MAX,
    });
    loop.point(500, 400);
    loop.point(1000, 400); // on the right edge
    for (let i = 0; i < 60 && pending; i++) {
      t += 1000 / 60;
      const fn: () => void = pending;
      pending = null;
      fn();
    }
    expect(left).to.be.closeTo(MAX, MAX * 0.03);
    expect(top).to.equal(0); // the area does not scroll up and down
  });
});

describe("edge autoscroll: what an inner area shows", () => {
  const box = { left: -20, top: 100, right: 900, bottom: 1500 };
  const win = { width: 1200, height: 900 };
  it("within the window, and within the band under the sticky bars when the page scrolls that way too", () => {
    expect(shownView(box, win, { top: 450, bottom: 900 })).to.deep.equal({ left: 0, top: 450, right: 900, bottom: 900 });
  });

  it("in a dialog (the page not in its chain), within the window only: the bars of the page behind play no part", () => {
    expect(shownView(box, win, null)).to.deep.equal({ left: 0, top: 100, right: 900, bottom: 900 });
  });
});
