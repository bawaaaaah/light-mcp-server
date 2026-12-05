import { useCallback, useEffect, useRef, useState } from "react";
import { cmd } from "../api";
import { chaseTooFast, flashesTooFast, frameAt, mergeFrames, planAsk, PlayClock, stepForChase, VISU_FINE_SPAN, VISU_FINE_STEP, VISU_SPAN, waitAfter, windowAt, type FramesWindow } from "../visualizer";
import { useFreezeFast } from "./usePreviewSettings";
import type { LookFrame } from "../../../src/plugins/light/show/look-frames";

/** Frames shown per second at most: the plan is redrawn no more often. */
const SHOWN_PER_SECOND = 30;
/** The default time source: one function, so that the callbacks built on it keep their identity from render to render. */
const performanceNow = (): number => performance.now();

/** « Seul »: the look alone and at full; « Avec ce qui joue »: over what plays now (look.frames `mode`). */
export type VisualizerMode = "alone" | "live";

export interface LookFrames {
  /** The frame of the moment (none before the first answer, nor without a draft). */
  frame: LookFrame | undefined;
  playing: boolean;
  /** Frames for the current edit not there yet. */
  loading: boolean;
  /** Why the server refused the frames of this edit (said in the visualizer, as the preview says its own), or "". */
  error: string;
  /** What the frames say about the look (an unknown zone, a palette gone…), kept with the frames. */
  warnings: string[];
  /** Kept on its start: a look that flashes too fast, with « Aperçus sans flash » on. */
  frozen: boolean;
  /** A chase faster than the frames show. */
  tooFast: boolean;
  toggle: () => void;
  restart: () => void;
}

interface Reply {
  frames: LookFrame[];
  errors: string[];
  bpm: number;
  partial: boolean;
}

/**
 * The look editor's visualizer in time (docs/specs/ui-dashboards.md, « Visualiser »): the draft's frames asked of the
 * server (`look.frames`) 250 ms after the last edit, then window after window while it plays, and the frame of the
 * moment. The draft keeps the clock: an edit is seen at once where the look is, not from its start; the tempo of the
 * first answer is kept until « Depuis le début ». A window cut short by the server's budget goes on from its last frame.
 * Asks keep the server's gap (25 ms after an answer); a refusal waits 50 ms when the server was busy, 1 s otherwise, then
 * the window of the moment is asked afresh on a timer bound to that edit, paused or not. Another mode drops the frames
 * of the one before at once; no draft (`null`) drops them and asks nothing. Nothing is animated while paused, frozen (a
 * look that flashed more than 3 times within a second of the frames received, kept until the next edit), or the tab
 * hidden; unmounted, everything stops. `now`: the time source (milliseconds), injectable.
 */
