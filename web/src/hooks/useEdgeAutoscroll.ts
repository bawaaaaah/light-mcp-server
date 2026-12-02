import { useEffect, useRef, type RefObject } from "react";
import { useT } from "../i18n-context";
import { AUTOSCROLL_TUNING, boundChain, createAnchorLocks, createDragFollower, createEdgeAutoscroller, replayTarget, shownView, type EdgeAutoscroller, type EdgeBox, type ScrollArea, type ScrollLink } from "../edge-autoscroll";

const SCROLLS = /^(auto|scroll|overlay)$/;

/** The areas that scroll around `el`, nearest first, then the page, axis by axis (boundChain): read once per drag. */
function scrollChain(el: Element | null): { el: Element; x: boolean; y: boolean }[] {
  const page = document.scrollingElement ?? document.documentElement;
  const links: ScrollLink<Element>[] = [];
  for (let at = el; at && at !== page && at !== document.body; at = at.parentElement) {
    const s = getComputedStyle(at);
    const x = SCROLLS.test(s.overflowX);
    const y = SCROLLS.test(s.overflowY);
    // a scroll boundary (a dialog's backdrop: overscroll-behavior contain), read along each axis
    if (x || y) links.push({ el: at, x, y, boundX: s.overscrollBehaviorX !== "auto", boundY: s.overscrollBehaviorY !== "auto" });
  }
  return boundChain(links, page);
}

const roomOf = (pos: number, size: number, shown: number) => (size - shown > 1 ? { before: pos, after: Math.max(0, size - shown - pos) } : null);

/**
 * The band of the window the page really shows: what sticks at its top or bottom (the header, the Live's bar, the
 * pinned tools) is left out, as the page's scroll-padding says (--chrome-top, --live-top). The top zone starts under
 * them: a drag held over the sticky bars scrolls at the top speed, one just under them slowly.
 */
function shownBand(): { top: number; bottom: number } {
  const root = document.documentElement;
  const s = getComputedStyle(root);
  const px = (v: string) => (Number.isFinite(Number.parseFloat(v)) ? Number.parseFloat(v) : 0);
  const vh = root.clientHeight;
  const top = Math.min(vh - 1, Math.max(0, px(s.scrollPaddingTop))); // pinned tools may cover most of the window
  return { top, bottom: Math.max(top, vh - Math.max(0, px(s.scrollPaddingBottom))) };
}

/**
 * One area as the loop sees it: its box on screen (the page's: the band it shows), its room along each axis it may
 * scroll. An inner area is cut to the page's band only when the page is in the chain (`pageScrolls`): not in a dialog.
 */
function measure(link: { el: Element; x: boolean; y: boolean }, band: { top: number; bottom: number }, pageScrolls: boolean): ScrollArea {
  const el = link.el;
  const page = el === (document.scrollingElement ?? document.documentElement);
  const vw = document.documentElement.clientWidth;
  let view: EdgeBox = { left: 0, top: band.top, right: vw, bottom: band.bottom };
  if (!page) {
    const r = el.getBoundingClientRect();
    const left = r.left + el.clientLeft;
    const top = r.top + el.clientTop;
    view = shownView({ left, top, right: left + el.clientWidth, bottom: top + el.clientHeight }, { width: vw, height: document.documentElement.clientHeight }, pageScrolls ? band : null);
  }
  return {
    view,
    x: link.x ? roomOf(el.scrollLeft, el.scrollWidth, el.clientWidth) : null,
    y: link.y ? roomOf(el.scrollTop, el.scrollHeight, el.clientHeight) : null,
  };
}

