import { useCallback, useEffect, useRef, useState } from "react";
import { cmd } from "../api";
import { chaseTooFast, flashesTooFast, frameAt, mergeFrames, planAsk, PlayClock, stepForChase, VISU_FINE_SPAN, VISU_FINE_STEP, VISU_SPAN, windowAt, type FramesWindow } from "../visualizer";
import { useFreezeFast } from "./usePreviewSettings";
import type { LookFrame } from "../../../src/plugins/light/show/look-frames";

/** Frames shown per second at most: the plan is redrawn no more often. */
const SHOWN_PER_SECOND = 30;
/** The default time source: one function, so that the callbacks built on it keep their identity from render to render. */
const performanceNow = (): number => performance.now();
/** How long a refused window waits before it is asked again (ms). */
const RETRY_MS = 1000;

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
 * Nothing is asked while a refusal waits its delay (then the window of the moment, afresh), nor without a draft (`null`:
 * the frames are dropped). Nothing is animated while paused, frozen (a look that flashes too fast, measured on the frames
 * received), or the tab hidden; unmounted, everything stops. `now`: the time source (milliseconds), injectable.
 */
export function useLookFrames(draft: unknown, mode: VisualizerMode, now: () => number = performanceNow): LookFrames {
  const clock = useRef<PlayClock>(null);
  clock.current ??= new PlayClock(now);
  const frames = useRef<LookFrame[]>([]);
  /** The edit the frames held belong to: an answer for an older one is dropped. */
  const revision = useRef(0);
  const asking = useRef<string | null>(null);
  /** Until when (ms, `now`) nothing is asked: a refusal's delay. */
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

  const show = useCallback((force = false) => {
    const t = clock.current!.time();
    const slot = Math.floor(t * SHOWN_PER_SECOND);
    if (!force && slot === shownAt.current) return;
    shownAt.current = slot;
    setFrame(frameAt(frames.current, t));
  }, []);

  /** Asks a window for the current edit; `replace`: a new edit (or the start again), whose frames replace the others. */
  const ask = useCallback((w: FramesWindow, replace: boolean) => {
    if (draftRef.current === null) return;
    const rev = replace ? ++revision.current : revision.current;
    const key = `${rev}:${w.from}`;
    if (!replace && asking.current === key) return;
    asking.current = key;
    if (replace) setLoading(true);
    const window = { ...w, at: clock.current!.time(), ...(bpm.current === undefined ? {} : { bpm: bpm.current }) };
    void cmd<Reply>("look.frames", { look: draftRef.current, mode: modeRef.current, window })
      .then((reply) => {
        if (rev !== revision.current) return;
        bpm.current ??= reply.bpm;
        frames.current = replace ? reply.frames : mergeFrames(frames.current, reply.frames, clock.current!.time());
        const fine = stepForChase(frames.current);
        step.current = fine === VISU_FINE_STEP ? { step: fine, span: VISU_FINE_SPAN } : { step: fine, span: VISU_SPAN };
        setTooFast(fine === VISU_FINE_STEP && chaseTooFast(frames.current));
        if (replace) setFast(flashesTooFast(reply.frames));
        setLoading(false);
        setError("");
        setWarnings(reply.errors);
        show(true);
      })
      .catch((e: Error) => {
        if (rev !== revision.current) return;
        // asked again a while later (a server back, a palette restored, the preview busy), never on every animation frame
        blockedUntil.current = now() + RETRY_MS;
        setLoading(false);
        setError(e.message);
      })
      .finally(() => {
        if (asking.current === key) asking.current = null;
      });
  }, [show, now]);

  // an edit (or another mode): asked 250 ms after the last one, where the clock is; no draft, no frames and nothing asked
  useEffect(() => {
    if (draft === null) {
      ++revision.current;
      frames.current = [];
      setFrame(undefined);
      setLoading(false);
      setError("");
      setWarnings([]);
      return;
    }
    const timer = window.setTimeout(() => ask(windowAt(clock.current!.time(), step.current.step, step.current.span), true), 250);
    return () => window.clearTimeout(timer);
  }, [draft, mode, ask]);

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
