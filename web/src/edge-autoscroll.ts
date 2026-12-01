/**
 * Edge autoscroll while dragging (docs/specs/ui-dashboards.md, « Défilement près des bords »): held near the edge of
 * what scrolls, a drag scrolls it, slowly at the edge of the zone and faster towards the edge itself, as in a real-time
 * strategy game. Pure: the clock, the frames and the scrolling areas are given, so the speed and the loop are tested
 * without a browser (useEdgeAutoscroll wraps it for React and the DOM).
 */

/** A rectangle in client pixels. */
export interface EdgeBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** What is left to scroll along one axis, in pixels: towards the start (up / left) and towards the end. */
export interface AxisRoom {
  before: number;
  after: number;
}

/**
 * One area that scrolls, nearest first: its visible box (on screen), and its room per axis (null: it does not scroll
 * that way, `overflow: hidden` included).
 */
export interface ScrollArea {
  view: EdgeBox;
  x: AxisRoom | null;
  y: AxisRoom | null;
}

export interface AutoscrollTuning {
  /** The depth of the edge zone, in pixels, on a large area. */
  edgePx: number;
  /** On a small area, the zone is at most this share of its length (two opposite zones never meet). */
  edgeShare: number;
  /** Pixels per second, the pointer on the edge or beyond it. */
  maxSpeed: number;
  /** The same under `prefers-reduced-motion`: slower, never off (scrolling is a function here, not an animation). */
  reducedMaxSpeed: number;
  /** A frame longer than this (a busy or hidden tab) scrolls as if it lasted this long: no jump on return. */
  maxFrameMs: number;
  /** The pointer must have travelled this far since the drag began: a press that only selects never scrolls. */
  armPx: number;
}

export const AUTOSCROLL_TUNING: AutoscrollTuning = { edgePx: 64, edgeShare: 0.2, maxSpeed: 1400, reducedMaxSpeed: 500, maxFrameMs: 50, armPx: 8 };

/** The depth of the edge zone of an area `length` pixels long. */
export function edgeZone(length: number, tuning: AutoscrollTuning = AUTOSCROLL_TUNING): number {
  return Math.max(0, Math.min(tuning.edgePx, length * tuning.edgeShare));
}

/**
 * The speed (px/s, signed: negative towards the start) for a pointer at `pos` on an axis that shows `start`..`end`.
 * Zero outside both zones; inside, it grows with the square of the depth into the zone (slow on entering, fast against
 * the edge); on the edge or beyond it, `maxSpeed`.
 */
export function edgeSpeed(pos: number, start: number, end: number, maxSpeed: number, tuning: AutoscrollTuning = AUTOSCROLL_TUNING): number {
  const zone = edgeZone(end - start, tuning);
  if (zone <= 0) return 0;
  const depth = (gap: number) => {
    const k = Math.min(1, Math.max(0, (zone - gap) / zone));
    return maxSpeed * k * k;
  };
  if (pos - start < zone) return -depth(pos - start);
  if (end - pos < zone) return depth(end - pos);
  return 0;
}

export type Axis = "x" | "y";

/**
 * One element around a drag that may scroll: along which axes (`overflow` auto or scroll), and along which it is a
 * scroll boundary (`overscroll-behavior` other than auto, a dialog's backdrop).
 */
export interface ScrollLink<E> {
  el: E;
  x: boolean;
  y: boolean;
  boundX: boolean;
  boundY: boolean;
}

/**
 * The chain of areas a drag scrolls, nearest first, then the page: axis by axis, nothing past a boundary along that
 * axis (the page behind a dialog never scrolls; a boundary along one axis leaves the other open).
 */
export function boundChain<E>(links: readonly ScrollLink<E>[], page: E): { el: E; x: boolean; y: boolean }[] {
  const chain: { el: E; x: boolean; y: boolean }[] = [];
  let openX = true;
  let openY = true;
  for (const l of links) {
    const x = l.x && openX;
    const y = l.y && openY;
    if (x || y) chain.push({ el: l.el, x, y });
    if (x && l.boundX) openX = false;
    if (y && l.boundY) openY = false;
  }
  if (openX || openY) chain.push({ el: page, x: openX, y: openY });
  return chain;
}

/**
 * Which area scrolls along `axis` for a pointer at (`x`, `y`), and how fast: the nearest one whose edge zone the
 * pointer is in and that still has room that way. An area against its stop hands over to the next one (an inner list
 * at its bottom, then the page). The pointer must be across the area on the other axis (a list does not scroll for a
 * pointer beside it).
 */
export function chooseScroll(
  areas: readonly ScrollArea[],
  axis: Axis,
  x: number,
  y: number,
  maxSpeed: number,
  tuning: AutoscrollTuning = AUTOSCROLL_TUNING,
  /** An edge not to scroll yet (the drag began in its zone): the next one out is tried. */
  skip?: (area: number, axis: Axis, sign: number) => boolean,
): { area: number; speed: number } | null {
  for (let i = 0; i < areas.length; i++) {
    const a = areas[i]!;
    const room = a[axis];
    if (!room) continue;
    const speed = areaSpeed(a, axis, x, y, maxSpeed, tuning);
    if (speed === 0 || skip?.(i, axis, Math.sign(speed))) continue;
    if ((speed < 0 ? room.before : room.after) < 1) continue; // against its stop: the next one out
    return { area: i, speed };
  }
  return null;
}

