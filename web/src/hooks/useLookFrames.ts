import { useCallback, useEffect, useRef, useState } from "react";
import { cmd } from "../api";
import { frameAt, mergeFrames, nextWindow, PlayClock, windowAt, type FramesWindow } from "../visualizer";
import type { LookFrame } from "../../../src/plugins/light/show/look-frames";

/** Frames shown per second at most: the plan is redrawn no more often. */
const SHOWN_PER_SECOND = 30;
/** How long a refused window waits before it is asked again (ms). */
const RETRY_MS = 2000;

export interface LookFrames {
  /** The frame of the moment (none before the first answer). */
  frame: LookFrame | undefined;
  playing: boolean;
  /** Frames for the current edit not there yet. */
  loading: boolean;
  /** Why the server refused the frames of this edit (said in the visualizer, as the preview says its own), or "". */
  error: string;
  toggle: () => void;
  restart: () => void;
}

/**
 * The look editor's visualizer in time (docs/specs/ui-dashboards.md, « Visualiser »): the draft's frames asked of the
 * server (`look.frames`) 250 ms after the last edit, then window after window while it plays, and the frame of the
 * moment. The draft keeps the clock: an edit is seen at once where the look is, not from its start. Nothing is
 * animated while paused, `frozen` (a look that flashes too fast, kept on its start), or the tab hidden; unmounted,
 * everything stops. A window the server refuses is asked again only 2 s later. `now`: the time source
 * (milliseconds), injectable.
 */
export function useLookFrames(draft: unknown, frozen: boolean, now: () => number = () => performance.now()): LookFrames {
  const clock = useRef<PlayClock>(null);
  clock.current ??= new PlayClock(now);
  const frames = useRef<LookFrame[]>([]);
  /** The edit the frames held belong to: an answer for an older one is dropped. */
  const revision = useRef(0);
  const asking = useRef<string | null>(null);
  const [frame, setFrame] = useState<LookFrame>();
  const [playing, setPlaying] = useState(!frozen);
  const [loading, setLoading] = useState(true);
  const shownAt = useRef(-1);
  /** The window refused for the current edit (its start), not asked again for RETRY_MS. */
  const refused = useRef<number | undefined>(undefined);
  const [error, setError] = useState("");
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const show = useCallback((force = false) => {
    const t = clock.current!.time();
    const slot = Math.floor(t * SHOWN_PER_SECOND);
    if (!force && slot === shownAt.current) return;
    shownAt.current = slot;
    setFrame(frameAt(frames.current, t));
  }, []);

  /** Asks a window for the current edit; `replace`: a new edit (or the start again), whose frames replace the others. */
  const ask = useCallback((w: FramesWindow, replace: boolean) => {
    const rev = replace ? ++revision.current : revision.current;
    const key = `${rev}:${w.from}`;
    if (!replace && asking.current === key) return;
    asking.current = key;
    if (replace) {
      setLoading(true);
      refused.current = undefined;
    }
    void cmd<{ frames: LookFrame[]; errors: string[] }>("look.frames", { look: draftRef.current, window: w })
      .then((reply) => {
        if (rev !== revision.current) return;
        frames.current = replace ? reply.frames : mergeFrames(frames.current, reply.frames, clock.current!.time());
        setLoading(false);
        setError("");
        show(true);
      })
      .catch((e: Error) => {
        if (rev !== revision.current) return;
        refused.current = w.from;
        // asked again a while later (a server back, a palette restored), never on every animation frame
        window.setTimeout(() => {
          if (rev === revision.current && refused.current === w.from) refused.current = undefined;
        }, RETRY_MS);
        setLoading(false);
        setError(e.message);
      })
      .finally(() => {
        if (asking.current === key) asking.current = null;
      });
  }, [show]);

  // an edit: asked 250 ms after the last one, where the clock is
  useEffect(() => {
    if (draft === null) return;
    const timer = window.setTimeout(() => ask(windowAt(clock.current!.time()), true), 250);
    return () => window.clearTimeout(timer);
  }, [draft, ask]);

  // a look kept on its start (flashes): paused there
  useEffect(() => {
    if (!frozen) return;
    clock.current!.pause();
    clock.current!.seek(0);
    setPlaying(false);
    show(true);
  }, [frozen, show]);

  // playing: one frame per animation frame (at most SHOWN_PER_SECOND drawn), the next window asked ahead; never hidden
  useEffect(() => {
    if (!playing || frozen) return;
    let raf = 0;
    const tick = () => {
      const t = clock.current!.time();
      const next = nextWindow(frames.current, t, refused.current);
      if (next) ask(next, false);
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
  }, [playing, frozen, ask, show]);

  const toggle = useCallback(() => {
    if (frozen) return;
    if (clock.current!.playing && playing) clock.current!.pause();
    setPlaying((p) => !p);
  }, [frozen, playing]);

  /** From the launch again (the heads glide from their rest positions). */
  const restart = useCallback(() => {
    clock.current!.seek(0);
    frames.current = [];
    ask(windowAt(0), true);
  }, [ask]);

  return { frame, playing: playing && !frozen, loading, error, toggle, restart };
}
