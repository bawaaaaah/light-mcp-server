import { useEffect, useRef, type RefObject } from "react";
import { AUTOSCROLL_TUNING, createEdgeAutoscroller, type EdgeAutoscroller, type EdgeBox, type ScrollArea } from "../edge-autoscroll";

export interface EdgeAutoscrollOptions {
  /**
   * After a scroll step, what is dragged is placed again under the still pointer. By default the last pointer move is
   * played again where it went (a captured element, or the element under the pointer): the drag's own move handler
   * reads the new layout, nothing else to wire.
   */
  onScroll?: (x: number, y: number) => void;
  /** An HTML5 drag (draggable, dataTransfer) that starts with this event is one of ours: it scrolls too. */
  html5?: (e: DragEvent) => boolean;
}

const SCROLLS = /^(auto|scroll|overlay)$/;

/** The areas that scroll around `el`, nearest first, then the page: their overflow read once per drag. */
function scrollChain(el: Element | null): { el: Element; x: boolean; y: boolean }[] {
  const page = document.scrollingElement ?? document.documentElement;
  const chain: { el: Element; x: boolean; y: boolean }[] = [];
  for (let at = el; at && at !== page && at !== document.body; at = at.parentElement) {
    const s = getComputedStyle(at);
    const x = SCROLLS.test(s.overflowX);
    const y = SCROLLS.test(s.overflowY);
    if (x || y) chain.push({ el: at, x, y });
  }
  chain.push({ el: page, x: true, y: true });
  return chain;
}

const roomOf = (pos: number, size: number, shown: number) => (size - shown > 1 ? { before: pos, after: Math.max(0, size - shown - pos) } : null);

/** One area as the loop sees it: its box on screen (the page's: the window), its room along each axis it may scroll. */
function measure(link: { el: Element; x: boolean; y: boolean }): ScrollArea {
  const el = link.el;
  const page = el === (document.scrollingElement ?? document.documentElement);
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  let view: EdgeBox = { left: 0, top: 0, right: vw, bottom: vh };
  if (!page) {
    const r = el.getBoundingClientRect();
    const left = r.left + el.clientLeft;
    const top = r.top + el.clientTop;
    view = { left: Math.max(0, left), top: Math.max(0, top), right: Math.min(vw, left + el.clientWidth), bottom: Math.min(vh, top + el.clientHeight) };
  }
  return {
    view,
    x: link.x ? roomOf(el.scrollLeft, el.scrollWidth, el.clientWidth) : null,
    y: link.y ? roomOf(el.scrollTop, el.scrollHeight, el.clientHeight) : null,
  };
}

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Scrolls what holds `ref` while one of its drags nears an edge (edge-autoscroll.ts): while `active` (a pointer drag,
 * mouse, pen or finger), and for each HTML5 drag `options.html5` recognises. The pointer is followed on the window;
 * a release, a `pointercancel` or Escape ends it. Opt-in: only the drags that call it scroll (a pad never does).
 */
export function useEdgeAutoscroll(ref: RefObject<Element | null>, active: boolean, options: EdgeAutoscrollOptions = {}): void {
  const opts = useRef(options);
  opts.current = options;
  const html5Wanted = options.html5 !== undefined;

  /** One drag's loop: its chain of areas, measured from where the drag is. */
  const session = (onScrolled: (x: number, y: number) => void): EdgeAutoscroller => {
    const chain = scrollChain(ref.current);
    // no scroll anchoring while it lasts: the browser would scroll again by what the dragged element moves (it is often
    // the anchor), which moves it again, and so on: a scroll ten times as fast as asked
    const anchoring = chain.map(({ el }) => (el instanceof HTMLElement ? el.style.overflowAnchor : ""));
    for (const { el } of chain) if (el instanceof HTMLElement) el.style.overflowAnchor = "none";
    const loop = createEdgeAutoscroller<number>({
      now: () => performance.now(),
      frame: (fn) => requestAnimationFrame(fn),
      cancelFrame: (h) => cancelAnimationFrame(h),
      areas: () => chain.map(measure),
      scroll: (i, dx, dy) => chain[i]?.el.scrollBy({ left: dx, top: dy, behavior: "instant" }),
      scrolled: onScrolled,
      maxSpeed: () => (reduced() ? AUTOSCROLL_TUNING.reducedMaxSpeed : AUTOSCROLL_TUNING.maxSpeed),
    });
    let restored = false;
    return {
      ...loop,
      stop() {
        loop.stop();
        if (restored) return;
        restored = true;
        chain.forEach(({ el }, i) => el instanceof HTMLElement && (el.style.overflowAnchor = anchoring[i] ?? ""));
      },
    };
  };

  // a pointer drag, for as long as the caller says it lasts
  useEffect(() => {
    if (!active) return;
    let lastMove: PointerEvent | null = null;
    let done = false;
    const loop = session((x, y) => {
      if (opts.current.onScroll) return opts.current.onScroll(x, y);
      const e = lastMove;
      if (!e) return;
      // where the last move went (a captured element keeps it), or what is under the pointer once that one is gone
      const at = e.target instanceof Node && e.target.isConnected ? e.target : (document.elementFromPoint(x, y) ?? window);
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
    const lift = (e: PointerEvent) => (!lastMove || e.pointerId === lastMove.pointerId) && end(); // another finger lifting ends nothing
    const move = (e: PointerEvent) => {
      if (!e.isTrusted || done) return; // our own replay is not the user moving
      lastMove = e;
      loop.point(e.clientX, e.clientY);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && end();
    // a finger that carries something never scrolls the page as well (touch-action does it where supported)
    const touch = (e: TouchEvent) => lastMove?.pointerType === "touch" && !done && e.cancelable && e.preventDefault();
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", lift, true);
    window.addEventListener("pointercancel", lift, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("touchmove", touch, { capture: true, passive: false });
    return () => {
      loop.stop();
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", lift, true);
      window.removeEventListener("pointercancel", lift, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("touchmove", touch, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one session per drag; the ref and options are read live
  }, [active]);

  // an HTML5 drag: no pointer events while it lasts, the browser's dragover says where it is (and fires by itself,
  // the pointer still: nothing to play again)
  useEffect(() => {
    if (!html5Wanted) return;
    let loop: EdgeAutoscroller | null = null;
    const over = (e: DragEvent) => loop?.point(e.clientX, e.clientY);
    const end = () => {
      loop?.stop();
      loop = null;
      window.removeEventListener("dragover", over, true);
      window.removeEventListener("drop", end, true);
      window.removeEventListener("dragend", end, true);
      window.removeEventListener("keydown", key, true);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && end();
    // heard after the element's own handler (React listens below the document): its dataTransfer is filled
    const start = (e: DragEvent) => {
      if (loop || !opts.current.html5?.(e)) return;
      loop = session(() => undefined);
      window.addEventListener("dragover", over, true);
      window.addEventListener("drop", end, true);
      window.addEventListener("dragend", end, true);
      window.addEventListener("keydown", key, true);
    };
    document.addEventListener("dragstart", start);
    return () => {
      document.removeEventListener("dragstart", start);
      end();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the predicate is read live
  }, [html5Wanted]);
}
