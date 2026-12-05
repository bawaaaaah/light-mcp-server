import { useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { GHOST_CLICK_MS, LONG_PRESS_MS } from "../components/menu";
import { useEdgeAutoscroll } from "./useEdgeAutoscroll";

/** The travel, in pixels, before a press carries what it took: a press that only clicks never carries. */
export const CARRY_THRESHOLD_PX = 8;
/** A finger held for a carry that moves this far first is scrolling, not carrying (as a long press for a menu). */
const HOLD_SLOP_PX = 10;

export interface CarryHandlers<T> {
  /** The pointer is here while carrying `item` (a real move, or one played again after an edge scroll step). */
  over?: (x: number, y: number, item: T) => void;
  /** Released here while carrying `item`. */
  drop: (x: number, y: number, item: T) => void;
  /** The carry is over, dropped or called off: the feedback goes. */
  end?: () => void;
}

export interface CarryOptions {
  /** A finger carries only after a long press held still (a finger that moves first scrolls what holds the source). */
  hold?: boolean;
}

/** What one source of a carry spreads on its element. */
export interface CarrySourceProps {
  onPointerDown: (e: ReactPointerEvent) => void;
  onClickCapture: (e: ReactMouseEvent) => void;
  onContextMenu: (e: ReactMouseEvent) => void;
  onDragStart: (e: ReactDragEvent) => void;
}

export interface PointerCarry<T> {
  /** What is carried now (null: nothing). */
  carried: T | null;
  /** The element that follows the pointer while carrying (rendered by the caller while `carried`, class `drag-ghost`). */
  ghost: RefObject<HTMLDivElement | null>;
  /** Starts a press on `item` (for a source that decides itself what part of it takes the pointer). */
  press: (e: ReactPointerEvent, item: T, options?: CarryOptions) => void;
  /** An `onClickCapture` for a source that has its own pointer handlers: the click that ends a carry is no click. */
  swallowClick: (e: ReactMouseEvent) => void;
  /** The handlers of a source that carries `item` from wherever it is pressed. */
  source: (item: T, options?: CarryOptions) => CarrySourceProps;
}

interface Press<T> {
  item: T;
  /** The element pressed: it takes the pointer's capture once the carry begins. */
  el: Element;
  x: number;
  y: number;
  pointerId: number;
  pointerType: string;
  /** The long press a finger must hold first (null: none, or already over). */
  hold: number | null;
}

/**
 * A press-and-carry drag by pointer events (mouse, pen, finger), for a source dropped somewhere else (a palette chip on
 * the dashboard's grid, a path's stop on another one, looks onto a folder): carried after 8 px of travel (a finger may
 * have to hold first), the pointer then captured, a ghost under it, dropped where it is released. Near an edge, what
 * holds `scroll` (the ghost when null) scrolls (useEdgeAutoscroll, progressive), and never the browser's own HTML5
 * autoscroll on top. Escape, `pointercancel`, a lost capture or a release that never comes call it off: nothing is
 * dropped. The click that ends a carry is no click; the next press, wherever it is, clicks again.
 */
export function usePointerCarry<T>(scroll: RefObject<Element | null> | null, handlers: CarryHandlers<T>): PointerCarry<T> {
  const [carried, setCarried] = useState<T | null>(null);
  const ghost = useRef<HTMLDivElement | null>(null);
  const pressed = useRef<Press<T> | null>(null);
  const carrying = useRef(false);
  /** Where the pointer was last seen: the ghost is placed there as it appears. */
  const last = useRef({ x: 0, y: 0 });
  /**
   * Per pointer, the click that follows its carry (dropped or called off), not to act on the source: `held` while a
   * carry called off (Escape, a blur) awaits its release, however late; then eaten for GHOST_CLICK_MS (`timer`). Kept per pointer:
   * another pointer's carry meanwhile never takes the first one's place.
   */
  const eaten = useRef(new Map<number, { held: boolean; timer?: number }>());
  /** Where the carry stood when it began (its press, and the move that made it one): the edge scroll starts from there. */
  const seed = useRef<{ origin: { x: number; y: number }; move: PointerEvent | null } | undefined>(undefined);
  const latest = useRef(handlers);
  latest.current = handlers;

  const place = (x: number, y: number) => {
    last.current = { x, y };
    const el = ghost.current;
    if (!el) return;
    el.style.left = `${x + 14}px`;
    el.style.top = `${y + 14}px`;
  };
  const clearHold = (p: Press<T> | null) => {
    if (p?.hold != null) window.clearTimeout(p.hold);
    if (p) p.hold = null;
  };
  /** That pointer's click is no longer eaten. */
  const spare = (id: number) => {
    window.clearTimeout(eaten.current.get(id)?.timer);
    eaten.current.delete(id);
  };
  /** The click of the release that ended a pointer's carry is eaten for a while after that release. */
  const eatClickSoon = (id: number) => {
    window.clearTimeout(eaten.current.get(id)?.timer);
    eaten.current.set(id, { held: false, timer: window.setTimeout(() => eaten.current.delete(id), GHOST_CLICK_MS) });
  };
  /** The carry is over: a drop, or a call-off (`released`: the pointer is no longer held; otherwise its release is awaited). */
  const finish = (released: boolean) => {
    const p = pressed.current;
    const was = carrying.current;
    clearHold(p);
    pressed.current = null;
    carrying.current = false;
    if (!was || !p) return;
    setCarried(null);
    latest.current.end?.();
    if (released) eatClickSoon(p.pointerId);
    else {
      spare(p.pointerId);
      eaten.current.set(p.pointerId, { held: true }); // the click comes with the release, however late: eaten then
    }
  };
  const begin = (p: Press<T>, x: number, y: number, move: PointerEvent | null) => {
    clearHold(p);
    carrying.current = true;
    seed.current = { origin: { x: p.x, y: p.y }, move };
    // captured only now: a press that only clicks keeps its click on what it pressed (a button inside a row)
    try {
      if (p.el.isConnected) p.el.setPointerCapture(p.pointerId);
    } catch {
      // the pointer is no longer active (released as the carry began): the window's listeners still follow it
    }
    setCarried(() => p.item);
    place(x, y);
    latest.current.over?.(x, y, p.item);
  };
  // the ghost, rendered with the first carried state, goes under the pointer at once
  useLayoutEffect(() => {
    if (carried !== null) place(last.current.x, last.current.y);
  }, [carried]);

  // near an edge, what holds `scroll` scrolls; Escape or a lost release calls the carry off (the drag counted its own 8 px)
  useEdgeAutoscroll(scroll ?? ghost, carried !== null, { armed: true, onCancel: () => finish(false), pointerId: pressed.current?.pointerId, seed: seed.current });

  useEffect(() => {
    const map = eaten.current; // one map for the hook's life
    const mine =(e: PointerEvent) => pressed.current !== null && e.pointerId === pressed.current.pointerId;
    // a new press clicks again: the swallow was for a carry's own release. That pointer's is spared whatever it was waiting
    // for (pressed again, its release came, even in another app); the other pointers' released ones too (a row's ↑ just
    // after a drop), never one still held after its call-off (its release, and its click, are yet to come)
    const down = (e: PointerEvent) => {
      for (const [id, entry] of eaten.current) if (id === e.pointerId || !entry.held) spare(id);
    };
    /** A press not carrying yet is dropped: its release may never come here (released in another app). */
    const forget = () => {
      if (carrying.current) return; // a carry: useEdgeAutoscroll calls it off
      clearHold(pressed.current);
      pressed.current = null;
    };
    const blur = () => forget();
    const hidden = () => document.visibilityState === "hidden" && forget();
    const move = (e: PointerEvent) => {
      const p = pressed.current;
      if (!p || !mine(e)) return;
      const travel = Math.hypot(e.clientX - p.x, e.clientY - p.y);
      if (!carrying.current) {
        if (e.pointerType === "mouse" && e.buttons === 0) return forget(); // released out of the window: no carry
        if (p.hold !== null) {
          if (travel > HOLD_SLOP_PX) finish(false); // the finger scrolls: no carry
          return;
        }
        if (travel < CARRY_THRESHOLD_PX) return;
        begin(p, e.clientX, e.clientY, e);
        return;
      }
      // a real move, or the last one played again after a scroll step (untrusted): the target is aimed anew either way
      place(e.clientX, e.clientY);
      latest.current.over?.(e.clientX, e.clientY, p.item);
    };
    const up = (e: PointerEvent) => {
      if (eaten.current.get(e.pointerId)?.held) eatClickSoon(e.pointerId); // the release of a carry called off: its click is near
      const p = pressed.current;
      if (!p || !mine(e)) return;
      if (carrying.current) latest.current.drop(e.clientX, e.clientY, p.item);
      finish(true);
    };
    const cancel = (e: PointerEvent) => {
      // a finger's implicit capture (on the grip it touched) handed to the carried element as the carry begins: not lost
      if (e.type === "lostpointercapture" && pressed.current?.el.hasPointerCapture(e.pointerId)) return;
      if (mine(e)) return finish(e.type === "pointercancel"); // a capture taken away: the release may still come
      if (e.type === "pointercancel" && eaten.current.get(e.pointerId)?.held) spare(e.pointerId); // no release, no click: nothing to wait for
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel); // the system took the gesture (a pan, a pen out of range)
    window.addEventListener("lostpointercapture", cancel); // after a release nothing is pressed any more: only a capture taken away counts
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("lostpointercapture", cancel);
      clearHold(pressed.current);
      for (const entry of map.values()) window.clearTimeout(entry.timer);
      map.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- set once: the listeners read refs only
  }, []);

  const press = (e: ReactPointerEvent, item: T, options: CarryOptions = {}) => {
    if (pressed.current || e.button !== 0) return;
    const p: Press<T> = { item, el: e.currentTarget, x: e.clientX, y: e.clientY, pointerId: e.pointerId, pointerType: e.pointerType, hold: null };
    if (options.hold && e.pointerType === "touch")
      p.hold = window.setTimeout(() => {
        if (pressed.current === p && !carrying.current) begin(p, p.x, p.y, null);
      }, LONG_PRESS_MS);
    pressed.current = p;
    last.current = { x: e.clientX, y: e.clientY };
  };
  const swallowClick = (e: ReactMouseEvent) => {
    // a keyboard activation (Enter, Space: detail 0) is never a carry's release; a click is its own pointer's (a browser
    // whose click says no pointer: any pointer still waiting)
    if (e.detail === 0) return;
    const said = (e.nativeEvent as Partial<PointerEvent>).pointerId;
    const id = typeof said === "number" && said >= 0 ? said : eaten.current.keys().next().value;
    if (id === undefined || !eaten.current.has(id)) return;
    spare(id);
    e.stopPropagation();
    e.preventDefault();
  };
  const source = (item: T, options: CarryOptions = {}): CarrySourceProps => ({
    onPointerDown: (e) => press(e, item, options),
    onClickCapture: swallowClick,
    // a finger held to carry opens no menu of the browser's
    onContextMenu: (e) => {
      if (pressed.current?.pointerType === "touch" || carrying.current) e.preventDefault();
    },
    onDragStart: (e) => e.preventDefault(), // the browser's own drag (a text, an image) would take the pointer over
  });
  return { carried, ghost, press, swallowClick, source };
}