/** The speed one area asks along `axis` for a pointer at (`x`, `y`): zero for a pointer beside it, room or not. */
function areaSpeed(a: ScrollArea, axis: Axis, x: number, y: number, maxSpeed: number, tuning: AutoscrollTuning): number {
  const across = axis === "y" ? x >= a.view.left && x <= a.view.right : y >= a.view.top && y <= a.view.bottom;
  if (!across) return 0;
  return axis === "y" ? edgeSpeed(y, a.view.top, a.view.bottom, maxSpeed, tuning) : edgeSpeed(x, a.view.left, a.view.right, maxSpeed, tuning);
}

/** The frames and the areas the loop runs on (requestAnimationFrame, performance.now and the DOM in a page). */
export interface AutoscrollHost<H = unknown> {
  now: () => number;
  frame: (fn: () => void) => H;
  cancelFrame: (handle: H) => void;
  /** The scrolling areas, nearest first, measured now (their room changes as they scroll and as the page grows). */
  areas: () => ScrollArea[];
  /** Scrolls an area by whole pixels. */
  scroll: (area: number, dx: number, dy: number) => void;
  /** Something scrolled this frame: what is dragged is placed again under the still pointer. */
  scrolled: (x: number, y: number) => void;
  /** The top speed now (reduced motion read at each frame). */
  maxSpeed: () => number;
}

export interface EdgeAutoscroller {
  /** The pointer is here (in client pixels). The first point of a drag is its origin. */
  point: (x: number, y: number) => void;
  /** The drag is over (dropped, cancelled): no more frames until the next drag. */
  stop: () => void;
  /** A frame is pending: the loop is scrolling. */
  running: () => boolean;
}

/**
 * The loop of one drag: each frame scrolls by speed × elapsed time, so the speed in px/s does not depend on the frame
 * rate; the fractions of a pixel are carried to the next frame (a slow speed still moves). It stops by itself out of
 * the zones and against the stops, and starts again at the next pointer move.
 */
export function createEdgeAutoscroller<H>(host: AutoscrollHost<H>, tuning: AutoscrollTuning = AUTOSCROLL_TUNING, options: { armed?: boolean } = {}): EdgeAutoscroller {
  /** `armed`: the drag only begins after its own travel (its own threshold): no second one here. */
  const preArmed = options.armed === true;
  let pointer: { x: number; y: number } | null = null;
  let origin: { x: number; y: number } | null = null;
  let armed = preArmed;
  let handle: H | null = null;
  let last = 0;
  /**
   * The edges the drag began in the zone of (area, axis, direction → the coordinate there): not scrolled until the
   * pointer moves `armPx` towards them, or leaves their zone. A widget taken near the bottom and moved sideways stays.
   */
  const waiting = new Map<string, { area: number; axis: Axis; sign: number; from: number }>();
  const edgeKey = (area: number, axis: Axis, sign: number) => `${area}|${axis}|${sign}`;
  const watchOrigin = (x: number, y: number) => {
    const areas = host.areas();
    const max = host.maxSpeed();
    areas.forEach((a, area) => {
      for (const axis of ["x", "y"] as const) {
        const speed = a[axis] ? areaSpeed(a, axis, x, y, max, tuning) : 0;
        if (speed !== 0) waiting.set(edgeKey(area, axis, Math.sign(speed)), { area, axis, sign: Math.sign(speed), from: axis === "y" ? y : x });
      }
    });
  };
  const release = (x: number, y: number) => {
    if (!waiting.size) return;
    const areas = host.areas();
    const max = host.maxSpeed();
    for (const [key, w] of waiting) {
      const a = areas[w.area];
      const speed = a ? areaSpeed(a, w.axis, x, y, max, tuning) : 0;
      const toward = w.sign * ((w.axis === "y" ? y : x) - w.from);
      if (speed === 0 || Math.sign(speed) !== w.sign || toward >= tuning.armPx) waiting.delete(key); // left the zone, or moved towards it
    }
  };
  const skip = (area: number, axis: Axis, sign: number) => waiting.has(edgeKey(area, axis, sign));
  /** The fraction of a pixel not scrolled yet, per axis, for one area and one direction. */
  const carry = { x: { key: "", px: 0 }, y: { key: "", px: 0 } };

  const step = (axis: Axis, pick: { area: number; speed: number } | null, dt: number): number => {
    const c = carry[axis];
    if (!pick) {
      c.key = "";
      c.px = 0;
      return 0;
    }
    const key = `${pick.area}${pick.speed < 0 ? "-" : "+"}`;
    if (c.key !== key) {
      c.key = key;
      c.px = 0;
    }
    const total = c.px + (pick.speed * dt) / 1000;
    const whole = Math.trunc(total);
    c.px = total - whole;
    return whole;
  };

  const tick = (): void => {
    handle = null;
    if (!pointer) return;
    const now = host.now();
    const dt = Math.min(tuning.maxFrameMs, Math.max(0, now - last));
    last = now;
    const areas = host.areas();
    const max = host.maxSpeed();
    const px = chooseScroll(areas, "x", pointer.x, pointer.y, max, tuning, skip);
    const py = chooseScroll(areas, "y", pointer.x, pointer.y, max, tuning, skip);
    if (!px && !py) {
      step("x", null, 0);
      step("y", null, 0);
      return; // out of the zones or against the stops: idle until the pointer moves
    }
    const dx = step("x", px, dt);
    const dy = step("y", py, dt);
    if (px && py && px.area === py.area) {
      if (dx || dy) host.scroll(px.area, dx, dy);
    } else {
      if (px && dx) host.scroll(px.area, dx, 0);
      if (py && dy) host.scroll(py.area, 0, dy);
    }
    if (dx || dy) host.scrolled(pointer.x, pointer.y);
    handle = host.frame(tick);
  };

  return {
    point(x, y) {
      pointer = { x, y };
      if (origin === null) {
        origin = { x, y };
        watchOrigin(x, y);
      } else release(x, y);
      if (!armed && Math.hypot(x - origin.x, y - origin.y) >= tuning.armPx) armed = true;
      if (!armed || handle !== null) return;
      last = host.now();
      handle = host.frame(tick);
    },
    stop() {
      if (handle !== null) host.cancelFrame(handle);
      handle = null;
      pointer = null;
      origin = null;
      waiting.clear();
      armed = preArmed;
      step("x", null, 0);
      step("y", null, 0);
    },
    running: () => handle !== null,
  };
}