/** Scroll anchoring off while a drag lasts, per element and counted (two drags at once give nothing back too early). */
const anchorLocks = createAnchorLocks<HTMLElement>({ get: (el) => el.style.overflowAnchor, set: (el, value) => void (el.style.overflowAnchor = value) });

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Scrolls what holds `ref` while one of its drags nears an edge (edge-autoscroll.ts), for as long as `active` says the
 * pointer drag lasts (mouse, pen or finger). The pointer is followed on the window; a release, a `pointercancel` or
 * Escape ends it. After each scroll step the last pointer move is played again where it went (a captured element, or
 * the element under the pointer): the drag's own move handler places what it carries under the still pointer, nothing
 * else to wire. Opt-in: only the drags that call it scroll (a pad never does). Never for an HTML5 drag (draggable):
 * the browser scrolls near the edges during those by itself, and both together went twice as fast; a source dropped
 * elsewhere carries by pointer events instead (usePointerCarry).
 */
export interface EdgeAutoscrollOptions {
  /** The drag is only `active` once it travelled its own threshold: it scrolls from its first move (no second threshold). */
  armed?: boolean;
  /**
   * Calls the drag off: what it carries goes back where it was and nothing is dropped. Called on Escape (the key then
   * kept from the page: it would also clear a selection or leave a mode), and when the release never comes (the window
   * blurred or hidden, a mouse moving with no button held): nothing stays carried under a pointer no longer held.
   * Without it, these only stop the scroll.
   */
  onCancel?: () => void;
  /** The pointer that pressed: the only one followed, even if another moves first (a second finger already down). */
  pointerId?: number;
  /** A drag called off is said (« Glisser annulé ») to a screen reader; false for a drag that says it itself (the canvas). */
  announce?: boolean;
  /**
   * Where the drag already is when it becomes active: its press (`origin`) and the move that made it a drag. A pointer
   * that crossed the threshold straight into an edge zone and stays there still scrolls (no later move would start it).
   */
  seed?: { origin: { x: number; y: number }; move: PointerEvent | null };
}

/** One polite live region for every drag called off, made at the first one. */
let liveRegion: HTMLElement | null = null;
function announce(text: string): void {
  if (!liveRegion?.isConnected) {
    liveRegion = document.createElement("div");
    liveRegion.className = "sr-only";
    liveRegion.setAttribute("role", "status");
    liveRegion.setAttribute("aria-live", "polite");
    liveRegion.dataset.edgeAutoscroll = "";
    document.body.appendChild(liveRegion);
  }
  const region = liveRegion;
  region.textContent = "";
  requestAnimationFrame(() => (region.textContent = text)); // emptied first: the same words said again are said
}

