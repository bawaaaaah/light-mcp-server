import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { ApiError, cmd } from "../api";
import { useT } from "../i18n-context";
import { controlsNoHead, padTarget } from "../pad-target";
import { useMotionHeads, type MotionHead, type MotionTarget, type Position } from "../hooks/useMotionHeads";
import { isFrench, quoted } from "../typography";
import { pressesLeft } from "../motionPresses";
import { useMotionLock } from "../hooks/useMotionLock";
import { needRight, useLockRights } from "./MotionLockButton";
import { noKeyRepeat, useArm } from "../hooks/useArm";
import { useThrottledSend } from "../hooks/useThrottledSend";
import { holdText } from "../hold-text";
import { arrowStep, logicalToPad, offsetDeg, onPad, padCenter, padToLogical, type PadSpan } from "../correctionPad";
import { leftOut } from "../leftOut";
import { aimMisses, estimatedMiss, type AimReply } from "../aim-feedback";
import { placeLabels, textWidth } from "../plan-tools";
import { useZoneProjection } from "../hooks/useZoneProjection";
import { fromView, toView, WHOLE_PAD, zoneStateTexts, zoneUnder, zonesView, type PadView, type ProjectedZone } from "../pad-zones";
import { padCoordinate as clamp, padPoint } from "../xy-pad-input";
import { textOn } from "../color";
import { showLockToast } from "./MotionLockButton";
import { PadSavePosition } from "./PadSavePosition";
import type { AxisLayer } from "../../../src/plugins/light/engine/motion";
import type { AxisReport } from "../../../src/plugins/light/show/motion-report";

export type { MotionHead, Position };
export type MotionLayer = AxisLayer;
export type MotionAxis = AxisReport;

type XyPadProps = {
  group?: string;
  fixture?: string;
  label?: string;
  onError: (msg: string) => void;
  disabled?: boolean;
  resync?: unknown;
  /** Per-head rest controls belong on the fixture panel, not on a group or all-heads pad. */
  restControls?: boolean;
  /** A Live cell: the « i » sits in the button row, where the fixed-height cell keeps its room (elsewhere: by the count). */
  compact?: boolean;
  /**
   * Correction pad (T8, manual calibration): the pad covers ± `span.half` degrees around `span.center` (the aim the
   * calibration computes) instead of the whole travel, on the output's grid (correctionPad.ts). Absent: the whole travel.
   */
  span?: PadSpan;
  /** The correction pad's centre is where the head has just been aimed (not merely where it was read). */
  centreIsAim?: boolean;
  /** Called on each move sent from this pad (a drag, a tap, an arrow key): the Show page's « Modifier à la main » keeps the heads adjusted (T32, Q-A). */
  onMoved?: () => void;
  /** Keep capture and aim actions from overtaking a pending pad write. */
  onWritePending?: (pending: boolean) => void;
  /** Guard position writes made on the strength of a standby status, without live confirmation. */
  requireStandby?: boolean;
  onOutputLive?: () => void;
  /**
   * The aiming zones offered as chips under a group's pad (T27, lot 4): a press sends the pad's heads to the zone's
   * aiming point (`position.aim {zone}`, layer Manuel). Absent: no chips.
   */
  zones?: readonly ZoneChip[];
  /**
   * A single head's pad (its panel, the guided calibration; T27 lot 5): the aiming zones drawn as this head sees them, in
   * pan/tilt (`stage.zone.project`); a tap in one sends the head to it, a legend of chips under the pad too. Not on a
   * correction pad (`span`).
   */
  showZones?: boolean;
  /** The dashboard is arranged: the widget is moved, not played; no press or key acts (nothing is disabled). */
  inert?: boolean;
  /**
   * « Enregistrer la position » in the pad's buttons: where its heads are now, saved as a named position (PadSavePosition).
   * Absent: not offered (a correction pad, the « Modifier à la main » pads, a role that may not save where the rule is to
   * hide). `allowed` false: shown greyed with `deniedTitle` (a Live cell). `groupName`: the pad's group, for the window.
   */
  savePosition?: { allowed: boolean; deniedTitle?: string | undefined; groupName?: string | undefined };
};

/** The projected zones' names on the pad (px). */
const ZONE_LABEL_PX = 12;
/** How far (px) a press in an aiming zone may wander and still be a tap (to the zone) rather than a drag (free). */
const TAP_SLOP_PX = 8;

/** An aiming zone as a chip: its name and its colour (absent: the aiming zones' colour). */
export type ZoneChip = { id: string; name: string; color?: string | undefined };

type Axis = "pan" | "tilt";
type PositionWrite = { target: MotionTarget; point: Position };
type WriteBatch = { writes: PositionWrite[]; requireStandby?: boolean };
/** One layer shown for an axis: its text, and how many targeted heads it holds there. */
type LayerChip = { text: string; layer: MotionLayer; count: number };

const AXES: readonly Axis[] = ["pan", "tilt"];
/** How long after its last write the pad compares a change it passed over (past a gesture's one-second local window). */
const QUIET_MS = 1500;
/** Display order of the layers, strongest first (a soft lock under a manual claim never reaches the pad as top). */
const LAYER_ORDER: readonly MotionLayer[] = ["lock", "manual", "target", "look", "hold", "rest"];
const rankOf = (layer: MotionLayer): number => LAYER_ORDER.indexOf(layer);
/** Same tolerance as the server's « arrived » check: a 16-bit read back (0.37 vs 0.37000076) is the same point. */
const POINT_TOLERANCE = 1.5 / 255;
/** A key burst keeps its own per-head base: the 5 Hz reads of the sent position would make held arrows jerky. */
const KEY_BURST_MS = 1000;
/** « Rendre la main » turning disabled hands the focus to the pad only if it had it this recently. */
const RELEASE_FOCUS_MS = 1000;
/** How long « Enregistrer la position » waits for the pad's writes to settle before it gives up (and says so). */
const IDLE_WAIT_MS = 1000;

const cloneTarget = (target: MotionTarget): MotionTarget => ({
  ...(target.fixtures ? { fixtures: [...target.fixtures] } : {}),
  ...(target.group ? { group: target.group } : {}),
});
const samePoint = (a: Position | null, b: Position | null): boolean =>
  a !== null && b !== null && Math.abs(a.pan - b.pan) <= POINT_TOLERANCE && Math.abs(a.tilt - b.tilt) <= POINT_TOLERANCE;
const topLayer = (h: MotionHead): MotionLayer => {
  if (!h.motion) return "rest";
  const { pan, tilt } = h.motion;
  return rankOf(pan.layer) <= rankOf(tilt.layer) ? pan.layer : tilt.layer;
};
/** Room kept between the info bubble and the viewport's edges, and between the bubble and its « i ». */
const BUBBLE_MARGIN = 8;
const BUBBLE_GAP = 4;
const sameChips = (a: LayerChip[], b: LayerChip[]): boolean => a.length === b.length && a.every((chip, i) => chip.text === b[i]!.text && chip.count === b[i]!.count);

/**
 * XY pad for moving heads: X = pan, Y = tilt (top = 1). One write is in flight and only the latest pending batch is
 * kept (useThrottledSend, at most 25 a second), so a slow link never builds a queue behind the finger. The shared store supplies sent positions and owners.
 */