/** What the window says during a drag, as the follower reads it. */
export type DragSignal = { kind: "move"; pointerId: number; pointerType: string; buttons: number } | { kind: "lift"; pointerId: number } | { kind: "escape" | "blur" | "hidden" };

/**
 * Which pointer a drag follows: the first one seen, the others ignored (a second finger, a mouse beside a pen); its
 * lifting ends the drag, another one's does not. Escape ends it, and so does a release that never came: the window
 * losing the focus or hidden, a mouse moving with no button held.
 */
export function createDragFollower(pressed?: number): { feed: (signal: DragSignal) => "follow" | "ignore" | "end" } {
  /** `pressed`: the pointer that pressed, when the drag knows it: followed from the start, never another one first. */
  let followed: number | null = pressed ?? null;
  return {
    feed(signal) {
      if (signal.kind !== "move" && signal.kind !== "lift") return "end"; // Escape, blur, hidden
      if (signal.kind === "lift") return followed === null || signal.pointerId === followed ? "end" : "ignore";
      followed ??= signal.pointerId;
      if (signal.pointerId !== followed) return "ignore";
      return signal.pointerType === "mouse" && signal.buttons === 0 ? "end" : "follow"; // released out of the window
    },
  };
}

/**
 * Where the last pointer move is played again after a scroll step: on the element that holds the pointer by capture
 * (its handler follows the drag), otherwise on what is under the pointer now (the layout moved: the element the move
 * first went to may be elsewhere, or gone), otherwise on `fallback` (the window).
 */
export function replayTarget<T>(last: T | null, captured: boolean, under: T | null, fallback: T): T {
  if (last !== null && captured) return last;
  return under ?? fallback;
}

/**
 * Scroll anchoring turned off on elements while drags last, counted per element: two drags at once (or one ending as
 * the next begins) never give the first one's saved value back over the other's, and the element's own value comes
 * back once the last of them ends.
 */
export function createAnchorLocks<E>(style: { get: (el: E) => string; set: (el: E, value: string) => void }): { hold: (els: readonly E[]) => () => void } {
  const held = new Map<E, { count: number; was: string }>();
  return {
    hold(els) {
      const mine = [...new Set(els)];
      for (const el of mine) {
        const h = held.get(el);
        if (h) h.count++;
        else {
          held.set(el, { count: 1, was: style.get(el) });
          style.set(el, "none");
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const el of mine) {
          const h = held.get(el);
          if (!h || --h.count > 0) continue;
          held.delete(el);
          style.set(el, h.was);
        }
      };
    },
  };
}

/**
 * What an inner area shows of itself: its box within the window and, when the page scrolls that way too (it is in the
 * area's chain), within the band the page shows under its sticky bars (`band`). Behind a dialog, the page and its bars
 * play no part: the area is cut to the window only.
 */
export function shownView(box: EdgeBox, window: { width: number; height: number }, band: { top: number; bottom: number } | null): EdgeBox {
  return { left: Math.max(0, box.left), top: Math.max(band?.top ?? 0, box.top), right: Math.min(window.width, box.right), bottom: Math.min(band?.bottom ?? window.height, box.bottom) };
}