export function useEdgeAutoscroll(ref: RefObject<Element | null>, active: boolean, options: EdgeAutoscrollOptions = {}): void {
  const armed = options.armed === true;
  const t = useT();
  const spoken = useRef({ text: t.dragCancelled, on: options.announce !== false });
  spoken.current = { text: t.dragCancelled, on: options.announce !== false };
  const cancel = useRef(options.onCancel);
  cancel.current = options.onCancel;
  const pressId = useRef(options.pointerId);
  pressId.current = options.pointerId;
  const seed = useRef(options.seed);
  seed.current = options.seed;
  /** Calls the drag off through its owner, and says so. */
  const callOff = () => {
    if (!cancel.current) return;
    cancel.current();
    if (spoken.current.on) announce(spoken.current.text);
  };
  /** One drag's loop: its chain of areas, measured from where the drag is. */
  const session = (onScrolled: (x: number, y: number) => void): EdgeAutoscroller => {
    const chain = scrollChain(ref.current);
    const page = document.scrollingElement ?? document.documentElement;
    const pageScrolls = chain.some((link) => link.el === page && link.y); // not behind a dialog: its bars count
    // the top speed read once per drag (a media query per frame is a style lookup each time)
    const maxSpeed = reduced() ? AUTOSCROLL_TUNING.reducedMaxSpeed : AUTOSCROLL_TUNING.maxSpeed;
    // no scroll anchoring while it lasts: the browser would scroll again by what the dragged element moves (it is often
    // the anchor), which moves it again, and so on: a scroll ten times as fast as asked
    const release = anchorLocks.hold(chain.flatMap(({ el }) => (el instanceof HTMLElement ? [el] : [])));
    // WebKit (Safari, the iPad) keeps the anchor it chose before `overflow-anchor: none` until the area scrolls: a scroll
    // where it already is makes it choose again, and find none. Without it a held widget ran away down the page.
    for (const { el } of chain) el.scrollTo({ left: el.scrollLeft, top: el.scrollTop, behavior: "instant" });
    const loop = createEdgeAutoscroller<number>({
      now: () => performance.now(),
      frame: (fn) => requestAnimationFrame(fn),
      cancelFrame: (h) => cancelAnimationFrame(h),
      // the band read at each frame: pressing a widget not chosen yet opens its panel in the pinned tools, which grow
      areas: () => {
        const band = shownBand();
        return chain.map((link) => measure(link, band, pageScrolls));
      },
      scroll: (i, dx, dy) => chain[i]?.el.scrollBy({ left: dx, top: dy, behavior: "instant" }),
      scrolled: onScrolled,
      maxSpeed: () => maxSpeed,
    }, AUTOSCROLL_TUNING, { armed });
    return {
      ...loop,
      stop() {
        loop.stop();
        release();
      },
    };
  };

  // a pointer drag, for as long as the caller says it lasts
  useEffect(() => {
    if (!active) return;
    let lastMove: PointerEvent | null = null;
    let done = false;
    const loop = session((x, y) => {
      const e = lastMove;
      if (!e) return;
      // the element holding the pointer by capture, or what is under the pointer now
      const last = e.target instanceof Element ? e.target : null;
      const at: EventTarget = replayTarget<EventTarget>(last, Boolean(last?.isConnected && last.hasPointerCapture(e.pointerId)), document.elementFromPoint(x, y), window);
      // the drag's own handler places what it carries again, the layout having moved under the pointer
      at.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          isPrimary: e.isPrimary,
          buttons: e.buttons,
          clientX: x,
          clientY: y,
          screenX: e.screenX,
          screenY: e.screenY,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
        }),
      );
    });
    const end = () => {
      done = true;
      loop.stop();
    };
    /** The release that never came: the scroll stops and the drag is called off. */
    const lost = () => {
      end();
      callOff();
    };
    // the first pointer seen is the one followed: another finger moving or lifting changes nothing
    const follower = createDragFollower(pressId.current);
    const lift = (e: PointerEvent) => !done && follower.feed({ kind: "lift", pointerId: e.pointerId }) === "end" && end();
    const move = (e: PointerEvent) => {
      if (!e.isTrusted || done) return; // our own replay is not the user moving
      const said = follower.feed({ kind: "move", pointerId: e.pointerId, pointerType: e.pointerType, buttons: e.buttons });
      if (said === "end") return lost(); // a mouse moving with no button: released out of the window
      if (said !== "follow") return;
      lastMove = e;
      loop.point(e.clientX, e.clientY);
    };
    // heard for as long as the drag is active, followed yet or not
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || follower.feed({ kind: "escape" }) !== "end") return;
      end();
      if (!cancel.current) return;
      e.preventDefault();
      e.stopPropagation();
      callOff();
    };
    // the release may never come: the window loses the focus (another app, a system dialog) or is hidden
    const blur = () => follower.feed({ kind: "blur" }) === "end" && lost();
    const hidden = () => document.visibilityState === "hidden" && follower.feed({ kind: "hidden" }) === "end" && lost();
    // a finger that carries something never scrolls the page as well (touch-action does it where supported)
    const touch = (e: TouchEvent) => lastMove?.pointerType === "touch" && !done && e.cancelable && e.preventDefault();
    // the drag became active on a move already gone: the loop starts from where it is
    const from = seed.current;
    if (from) {
      loop.point(from.origin.x, from.origin.y);
      if (from.move) {
        lastMove = from.move;
        loop.point(from.move.clientX, from.move.clientY);
      }
    }
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", lift, true);
    window.addEventListener("pointercancel", lift, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("touchmove", touch, { capture: true, passive: false });
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      loop.stop();
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", lift, true);
      window.removeEventListener("pointercancel", lift, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("touchmove", touch, true);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one session per drag; the ref is read when it starts
  }, [active]);
}