export function XyPad({ group, fixture, label, onError, disabled: disabledByCaller = false, resync, restControls = false, compact = false, span, centreIsAim = false, onMoved, onWritePending, requireStandby, onOutputLive, zones, showZones = false, inert = false, savePosition }: XyPadProps): ReactElement {
  const t = useT();
  // the aiming zones as this head sees them (T27, lot 5): its own pad only, never a group's (each head its own frame)
  const zonesOn = showZones && Boolean(fixture) && !span;
  const projection = useZoneProjection(zonesOn ? fixture : undefined);
  const projected = projection.zones;
  /** The zones with something drawn: an empty one would give no frame and no label. */
  const drawn = projected.filter((z) => z.paths.some((path) => path.length > 1));
  /** « Point exact » (decision P-a): a tap in a zone is the pad's own gesture, as Alt / Option. */
  const [exact, setExact] = useState(false);
  /** « Zoom sur les zones » (U1): the pad framed on the zones drawn; the dots and the gesture follow. */
  const [zoomed, setZoomed] = useState(false);
  const zoomView: PadView | undefined = zoomed ? zonesView(drawn) : undefined;
  /** A logical position → where it sits on the pad (0..1 across and up), kept on the pad's edge when beyond it. */
  const placed = (p: Position): Position => {
    const edge = (at: Position): Position => ({ pan: Math.max(0, Math.min(1, at.pan)), tilt: Math.max(0, Math.min(1, at.tilt)) });
    if (zoomView) {
      const [pan, tilt] = toView(zoomView, p.pan, p.tilt);
      return edge({ pan, tilt });
    }
    if (!span) return p;
    return edge(logicalToPad(span, p));
  };
  /** Where a position is, as read: percent of the travel, or on a correction pad its offset from the centre in degrees. */
  const positionText = (p: Position, sep: string): string => {
    if (!span) return `${Math.round(p.pan * 100)}${sep}${Math.round(p.tilt * 100)}`;
    const d = offsetDeg(span, p);
    const deg = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toLocaleString(isFrench(t) ? "fr" : "en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}°`;
    return `${deg(d.pan)}${sep}${deg(d.tilt)}`;
  };
  /**
   * A correction pad's « arrived »: within one and a half real steps of the output on each axis. The pad-wide tolerance
   * (1.5 / 255 of the travel: 3° of pan) would hide the point asked on a ± 2° pad.
   */
  const onGrid = (a: Position, b: Position | null): boolean =>
    span !== undefined && b !== null && (["pan", "tilt"] as const).every((axis) => Math.abs(a[axis] - b[axis]) <= (1.5 * span.step[axis]) / span.travel[axis]);
  /** A value moved by an arrow, on the pad's grid: within the travel, or on a correction pad within its span and on the output's own steps. */
  const moved = (axis: Axis, v: number): number => (span ? onPad(span, axis, v) : clamp(v));
  const target: MotionTarget = padTarget(fixture, group);
  // a head asked but not known yet (the guided calibration before its list is read): an empty target would mean every head
  const noHead = controlsNoHead(target);
  const { heads: scopedHeads, loaded, refresh, markGesture, readSince } = useMotionHeads(target);
  // « Figer les lyres » (T26): every targeted head frozen hard → the pad is off, with the reason and « Défiger »; frozen
  // soft → the pad still moves them; some frozen hard on a group → the others move (decision U1), those stay
  const lockView = useMotionLock();
  const lockRights = useLockRights();
  const lockOf = (h: MotionHead) => h.motion?.lock ?? "off";
  const hardCount = scopedHeads.filter((h) => lockOf(h) === "hard").length;
  const softCount = scopedHeads.filter((h) => lockOf(h) === "soft").length;
  const allHard = scopedHeads.length > 0 && hardCount === scopedHeads.length;
  const disabled = disabledByCaller || allHard;
  // « Défiger » asks a second press, not sooner than CONFIRM_MIN_MS (a double tap, a held key), on the target as armed
  const { armed: unfreezeArmed, press: armUnfreeze, disarm: disarmUnfreeze } = useArm<MotionTarget>();
  // a calibration pad switches heads without a new key: the armed « Défiger » must not fire on the next head
  useEffect(() => disarmUnfreeze(), [allHard, group, fixture, disarmUnfreeze]);
  /** Heads a gesture left in place (frozen hard on a partly frozen group), named in the status line until the lock changes. */
  const [refusedIds, setRefusedIds] = useState<string[]>([]);
  useEffect(() => setRefusedIds([]), [hardCount, group, fixture]);
  useEffect(() => {
    if (!refusedIds.length) return;
    const timer = window.setTimeout(() => setRefusedIds([]), 4000);
    return () => window.clearTimeout(timer);
  }, [refusedIds]);
  const [pos, setPos] = useState<Position | null>(null);
  const [dragging, setDragging] = useState(false);
  const [focused, setFocused] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [keyboardHint, setKeyboardHint] = useState("");
  const pad = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const info = useRef<HTMLDetailsElement>(null);
  /** The bubble's body, in a portal on document.body: no ancestor's container-type ever contains its position: fixed. */
  const infoBody = useRef<HTMLDivElement>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  /** The bubble's text overflows its height: it then takes the keyboard focus, to scroll it with the arrows. */
  const [infoScrolls, setInfoScrolls] = useState(false);
  const releaseButton = useRef<HTMLButtonElement>(null);
  /** When « Rendre la main » last had the focus (0: not since the focus left the pad): turning disabled, it hands it to the pad. */
  const releaseFocusAt = useRef(0);
  const dragRect = useRef<DOMRect | null>(null);
  const activePointer = useRef<number | null>(null);
  /** The kind of pointer of the active drag ("mouse", "touch", "pen"): only a mouse gesture is taken over by a mouse press. */
  const activePointerType = useRef<string>("");
  /** Frees the page scroll held for the drag (see `holdPageScroll`). */
  const releaseScroll = useRef<(() => void) | null>(null);
  /** Per-head base of the current key burst on mixed heads, and when its last key was pressed. */
  const keyBurst = useRef<{ base: Map<string, Position>; at: number } | null>(null);
  const hintId = useId();
  const statusId = useId();
  const infoId = useId();
  const zonesId = useId();
  /** The pad's size on screen (px): the projected zones' names keep their size and never overlap. */
  const [padSize, setPadSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const hasZones = zonesOn && projected.length > 0;
  /** A press in an aiming zone (decision P-a): a tap until it wanders TAP_SLOP_PX (then a drag), nothing sent before. */
  const tap = useRef<{ zone: ProjectedZone; x: number; y: number } | null>(null);
  useEffect(() => {
    const el = pad.current;
    if (!hasZones || !el || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => setPadSize({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, [hasZones]);
  const targetRef = useRef(target);
  targetRef.current = target;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onMovedRef = useRef(onMoved);
  onMovedRef.current = onMoved;
  /** Heads a gesture left in place (frozen hard on a partly frozen group): said in the status line, not as an error. */
  const refusedRef = useRef<(ids: string[]) => void>(() => undefined);
  // A direct operation can be waiting for the throttled send before issuing its own command.
  const directPending = useRef(0);
  /** Who waits for the direct operations to end (`whenIdle`). */
  const directWaiters = useRef(new Set<() => void>());

  /** A manual change heard while a write of ours was out was passed over: compared again once the pad is quiet. */
  const missedManual = useRef(false);
  const [quietAt, setQuietAt] = useState(0);
  const quietTimer = useRef<number | undefined>(undefined);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true; // the last write still goes out after this: it arms no timer
      window.clearTimeout(quietTimer.current);
    };
  }, []);

  /** Compares once a read that started after our last write (at `settledAt`) has answered: an older one still says where we were. */
  const compareWhenRead = (settledAt: number): void => {
    window.clearTimeout(quietTimer.current);
    if (gone.current) return;
    quietTimer.current = window.setTimeout(() => {
      if (readSince(settledAt)) return setQuietAt((n) => n + 1);
      refresh();
      compareWhenRead(settledAt);
    }, QUIET_MS);
  };

  /** Latest wins: never enqueued behind an in-flight request; at most one batch every 40 ms (useThrottledSend). */
  const sender = useThrottledSend<WriteBatch>(
    async (batch) => {
      await Promise.all(
        batch.writes.map(async (write) => {
          try {
            const reply = await cmd<{ refused?: string[] }>("position.set", {
              ...write.target,
              ...write.point,
              ...(batch.requireStandby ? { requireStandby: true } : {}),
            });
            if (reply?.refused?.length) refusedRef.current(reply.refused);
          } catch (error) {
            if (liveRefused(error)) return;
            // frozen hard between the gesture and the light:motion update that turns the pad off: said as heads left in
            // place, not as an error banner
            const refused = error instanceof ApiError ? error.detail?.refused : undefined;
            if (Array.isArray(refused)) refusedRef.current(refused.filter((id): id is string => typeof id === "string"));
            else onErrorRef.current((error as Error).message);
          }
        }),
      );
    },
    // one last read follows even a slow final write, then the local-activity window expires
    { onSettled: () => {
      markGesture();
      reportWritePending();
      if (!missedManual.current || !sender.idle()) return;
      // after the read that follows a gesture: an echo of our own earlier point must not pull the pad back
      compareWhenRead(Date.now());
    } },
  );

  const reportWritePending = (): void => onWritePending?.(directPending.current > 0 || !sender.idle());
  const startDirect = (): void => {
    directPending.current++;
    reportWritePending();
  };
  const endDirect = (): void => {
    directPending.current--;
    reportWritePending();
    if (directPending.current === 0) for (const waiter of [...directWaiters.current]) waiter();
  };

  const sendBatch = (writes: PositionWrite[], requested: Position | null): void => {
    window.clearTimeout(quietTimer.current); // a comparison armed for an earlier point: this write arms its own
    setPos(requested);
    setKeyboardHint("");
    onWritePending?.(true);
    sender.send({
      writes: writes.map((write) => ({ target: cloneTarget(write.target), point: { ...write.point } })),
      ...(requireStandby ? { requireStandby: true } : {}),
    });
    markGesture();
    onMovedRef.current?.();
  };
  const send = (point: Position): void => sendBatch([{ target: targetRef.current, point }], point);

  useEffect(() => {
    // The last point of a gesture still goes out: each write carries the target it was made for (cloned).
    dragRect.current = null;
    activePointer.current = null;
    releaseScroll.current?.(); // a drag cut short by a new target: its pointerup is ignored from now on
    keyBurst.current = null;
    setDragging(false);
    setPos(null);
    setConfirmation("");
    setKeyboardHint("");
    setZoomed(false);
    tap.current = null;
  }, [group, fixture]);
  // aimed anew: the head is there before this pad has read it. An arrow steps from
  // the new centre, never from the position read before, which on a slow link would throw the head back there.
  /** When this pad was last centred: a position read before that says nothing about where the head is now. */
  const centredAt = useRef(0);
  useEffect(() => {
    if (!centreIsAim || !span) return;
    centredAt.current = Date.now();
    keyBurst.current = null;
    setPos(padCenter(span));
    refresh();
    // compared even when the read brings the same position as before (another client moved the head back there)
    compareWhenRead(centredAt.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new aim is a new centre object, whatever else the span carries
  }, [span?.center]);
  useEffect(() => refresh(), [refresh, resync]);
  const manualSignature = scopedHeads.map((h) => `${h.id}:${h.manual?.pan},${h.manual?.tilt}`).join("|");
  useEffect(() => {
    if (!sender.idle()) missedManual.current = true;
    if (dragging || !sender.idle() || !pos) return;
    if (centreIsAim && !readSince(centredAt.current)) return;
    missedManual.current = false;
    // Only a changed manual report can supersede the requested point; motion/sent-only events must not pull it back.
    if (!scopedHeads.length || !scopedHeads.every((h) => samePoint(h.manual, pos))) setPos(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature is the manual value, not the frequently updated sent report
  }, [manualSignature, dragging, quietAt]);
  useEffect(() => {
    if (!confirmation) return;
    const timer = window.setTimeout(() => setConfirmation(""), 2500);
    return () => window.clearTimeout(timer);
  }, [confirmation]);
  /** Inside the bubble: its « i » (the details) or its body, which the portal keeps out of the details' DOM. */
  const inBubble = (node: Node | null): boolean => Boolean(node && (info.current?.contains(node) || infoBody.current?.contains(node)));
  /** Inside the pad: its own DOM or the bubble's body (a portal elsewhere in the page). */
  const inPad = (node: Node | null): boolean => Boolean(node && (root.current?.contains(node) || infoBody.current?.contains(node)));

  useEffect(() => {
    // The info bubble closes like a popover: Escape, or a press anywhere outside it. The element owns its open state
    // (no controlled prop, no reliance on the coalesced toggle event): the listeners read it when they fire.
    const onKey = (event: KeyboardEvent): void => {
      const details = info.current;
      if (event.key !== "Escape" || !details?.open) return;
      // Escape closes the bubble only: not the panel, the selection or the dialog behind it (capture phase, first).
      event.preventDefault();
      event.stopPropagation();
      const inside = inBubble(document.activeElement);
      details.open = false;
      if (inside) details.querySelector("summary")?.focus();
    };
    const onPress = (event: PointerEvent): void => {
      const details = info.current;
      if (details?.open && !inBubble(event.target as Node)) details.open = false;
    };
    // Capture phase: a widget that stops the press (the dashboard grid, the stage plan) still closes the bubble.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, []);

  useLayoutEffect(() => {
    // A popover over the page, anchored to its « i » and kept inside the viewport: a Live cell clips nothing, and a
    // phone panel never pushes it above the screen or under the navigation bar.
    if (!infoOpen) return;
    const place = (): void => {
      const details = info.current;
      const body = infoBody.current;
      const summary = details?.querySelector("summary");
      if (!details?.open || !body || !summary) return;
      const width = document.documentElement.clientWidth;
      const height = window.innerHeight;
      const anchor = summary.getBoundingClientRect();
      if (anchor.bottom <= 0 || anchor.top >= height || anchor.right <= 0 || anchor.left >= width) {
        // Its « i » scrolled out of the viewport: a bubble left alone at the edge would point at nothing.
        details.open = false;
        return;
      }
      body.style.maxHeight = `${height - 2 * BUBBLE_MARGIN}px`;
      const box = body.getBoundingClientRect();
      let top = anchor.top - BUBBLE_GAP - box.height; // above the « i » first, else below it, else as low as it fits
      if (top < BUBBLE_MARGIN) top = anchor.bottom + BUBBLE_GAP;
      if (top + box.height > height - BUBBLE_MARGIN) top = Math.max(BUBBLE_MARGIN, height - BUBBLE_MARGIN - box.height);
      const left = Math.min(Math.max(BUBBLE_MARGIN, anchor.right - box.width), width - BUBBLE_MARGIN - box.width);
      body.style.top = `${Math.round(top)}px`;
      body.style.left = `${Math.round(Math.max(BUBBLE_MARGIN, left))}px`;
      body.dataset.placed = "";
      setInfoScrolls(body.scrollHeight > body.clientHeight + 1);
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  });

  const fromEvent = (event: React.PointerEvent): Position => {
    // Layout may change during a gesture; the pad's geometry at pointerdown remains the gesture's reference.
    const rect = dragRect.current ?? pad.current!.getBoundingClientRect();
    const [x, y] = padPoint(rect, event.clientX, event.clientY);
    if (span) return padToLogical(span, x, y);
    const [pan, tilt] = fromView(zoomView ?? WHOLE_PAD, x, y);
    return { pan: clamp(pan), tilt: clamp(tilt) };
  };
  useEffect(() => () => releaseScroll.current?.(), []);
  /**
   * A finger sliding out of the pad must start neither the page's scroll nor iOS's rubber band. The pad's
   * `touch-action: none` is decided at the touch, and Safari honours only a non-passive touch listener already there when
   * the gesture starts: so one native listener, put on the pad when it mounts (touch events stay aimed at the element
   * the finger started on, wherever it goes), cancels each cancelable `touchmove` while a drag is on, and nothing else.
   */
  useEffect(() => {
    const el = pad.current;
    if (!el) return;
    const hold = (event: TouchEvent): void => {
      if (activePointer.current !== null && event.cancelable) event.preventDefault();
    };
    el.addEventListener("touchmove", hold, { passive: false });
    return () => el.removeEventListener("touchmove", hold);
  }, []);
  /**
   * The pad holds the pointer by capture, so the mouse leaves the frame without the drag ending; a wheel / trackpad
   * scroll made meanwhile would still scroll the page under it. Wheel events are not tied to the capture: stop them on
   * the window (non-passive) for the whole drag only, and the text-selection autoscroll starting with a press.
   * Any wheel is stopped meanwhile, a wheel zoom of the pad included: on purpose. The hold also ends when the window
   * loses the focus (the pointerup may then go elsewhere), on `pointercancel` and when the pointer capture is lost: a
   * drag never outlives them. A finger is held by the pad's own `touchmove` listener (below). At rest the page scrolls.
   */
  const abortDrag = (): void => {
    activePointer.current = null;
    dragRect.current = null;
    tap.current = null;
    setDragging(false);
    releaseScroll.current?.();
  };
  const holdPageScroll = (): void => {
    releaseScroll.current?.();
    const stop = (e: Event): void => e.preventDefault();
    window.addEventListener("wheel", stop, { passive: false });
    window.addEventListener("selectstart", stop);
    window.addEventListener("blur", abortDrag);
    releaseScroll.current = () => {
      window.removeEventListener("wheel", stop);
      window.removeEventListener("selectstart", stop);
      window.removeEventListener("blur", abortDrag);
      releaseScroll.current = null;
    };
  };
  const endPointer = (event: React.PointerEvent): void => {
    if (activePointer.current !== event.pointerId) return;
    activePointer.current = null;
    releaseScroll.current?.();
    dragRect.current = null;
    const tapped = event.type === "pointerup" ? tap.current?.zone : undefined;
    tap.current = null;
    setDragging(false);
    if (tapped) void aimAtZone(tapped);
  };
  /** The aiming zone under a pad point, found on the stage (the beam to each zone's aiming plane); only a zone whose aiming point the head reaches. */
  const zoneAtPad = (p: Position): ProjectedZone | undefined =>
    projection.head ? zoneUnder(projection.head, projected.filter((z) => z.aim), p.pan, p.tilt) : undefined;

  /**
   * The server refused a write made on the strength of a standby (`requireStandby`): the output is live. Nothing moved:
   * the queued point is dropped before the in-flight write settles and the sender can start another, the gesture ends
   * as an abort, and the panel is told (or, with nobody to tell, the user is). True when it was this refusal.
   */
  const liveRefused = (error: unknown): boolean => {
    if (!(error instanceof ApiError && error.detail?.reason === "output-live")) return false;
    void sender.drop();
    abortDrag();
    keyBurst.current = null;
    setPos(null);
    if (onOutputLive) onOutputLive();
    else onErrorRef.current(error.message);
    return true;
  };

  const runMotion = async (name: "position.releaseTop" | "position.home" | "position.rest.set" | "position.rest.clear", args: Record<string, unknown> = {}): Promise<void> => {
    if (inert || noHead) return; // arranging: a key on a button acts no more than a press
    const actionTarget = cloneTarget(targetRef.current);
    startDirect();
    try {
      if (name !== "position.rest.set" && name !== "position.rest.clear") {
        // Discard the trailing gesture and await only the request already on the wire, never a backlog.
        keyBurst.current = null;
        setPos(null);
        await sender.drop();
      }
      const guarded = requireStandby && (name === "position.releaseTop" || name === "position.home");
      await cmd(name, { ...actionTarget, ...args, ...(guarded ? { requireStandby: true } : {}) });
      if (name === "position.rest.set") setConfirmation(t.restSaved);
      if (name !== "position.rest.set") setConfirmation("");
      refresh();
    } catch (error) {
      if (!liveRefused(error)) onErrorRef.current((error as Error).message);
    } finally {
      endDirect();
    }
  };

  /**
   * True once the pad's writes and its direct operations (« Rendre la main », a zone aimed at…) have settled, false when
   * they have not within IDLE_WAIT_MS: a save captures where the pad was let go, or does not save at all.
   */
  const whenIdle = async (): Promise<boolean> => {
    const until = performance.now() + IDLE_WAIT_MS;
    for (;;) {
      if (directPending.current > 0) {
        const left = until - performance.now();
        if (left <= 0) return false;
        const ended = await new Promise<boolean>((resolve) => {
          const done = (ok: boolean): void => {
            directWaiters.current.delete(onEnd);
            window.clearTimeout(timer);
            resolve(ok);
          };
          const onEnd = (): void => done(true);
          directWaiters.current.add(onEnd);
          const timer = window.setTimeout(() => done(false), left);
        });
        if (!ended) return false;
      }
      if (!(await sender.settled(Math.max(0, until - performance.now())))) return false;
      if (directPending.current === 0 && sender.idle()) return true;
    }
  };

  const head = scopedHeads[0];
  const many = scopedHeads.length > 1;
  const firstSent = head?.sent ?? null;
  const sameSent = firstSent !== null && scopedHeads.length > 0 && scopedHeads.every((h) => samePoint(h.sent, firstSent));
  const firstManual = head?.manual ?? null;
  const sameManual = firstManual !== null && scopedHeads.length > 0 && scopedHeads.every((h) => samePoint(h.manual, firstManual));
  const shown = pos ?? (sameManual ? firstManual : null) ?? (sameSent ? firstSent : null);

  const layerText = (status: AxisReport | undefined): string => {
    if (!status) return t.motionLayers.rest;
    const name = status.name ?? (status.owner?.startsWith("look:") ? status.owner.slice(5) : status.owner ?? "—");
    return t.motionLayers[status.layer].replace("{name}", () => (status.layer === "look" ? quoted(t, name) : name));
  };
  /** Each layer holding this axis on some targeted head, strongest first, with its head count. */
  const chipsOf = (axis: Axis): LayerChip[] => {
    const byText = new Map<string, LayerChip>();
    for (const h of scopedHeads) {
      const status = h.motion?.[axis];
      const text = layerText(status);
      const chip = byText.get(text);
      if (chip) chip.count += 1;
      else byText.set(text, { text, layer: status?.layer ?? "rest", count: 1 });
    }
    return [...byText.values()].sort((a, b) => rankOf(a.layer) - rankOf(b.layer) || b.count - a.count);
  };
  // a hold for a target is said in the interface's language (its reason as data), any other error as the server says it
  const axisErrors = (axis: Axis): string[] =>
    [
      ...new Set(
        scopedHeads.flatMap((h) => {
          const a = h.motion?.[axis];
          return a?.error ? [holdText(t, a)] : [];
        }),
      ),
    ];
  const panChips = chipsOf("pan");
  const tiltChips = chipsOf("tilt");
  /** Pan and tilt held alike: one line says both (a Live cell has room for one line of layers). */
  const axisRows: { axes: Axis[]; chips: LayerChip[] }[] = sameChips(panChips, tiltChips)
    ? [{ axes: ["pan", "tilt"], chips: panChips }]
    : [
        { axes: ["pan"], chips: panChips },
        { axes: ["tilt"], chips: tiltChips },
      ];
  const axisName = (axes: Axis[]): string => (axes.length === 2 ? t.motionAxesBoth : t.motionAxes[axes[0]!]);
  const chipText = (chip: LayerChip, chips: LayerChip[]): string => (chips.length > 1 ? `${chip.text} ${chip.count}` : chip.text);
  const rowText = (row: { axes: Axis[]; chips: LayerChip[] }): string =>
    row.chips.length ? `${axisName(row.axes)}${t.colon} ${row.chips.map((chip) => chipText(chip, row.chips)).join(" · ")}` : `${axisName(row.axes)}${t.colon} —`;

  // Presses, not layers: the server's rule replayed (locks set aside, the strongest layer present first), so the count
  // drops on every press, also on a mixed group, never counts what a lock protects, and a released claim leaves both axes.
  const remaining = pressesLeft(scopedHeads);
  const remainingText = remaining === 0 ? t.motionLayersRemainingNone : remaining === 1 ? t.motionLayersRemainingOne : t.motionLayersRemainingMany.replace("{count}", () => String(remaining));
  // A head without a frame yet may still hold something: the server answers, the count waits for the report.
  const canRelease = remaining > 0 || scopedHeads.some((h) => !h.motion);

  /** An owner beaten on some heads and released on others: both counted apart, each head once. */
  type Claim = { owner: string; name?: string; masked: number; released: number };
  const byOwner = new Map<string, Claim>();
  for (const h of scopedHeads) {
    const maskedHere = new Set<string>();
    const releasedHere = new Set<string>();
    const claimOf = (ref: { owner: string; name?: string }): Claim => {
      const known = byOwner.get(ref.owner) ?? { ...ref, masked: 0, released: 0 };
      byOwner.set(ref.owner, known);
      return known;
    };
    for (const ref of h.motion?.masked ?? []) {
      if (maskedHere.has(ref.owner)) continue;
      maskedHere.add(ref.owner);
      claimOf(ref).masked += 1;
    }
    // A released owner matters while another live layer holds the head; at rest/hold the stack already says enough.
    const covered = h.motion && AXES.some((axis) => ["manual", "target", "look", "lock"].includes(h.motion![axis].layer));
    if (!covered) continue;
    for (const ref of h.motion?.released ?? []) {
      if (maskedHere.has(ref.owner) || releasedHere.has(ref.owner)) continue; // masked again by a relaunch: said masked
      releasedHere.add(ref.owner);
      claimOf(ref).released += 1;
    }
  }
  // What still wants the heads comes first; what was handed back after (« … — relâché » never opens the line).
  const claims = [...byOwner.values()].sort((a, b) => Number(b.masked > 0) - Number(a.masked > 0));
  const headsText = (count: number): string => (count === 1 ? t.motionHeadsOne : t.motionHeadsMany.replace("{count}", () => String(count)));
  const ownerLayer = (owner: string): MotionLayer => (owner === "manual" ? "manual" : owner.startsWith("target:") ? "target" : owner === "hold" ? "hold" : "rest");
  const ownerName = (claim: Claim): string => (claim.owner.startsWith("look:") ? quoted(t, claim.name ?? claim.owner.slice(5)) : (claim.name ?? t.motionLayers[ownerLayer(claim.owner)]));
  /** The whole sentence: the info bubble, the line's title and screen readers. */
  const claimText = (claim: Claim): string => {
    const look = claim.owner.startsWith("look:");
    const parts: string[] = [];
    if (claim.masked > 0) {
      const template = many ? (look ? t.motionMaskedLookMany : t.motionMaskedOtherMany) : look ? t.motionMaskedLook : t.motionMaskedOther;
      parts.push(template.replace("{name}", () => ownerName(claim)).replace("{heads}", () => headsText(claim.masked)));
    } else parts.push(look ? t.motionOwnerLook.replace("{name}", () => ownerName(claim)) : ownerName(claim));
    if (claim.released > 0) parts.push(many ? t.motionReleasedOn.replace("{heads}", () => headsText(claim.released)) : t.motionReleased);
    return parts.join(" — ");
  };
  /**
   * A group's short form, the counts first and whole, then the name, which alone is cut in a narrow Live cell:
   * « 1 lyre masquée · « Balayage lent… » ». One head: the sentence, cut at its end.
   */
  const claimShort = (claim: Claim): { counts: string; name: string } => {
    if (!many) return { counts: "", name: claimText(claim) };
    const counts: string[] = [];
    if (claim.masked > 0) counts.push(claim.masked === 1 ? t.motionMaskedCountOne : t.motionMaskedCountMany.replace("{count}", () => String(claim.masked)));
    if (claim.released > 0) counts.push(claim.released === 1 ? t.motionReleasedCountOne : t.motionReleasedCountMany.replace("{count}", () => String(claim.released)));
    return { counts: counts.join(", "), name: ownerName(claim) };
  };
  const more = claims.length > 1 ? ` ${t.motionMoreClaims.replace("{count}", () => String(claims.length - 1))}` : "";
  const masked = claims.length ? claimShort(claims[0]!) : null;
  const maskedFull = claims.map(claimText).join("\n");

  const nameOfHead = (id: string): string => scopedHeads.find((h) => h.id === id)?.name ?? id;
  /**
   * A zone chip pressed (T27, lot 4): the pad's heads aim at the zone's aiming point, a manual position as the pad's;
   * heads frozen hard (T26) and heads that cannot reach it are said in the app's toast, never left unsaid.
   */
  const aimAtZone = async (zone: ZoneChip): Promise<void> => {
    if (disabled || inert) return;
    const aimTarget = cloneTarget(targetRef.current);
    keyBurst.current = null;
    setPos(null);
    startDirect();
    try {
      // the pad's pending write would land after the aim and undo it: dropped, the one on the wire awaited
      await sender.drop();
      const reply = await cmd<AimReply>("position.aim", { ...aimTarget, zone: zone.id });
      const unreachable = (reply?.results ?? []).flatMap((r) => (r.error ? [{ fixture: r.fixture, error: r.error, ...(r.unplaced ? { unplaced: true as const } : {}) }] : []));
      const said = leftOut(t, zone.name, { refused: reply.refused ?? [], unreachable }, nameOfHead).concat(aimMisses(t, reply.results, nameOfHead));
      if (said.length) showLockToast(said.join(" · "));
      // a head that went there: the pad follows it (and the Show page keeps it adjusted); none moved, nothing to follow
      if ((reply?.results ?? []).some((r) => !r.error)) {
        markGesture();
        onMovedRef.current?.();
      }
    } catch (error) {
      const refused = error instanceof ApiError ? error.detail?.refused : undefined;
      const said = Array.isArray(refused) ? leftOut(t, zone.name, { refused: refused.filter((id): id is string => typeof id === "string") }, nameOfHead) : [];
      showLockToast(said.length ? said.join(" · ") : (error as Error).message);
    } finally {
      endDirect();
    }
    refresh();
  };
  refusedRef.current = setRefusedIds;
  // the names first: a narrow cell cuts the end of the line, never who stayed in place
  const refusal = refusedIds.length ? (refusedIds.length === 1 ? t.motionLock.padRefusedOne : t.motionLock.padRefused).replace("{names}", () => refusedIds.map(nameOfHead).join(", ")) : "";
  const statusLine = confirmation || refusal;
  /** The pad's lock line, short (the layers line already says « Verrou »): all hard, some hard (they stay), or soft (the pad is still free). */
  const lockChip = allHard
    ? { level: "hard", text: `🔒🔒 ${t.motionLock.padHard}` }
    : hardCount > 0
      ? { level: "hard", text: `🔒🔒 ${(hardCount === 1 ? t.motionLock.padSomeHardOne : t.motionLock.padSomeHard).replace("{n}", String(hardCount))}` }
      : softCount > 0
        ? { level: "soft", text: `🔒 ${scopedHeads.length > 1 ? (softCount === 1 ? t.motionLock.padSoftOne : t.motionLock.padSoftMany.replace("{n}", String(softCount))) : t.motionLock.padSoft}` }
        : null;
  // decision V4: heads held by the global lock are unfrozen from the top bar, not here; the pad's « Défiger » is only for
  // the head's or the group's own lock
  const globalHard = lockView?.lock.level === "hard";
  const unfreeze = (): void => {
    if (inert) return;
    // someone may be up by a head: a second press, as for a look marked « À confirmer »; the target as it was when armed
    const fire = armUnfreeze("unfreeze", cloneTarget(targetRef.current));
    if (fire) void cmd("motion.unfreeze", { ...fire.payload, ...(requireStandby ? { requireStandby: true } : {}) }).then(refresh, (error: Error) => { if (!liveRefused(error)) onErrorRef.current(error.message); });
  };

  useEffect(() => {
    // « Rendre la main » turning disabled under the focus (used within the last second) must not drop it to the page:
    // the pad itself takes it, never « Retour au repos », which a second press would trigger by mistake.
    if (canRelease || Date.now() - releaseFocusAt.current > RELEASE_FOCUS_MS) return;
    releaseFocusAt.current = 0;
    const active = document.activeElement;
    if (active !== releaseButton.current && active !== document.body && active !== null) return;
    pad.current?.focus({ preventScroll: true });
  }, [canRelease]);

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (disabled || inert) return;
    if (event.key === "Enter" && hasZones) {
      // the keyboard's tap (decision P-a): the head onto the aiming point of the zone it points at
      event.preventDefault();
      event.stopPropagation();
      const pointed = shown ?? firstSent;
      const zone = pointed ? zoneAtPad(pointed) : undefined;
      if (zone) void aimAtZone(zone);
      else setKeyboardHint(t.zoneAim.noZoneHere);
      return;
    }
    const axis = event.key === "ArrowLeft" || event.key === "ArrowRight" ? "pan" : event.key === "ArrowUp" || event.key === "ArrowDown" ? "tilt" : undefined;
    if (event.key !== "Home" && !axis) return;
    // a correction pad: a hundredth of the pad (Shift a tenth, Alt one real step of the output); else 1 % of the travel (Shift 10 %)
    const step = span && axis ? arrowStep(span, axis, { shift: event.shiftKey, finest: event.altKey }) : event.shiftKey ? 0.1 : 0.01;
    event.preventDefault();
    event.stopPropagation(); // the stage plan's arrows (turn, nudge) are not for the pad
    // Until the scope is resolved the pad does not know its heads: an arrow would send the centre to whatever it targets.
    if (!loaded || !scopedHeads.length) return;
    if (event.key === "Home") {
      keyBurst.current = null;
      send(span ? padCenter(span) : { pan: 0.5, tilt: 0.5 }); // explicit manual centre (a correction pad's: the computed aim), unlike return-to-rest
      return;
    }
    if (!axis) return;
    const delta = event.key === "ArrowLeft" || event.key === "ArrowDown" ? -step : step;
    const now = Date.now();
    const burst = keyBurst.current && now - keyBurst.current.at < KEY_BURST_MS ? keyBurst.current : null;
    if (many && (burst || !sameSent)) {
      // Mixed heads must never jump to a common centre: offset each from its own base (sent, then this burst's own).
      if (!burst && scopedHeads.some((h) => !h.sent)) {
        setKeyboardHint(t.motionKeyboardWaiting);
        return;
      }
      const base = burst?.base ?? new Map(scopedHeads.map((h) => [h.id, h.sent!] as const));
      const next = new Map<string, Position>();
      for (const h of scopedHeads) {
        const from = base.get(h.id) ?? h.sent;
        if (from) next.set(h.id, { ...from, [axis]: moved(axis, from[axis] + delta) });
      }
      keyBurst.current = { base: next, at: now };
      sendBatch([...next].map(([id, point]) => ({ target: { fixtures: [id] }, point })), null);
      return;
    }
    keyBurst.current = null;
    const at = pos ?? (sameManual ? firstManual : null) ?? (sameSent ? firstSent : null) ?? (span ? padCenter(span) : { pan: 0.5, tilt: 0.5 });
    send({ ...at, [axis]: moved(axis, at[axis] + delta) });
  };

  const zoneStates = (z: ProjectedZone): string[] => zoneStateTexts(t.zoneAim, z);

  const legend = (
    <ul className="xy-legend" aria-label={t.motionLegend}>
      {LAYER_ORDER.map((layer) => (
        <li key={layer} data-layer={layer}>
          <i className="layer-mark" aria-hidden="true" />
          {t.motionLayerNames[layer]}
        </li>
      ))}
    </ul>
  );

  const infoBubble = (
    <details
      ref={info}
      className="xy-release-info"
      onToggle={(event) => setInfoOpen(event.currentTarget.open)}
      onBlur={(event) => {
        // Focus leaving the bubble (Tab past it) closes it, like a press outside does. React bubbles the body's blur
        // here through the portal; the DOM check covers both parts.
        const details = event.currentTarget;
        if (details.open && !inBubble(event.relatedTarget as Node | null)) details.open = false;
      }}
    >
      <summary
        aria-label={t.releaseTopInfo}
        aria-controls={infoOpen ? infoId : undefined}
        onKeyDown={(event) => {
          // The body lives at the end of the page: Tab from the « i » goes into it when it has to be scrolled.
          if (event.key !== "Tab" || event.shiftKey || !infoOpen || !infoScrolls || !infoBody.current) return;
          event.preventDefault();
          infoBody.current.focus();
        }}
      >
        i
      </summary>
      {infoOpen &&
        createPortal(
          // focusable: a press on its text keeps the focus inside, so it does not read as leaving the bubble; in the
          // Tab order only when its text overflows, to scroll it with the arrows
          <div
            ref={infoBody}
            id={infoId}
            className="xy-info-body"
            tabIndex={infoScrolls ? 0 : -1}
            onKeyDown={(event) => {
              if (event.key !== "Tab") return;
              // Back to the « i »; on Tab, the browser then moves on from it to the pad's next control.
              const details = info.current;
              const summary = details?.querySelector("summary");
              if (!summary) return;
              if (!event.shiftKey && details?.open) {
                details.open = false;
                if (infoBody.current) infoBody.current.tabIndex = -1;
              }
              summary.focus();
              if (event.shiftKey) event.preventDefault();
            }}
          >
            {axisRows.map((row) => (
              <p key={row.axes.join(" ")}>{rowText(row)}</p>
            ))}
            <p>{remainingText}</p>
            {claims.map((claim) => (
              <p key={claim.owner} className="hint">{claimText(claim)}</p>
            ))}
            <p>{t.releaseTopHelp}</p>
            <p>{t.padDotsHelp}</p>
            {legend}
          </div>,
          document.body,
        )}
    </details>
  );

  return (
    <div
      ref={root}
      className={`xy fill${dragging ? " dragging" : ""}`}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (inPad(event.relatedTarget as Node | null)) return;
        setFocused(false);
        // The button blurred because it turned disabled is not the focus leaving: the effect below hands it to the pad.
        const button = releaseButton.current;
        if ((event.target as Element) !== button || !button?.disabled) releaseFocusAt.current = 0;
      }}
    >
      <div
        ref={pad}
        className="pad"
        role="slider"
        aria-label={label ?? t.heads}
        aria-valuemin={span ? -span.half : 0}
        aria-valuemax={span ? span.half : 100}
        aria-valuenow={sameSent && firstSent ? (span ? Math.round(offsetDeg(span, firstSent).pan * 100) / 100 : Math.round(firstSent.pan * 100)) : undefined}
        aria-describedby={`${hintId} ${statusId}${hasZones ? ` ${zonesId}` : ""}`}
        aria-valuetext={
          sameSent && firstSent
            ? span
              ? `pan ${positionText(firstSent, ", tilt ")}`
              : `pan ${Math.round(firstSent.pan * 100)} %, tilt ${Math.round(firstSent.tilt * 100)} %`
            : firstSent
              ? t.motionMixed
              : "—"
        }
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        onKeyDown={onKeyDown}
        onPointerDown={(event) => {
          // another pointer is ignored (a second finger, a mouse click over a finger); a mouse press while a mouse drag seems on
          // (its release was lost) starts afresh
          // the main button only: a right or middle press opens a menu, it aims nothing
          if (disabled || event.button !== 0 || (activePointer.current !== null && !(event.pointerType === "mouse" && activePointerType.current === "mouse"))) return;
          event.preventDefault();
          pad.current?.focus({ preventScroll: true });
          dragRect.current = event.currentTarget.getBoundingClientRect();
          activePointer.current = event.pointerId;
          activePointerType.current = event.pointerType;
          keyBurst.current = null;
          event.currentTarget.setPointerCapture(event.pointerId);
          holdPageScroll();
          const at = fromEvent(event);
          // in an aiming zone (Alt / Option and « Point exact » aside): a tap, unless it turns into a drag
          const zone = hasZones && !exact && !event.altKey ? zoneAtPad(at) : undefined;
          tap.current = zone ? { zone, x: event.clientX, y: event.clientY } : null;
          if (zone) return;
          setDragging(true);
          send(at);
        }}
        onPointerMove={(event) => {
          if (activePointer.current !== event.pointerId || disabled) return;
          const pending = tap.current;
          if (pending) {
            if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < TAP_SLOP_PX) return;
            tap.current = null;
            setDragging(true);
          }
          send(fromEvent(event));
        }}
        onMouseDown={(event) => event.preventDefault()} // Safari / Firefox: no text-selection autoscroll from a press here
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onLostPointerCapture={endPointer}
      >
        {!zoomView && <span className="cross" />}
        {allHard && (
          <span className="xy-lock-mark" aria-hidden="true">
            🔒🔒
          </span>
        )}
        {restControls && head && <span className="rest-dot" data-testid="xy-rest-dot" aria-hidden="true" style={{ left: `${placed(head.rest).pan * 100}%`, top: `${(1 - placed(head.rest).tilt) * 100}%` }} />}
        {pos && (!sameSent || !(span ? onGrid(pos, firstSent) : samePoint(pos, firstSent))) && (
          <span className="dot requested" data-testid="xy-requested-dot" aria-hidden="true" style={{ left: `${placed(pos).pan * 100}%`, top: `${(1 - placed(pos).tilt) * 100}%` }} />
        )}
        {scopedHeads.map((h) => {
          const point = h.sent;
          if (!point) return null;
          const layer = topLayer(h);
          return (
            <span
              key={h.id}
              className={`dot ${layer === "manual" ? "manual" : "remote"}`}
              data-testid="xy-sent-dot"
              data-fixture={h.id}
              data-layer={layer}
              aria-hidden="true"
              style={{ left: `${placed(point).pan * 100}%`, top: `${(1 - placed(point).tilt) * 100}%` }}
            />
          );
        })}
        {/* over the dots: the head's dot never hides the outline it sits on */}
        {hasZones && drawn.length > 0 && <ZoneOutlines zones={drawn} size={padSize} view={zoomView ?? WHOLE_PAD} zoomed={Boolean(zoomView)} />}
      </div>
      <span id={hintId} className="sr-only">{t.padKeysHelp} {t.padDotsHelp}</span>
      {hasZones && (
        <span id={zonesId} className="sr-only" data-testid="xy-zones-text">
          {`${t.zoneAim.projected.replace("{name}", () => label ?? t.heads)}${t.colon} ${projected
            .map((z) => {
              const states = zoneStates(z);
              return states.length ? `${z.name} (${states.join(", ")})` : z.name;
            })
            .join(", ")}. ${t.zoneAim.projectedHelp}`}
        </span>
      )}
      <div className="xy-status" aria-live={focused || restControls ? "polite" : undefined} aria-atomic="true">
        <div className="xy-heading">
          <label>{label ?? t.heads}</label>
          {lockChip && (
            <small className="xy-lock-chip" data-level={lockChip.level} data-testid="xy-lock">
              {lockChip.text}
            </small>
          )}
          <small className="xy-position">{shown ? positionText(shown, " / ") : "—"}</small>
          <span id={statusId} className="xy-layers" role="group" aria-label={t.motionLayerStatus}>
            {axisRows.map((row) => {
              const errors = [...new Set(row.axes.flatMap(axisErrors))]; // pan and tilt held for the same reason: said once
              return (
                <span key={row.axes.join(" ")} data-axis={row.axes.join(" ")} data-layer={row.chips.length === 1 ? row.chips[0]!.layer : "mixed"} title={[rowText(row), ...errors].join("\n")}>
                  {`${axisName(row.axes)}${t.colon}`.replace(/ /g, "\u00a0")}{"\u00a0"}
                  {row.chips.map((chip, i) => (
                    <span key={chip.text} className="xy-chip" data-layer={chip.layer}>
                      {i > 0 && <span aria-hidden="true"> · </span>}
                      <i className="layer-mark" aria-hidden="true" />
                      {chipText(chip, row.chips)}
                    </span>
                  ))}
                  {errors.map((error) => <span key={error} className="error"> {error}</span>)}
                </span>
              );
            })}
          </span>
        </div>
        <div className="xy-detail">
          <small className="xy-layer-count">{remainingText}</small>
          {!compact && infoBubble}
          <span className="xy-masked hint" aria-hidden={!statusLine && !claims.length && !keyboardHint} title={statusLine || maskedFull || undefined}>
            <span className="xy-masked-line" aria-hidden={!statusLine && claims.length > 0 ? true : undefined}>
              {statusLine ? (
                <span className="xy-masked-name" data-testid={refusal && !confirmation ? "xy-refused" : undefined}>{statusLine}</span>
              ) : masked ? (
                <>
                  {masked.counts && <span className="xy-masked-count">{`${masked.counts} · `}</span>}
                  <span className="xy-masked-name">{masked.name}</span>
                  {more && <span className="xy-masked-count">{more}</span>}
                </>
              ) : (
                !keyboardHint && " "
              )}
              {keyboardHint && <span className="xy-masked-name">{` ${keyboardHint}`}</span>}
            </span>
            {!statusLine && claims.length > 0 && <span className="sr-only">{maskedFull}</span>}
          </span>
        </div>
      </div>
      {restControls && legend}
      <div className="row xy-actions">
        {allHard && globalHard && (
          <small className="hint xy-lock-why" data-testid="xy-lock-global">
            {scopedHeads.length > 1 ? t.motionLock.padGlobalMany : t.motionLock.padGlobal}
          </small>
        )}
        {allHard && !globalHard && !disabledByCaller && lockRights.position && (
          <button className={`xy-unfreeze${unfreezeArmed ? " armed" : ""}`} data-testid="xy-unfreeze" title={t.motionLock.helpHard} onClick={unfreeze} {...noKeyRepeat}>
            {unfreezeArmed ? t.motionLock.pressAgain : t.motionLock.unfreeze}
          </button>
        )}
        {allHard && !globalHard && !lockRights.position && <small className="hint xy-lock-why">{needRight(t, "commands:position")}</small>}
        {!allHard && (
        <>
        <button
          ref={releaseButton}
          title={t.releaseTopHelp}
          disabled={disabled || noHead || !canRelease}
          onFocus={() => {
            releaseFocusAt.current = Date.now();
          }}
          onClick={() => {
            releaseFocusAt.current = Date.now();
            void runMotion("position.releaseTop");
          }}
        >
          {t.releaseTop}
        </button>
        <button title={t.homeHeadsHelp} disabled={disabled || noHead} onClick={() => void runMotion("position.home")}>
          {t.homeHeads}
        </button>
        </>
        )}
        {restControls && fixture && (
          <>
            <button
              title={t.setRestHelp}
              // the rest position is the show's, not a move: the lock leaves it free (the server does too)
              disabled={disabledByCaller || !head?.sent}
              onClick={() => {
                const currentSent = head?.sent;
                if (currentSent) void runMotion("position.rest.set", { fixtures: [fixture], pan: currentSent.pan, tilt: currentSent.tilt });
              }}
            >
              {t.setRest}
            </button>
            <button title={t.clearRestHelp} disabled={disabledByCaller || !head?.rest.set} onClick={() => void runMotion("position.rest.clear", { fixtures: [fixture] })}>
              {t.clearRest}
            </button>
          </>
        )}
        {savePosition && (
          // saving captures, it moves nothing: offered under a hard lock too
          <PadSavePosition
            scope={{ group: fixture ? undefined : group, groupName: savePosition.groupName, heads: scopedHeads.map((h) => ({ id: h.id, name: h.name ?? h.id })) }}
            allowed={savePosition.allowed && loaded}
            deniedTitle={savePosition.deniedTitle}
            inert={inert}
            compact={compact}
            whenIdle={whenIdle}
          />
        )}
        {compact && infoBubble}
      </div>
      {zonesOn && projection.reason === "no-position" && (
        <small className="hint xy-zone-unplaced" data-testid="xy-zones-unplaced">
          {t.zoneAim.padUnplaced}
        </small>
      )}
      {hasZones && (
        <>
          <div className="row xy-zone-tools">
            <button type="button" className={exact ? "on" : undefined} aria-pressed={exact} title={t.zoneAim.padExactHelp} data-testid="xy-zone-exact" onClick={() => setExact((on) => !on)}>
              {t.zoneAim.exact}
            </button>
            <button type="button" className={zoomed && drawn.length > 0 ? "on" : undefined} aria-pressed={zoomed && drawn.length > 0} title={t.zoneAim.padZoomHelp} disabled={!drawn.length} data-testid="xy-zone-zoom" onClick={() => setZoomed((on) => !on)}>
              {t.zoneAim.padZoom}
            </button>
          </div>
          {/* the legend of the pad's zones, one line each, that sends the head there (decisions P-b, U1) */}
          <div className="xy-zone-chips xy-zone-legend" role="group" aria-label={t.zoneAim.padLegend} data-testid="xy-zone-legend">
            {projected.map((z) => {
              const states = zoneStates(z);
              const miss = z.missBy === undefined ? undefined : estimatedMiss(t, z.missBy);
              const title = z.aim ? t.zoneAim.padChipHelp : t.zoneAim.padChipFails;
              return (
                <button
                  key={z.id}
                  type="button"
                  className="xy-zone-chip"
                  data-zone={z.id}
                  data-reach={z.reach}
                  disabled={disabled || !scopedHeads.length}
                  title={[title.replace("{name}", () => z.name), miss].filter(Boolean).join(" · ")}
                  style={{ "--zone-color": z.color ?? "var(--aim-color)" } as React.CSSProperties}
                  onClick={() => void aimAtZone(z)}
                >
                  <i className={`zone-chip-mark${z.reach === "full" ? "" : " dashed"}`} aria-hidden="true" />
                  {z.name}
                  {states.length > 0 && <small className="zone-chip-state">{states.join(", ")}</small>}
                  {miss && <small className="zone-chip-state zone-chip-miss">{miss}</small>}
                </button>
              );
            })}
            {projected.some((z) => z.reach === "partial") && <small className="hint xy-zone-dashed">{t.zoneAim.padDashed}</small>}
          </div>
        </>
      )}
      {zones && zones.length > 0 && (
        <div className="xy-zone-chips" role="group" aria-label={t.zoneAim.chips} data-testid="xy-zone-chips">
          {zones.map((zone) => (
            <button
              key={zone.id}
              type="button"
              className="xy-zone-chip"
              data-zone={zone.id}
              disabled={disabled || !scopedHeads.length}
              title={t.zoneAim.chipHelp.replace("{name}", () => zone.name)}
              style={{ "--zone-color": zone.color ?? "var(--aim-color)" } as React.CSSProperties}
              onClick={() => void aimAtZone(zone)}
            >
              <i className="zone-chip-mark" aria-hidden="true" />
              {zone.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The aiming zones as one head sees them (T27, lot 5), over its pad: each outline in its colour (a dark colour with a light
 * rim; a dashed run is part of a zone partly out of reach), its aiming point circled. A name is written next to its own
 * outline only (`placeLabels`, clear of the aiming points), never nearer to another zone's outline than to its own:
 * otherwise only the legend under the pad names it. Over the dots, never in the way of a gesture (no pointer events).
 * `view`: the part of the pad shown (« Zoom sur les zones »).
 */
function ZoneOutlines({ zones, size, view, zoomed }: { zones: readonly ProjectedZone[]; size: { w: number; h: number }; view: PadView; zoomed: boolean }): ReactElement {
  const inView = (p: readonly [number, number]): [number, number] => toView(view, p[0], p[1]);
  const at = (p: readonly [number, number]): { x: number; y: number } => {
    const [x, y] = inView(p);
    return { x: x * size.w, y: (1 - y) * size.h };
  };
  const outlinePx = new Map(zones.map((z) => [z.id, z.paths.flat().map(at)]));
  /** The distance (px) from a point to a zone's drawn outline (its points, sampled every 10 cm on the stage). */
  const nearest = (id: string, x: number, y: number): number => Math.min(...(outlinePx.get(id) ?? []).map((p) => Math.hypot(p.x - x, p.y - y)));
  const place = new Map(
    zones.map((z) => {
      const pts = outlinePx.get(z.id)!;
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      const width = textWidth(z.name, ZONE_LABEL_PX) + ZONE_LABEL_PX; // the colour dot before the name
      const x = Math.min(Math.max((Math.min(...xs) + Math.max(...xs)) / 2, width / 2), Math.max(width / 2, size.w - width / 2));
      return [z.id, { x, width, below: Math.max(...ys) + ZONE_LABEL_PX * 1.3, above: Math.min(...ys) - ZONE_LABEL_PX * 0.4 }] as const;
    }),
  );
  const marks = zones.flatMap((z) => (z.aim ? [{ id: `#aim-${z.id}`, ...at(z.aim) }] : []));
  const labels = new Map<string, number>();
  if (size.w > 0) {
    const placed = placeLabels(
      [
        // the aiming points first: no name over one (the head's dot lands there)
        ...marks.map((m) => ({ id: m.id, x: m.x, below: m.y + ZONE_LABEL_PX * 0.4, above: m.y + ZONE_LABEL_PX * 0.4, width: ZONE_LABEL_PX * 1.4 })),
        ...zones.map((z) => ({ id: z.id, ...place.get(z.id)! })),
      ],
      ZONE_LABEL_PX,
    );
    for (const z of zones) {
      const y = placed.get(z.id);
      if (y === undefined) continue;
      const { x, width } = place.get(z.id)!;
      const middle = y - ZONE_LABEL_PX * 0.35;
      // within the pad, and nearer to its own outline than to any other's (measured at its middle and both ends)
      if (y - ZONE_LABEL_PX > size.h || y < 0) continue;
      const own = Math.min(...[x - width / 2, x, x + width / 2].map((px) => nearest(z.id, px, middle)));
      const other = Math.min(Infinity, ...zones.filter((o) => o.id !== z.id).flatMap((o) => [x - width / 2, x, x + width / 2].map((px) => nearest(o.id, px, middle))));
      if (own <= other) labels.set(z.id, y);
    }
  }
  const points = (path: readonly [number, number][]) =>
    path
      .map((p) => {
        const [x, y] = inView(p);
        return `${x},${1 - y}`;
      })
      .join(" ");
  const halo = (z: ProjectedZone): boolean => z.color !== undefined && textOn(z.color) === "#ffffff";
  return (
    <>
      <svg className={zoomed ? "xy-zones zoomed" : "xy-zones"} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true" data-testid="xy-zones">
        {zones.map((z) => (
          <g key={z.id} data-zone={z.id} data-reach={z.reach} style={{ "--zone-color": z.color ?? "var(--aim-color)" } as React.CSSProperties}>
            {/* a dark colour of its own: a light rim under it keeps it visible on the dark pad */}
            {halo(z) && z.paths.map((path, i) => (z.closed ? <polygon key={`h${i}`} className="halo" points={points(path)} /> : <polyline key={`h${i}`} className="halo" points={points(path)} />))}
            {z.paths.map((path, i) => (z.closed ? <polygon key={i} points={points(path)} /> : <polyline key={i} points={points(path)} />))}
          </g>
        ))}
      </svg>
      {zones.map((z) => {
        const a = z.aim ? at(z.aim) : undefined;
        const y = labels.get(z.id);
        const x = place.get(z.id)!.x;
        const style = { "--zone-color": z.color ?? "var(--aim-color)" } as React.CSSProperties;
        const shownAim = a && a.x >= 0 && a.x <= size.w && a.y >= 0 && a.y <= size.h;
        return (
          <span key={z.id} className="xy-zone" data-zone={z.id} aria-hidden="true">
            {shownAim && <span className={halo(z) ? "xy-zone-aim halo" : "xy-zone-aim"} style={{ ...style, left: `${a.x}px`, top: `${a.y}px` }} />}
            {y !== undefined && (
              <span className={z.reach === "partial" ? "xy-zone-name partial" : "xy-zone-name"} style={{ ...style, left: `${x}px`, top: `${y - ZONE_LABEL_PX * 0.85}px`, fontSize: `${ZONE_LABEL_PX}px` }}>
                {z.name}
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}