export function useLookFrames(draft: unknown, mode: VisualizerMode, now: () => number = performanceNow): LookFrames {
  const clock = useRef<PlayClock>(null);
  clock.current ??= new PlayClock(now);
  const frames = useRef<LookFrame[]>([]);
  /** The edit the frames held belong to: an answer for an older one is dropped. */
  const revision = useRef(0);
  const asking = useRef<string | null>(null);
  /** Until when (ms, `now`) nothing is asked: the gap after an answer, a refusal's delay (waitAfter). */
  const blockedUntil = useRef(0);
  /** The tempo of the first answer, kept until the start again. */
  const bpm = useRef<number | undefined>(undefined);
  const step = useRef<{ step: number; span: number }>({ step: 0.1, span: VISU_SPAN });
  const [frame, setFrame] = useState<LookFrame>();
  const [playing, setPlaying] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [freezeFast] = useFreezeFast();
  const [fast, setFast] = useState(false);
  const [tooFast, setTooFast] = useState(false);
  const frozen = freezeFast && fast;
  const shownAt = useRef(-1);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  /** Whether the look flashed too fast in this edit: kept until the next edit (never unfrozen by a calmer window). */
  const fastRef = useRef(false);
  /** The mode the frames held belong to. */
  const shownMode = useRef(mode);
  /** An edit asked while a request was out: sent when it comes back. */
  const queued = useRef<FramesWindow | undefined>(undefined);
  /** One timer for a delayed ask (a gap, a retry), bound to the edit that set it. */
  const timer = useRef<number | undefined>(undefined);
  const later = useCallback((fn: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      fn();
    }, ms);
  }, []);
  const cancelLater = useCallback(() => window.clearTimeout(timer.current), []);

  const show = useCallback((force = false) => {
    const t = clock.current!.time();
    const slot = Math.floor(t * SHOWN_PER_SECOND);
    if (!force && slot === shownAt.current) return;
    shownAt.current = slot;
    setFrame(frameAt(frames.current, t));
  }, []);

  /** Asks a window for the current edit; `replace`: a new edit (or the start again), whose frames replace the others. */
  const ask = useCallback((w: FramesWindow, replace: boolean): void => {
    if (draftRef.current === null) return;
    // the server's gap after an answer, a busy server's short wait, a refusal's longer one: the ask waits, on its timer
    const wait = blockedUntil.current - now();
    if (wait > 0) {
      later(() => ask(w, replace), wait);
      return;
    }
    // one request at a time (the server refuses one too close to another): an edit while one is out goes after it
    if (asking.current !== null) {
      if (replace) queued.current = w;
      return;
    }
    const rev = replace ? ++revision.current : revision.current;
    const key = `${rev}:${w.from}`;
    asking.current = key;
    if (replace) setLoading(true);
    const window = { ...w, at: clock.current!.time(), ...(bpm.current === undefined ? {} : { bpm: bpm.current }) };
    void cmd<Reply>("look.frames", { look: draftRef.current, mode: modeRef.current, window })
      .then((reply) => {
        blockedUntil.current = now() + waitAfter({ ok: true });
        if (rev !== revision.current) return;
        bpm.current ??= reply.bpm;
        const held = replace ? reply.frames : mergeFrames(frames.current, reply.frames, clock.current!.time());
        // checked before it is shown, with the second held before it: a burst across two answers freezes it
        if (!fastRef.current && flashesTooFast(replace ? reply.frames : [...frames.current, ...reply.frames])) {
          fastRef.current = true;
          setFast(true); // kept on its start: the frames of the burst are never shown
          return;
        }
        frames.current = held;
        const fine = stepForChase(frames.current);
        step.current = fine === VISU_FINE_STEP ? { step: fine, span: VISU_FINE_SPAN } : { step: fine, span: VISU_SPAN };
        setTooFast(fine === VISU_FINE_STEP && chaseTooFast(frames.current));
        setLoading(false);
        setError("");
        setWarnings(reply.errors);
        show(true);
      })
      .catch((e: Error) => {
        const delay = waitAfter({ error: e.message });
        blockedUntil.current = now() + delay;
        if (rev !== revision.current) return;
        setLoading(false);
        setError(e.message);
        // asked again on a timer of its own, for this edit only: paused or not, never on every animation frame
        later(() => {
          if (rev === revision.current) ask(windowAt(clock.current!.time(), step.current.step, step.current.span), true);
        }, delay);
      })
      .finally(() => {
        if (asking.current === key) asking.current = null;
        const next = queued.current;
        queued.current = undefined;
        if (next) ask(next, true);
      });
  }, [show, now, later]);

  // an edit, or another mode (whose frames are not this one's: dropped at once): the window of the moment asked 250 ms
  // after the last change; no draft, no frames and nothing asked
  useEffect(() => {
    const otherMode = shownMode.current !== mode;
    shownMode.current = mode;
    ++revision.current;
    fastRef.current = false;
    setFast(false);
    setError("");
    if (otherMode || draft === null) {
      frames.current = [];
      setFrame(undefined);
      setWarnings([]);
    }
    if (draft === null) {
      cancelLater();
      setLoading(false);
      return;
    }
    setLoading(true);
    const debounce = window.setTimeout(() => ask(windowAt(clock.current!.time(), step.current.step, step.current.span), true), 250);
    return () => window.clearTimeout(debounce);
  }, [draft, mode, ask, cancelLater]);
  useEffect(() => cancelLater, [cancelLater]);

  // a look kept on its start (flashes): paused there
  useEffect(() => {
    if (!frozen) return;
    clock.current!.pause();
    clock.current!.seek(0);
    setPlaying(false);
    ask(windowAt(0, step.current.step, step.current.span), true); // its start, where it stays
  }, [frozen, ask]);

  // playing: one frame per animation frame (at most SHOWN_PER_SECOND drawn), the next window asked ahead; never hidden
  useEffect(() => {
    if (!playing || frozen || draft === null) return;
    let raf = 0;
    const tick = () => {
      const t = clock.current!.time();
      const next = planAsk(frames.current, t, now() < blockedUntil.current || asking.current !== null, step.current.step, step.current.span);
      if (next) ask(next.window, next.replace);
      show();
      raf = requestAnimationFrame(tick);
    };
    const start = () => {
      cancelAnimationFrame(raf);
      if (document.hidden) return;
      clock.current!.play();
      raf = requestAnimationFrame(tick);
    };
    const visibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(raf);
        clock.current!.pause(); // the look does not run on while nobody sees it
      } else start();
    };
    start();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [playing, frozen, draft === null, ask, show, now]); // eslint-disable-line react-hooks/exhaustive-deps -- only whether there is a draft

  const toggle = useCallback(() => {
    if (frozen) return;
    if (playing) clock.current!.pause();
    setPlaying(!playing);
  }, [frozen, playing]);

  /** From the launch again (the heads glide from their rest positions, the tempo read again). */
  const restart = useCallback(() => {
    clock.current!.seek(0);
    frames.current = [];
    bpm.current = undefined;
    blockedUntil.current = 0;
    ask(windowAt(0, step.current.step, step.current.span), true);
  }, [ask]);

  return { frame, playing: playing && !frozen && draft !== null, loading: loading && draft !== null, error, warnings, frozen, tooFast, toggle, restart };
}
