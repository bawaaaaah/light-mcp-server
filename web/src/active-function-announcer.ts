/**
 * Rate limit of what a screen reader is told while a value is dragged (docs/specs/groups-masters.md, « Fonction active »): a drag changes
 * the function many times a second, the reader hears at most one change per `intervalMs`, and the last one is always said (a trailing
 * edge), never an older one. The clock is injected: the timers of a test are its own.
 */
export interface Timers {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

export const realTimers: Timers = {
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface Announcer {
  /** The text now true: said at once when the last one is old enough, else kept for the end of the interval (the latest replaces an earlier one). */
  push: (text: string) => void;
  /** The drag is over: what waits is said now (the last function is always heard), and nothing is left due. */
  flush: () => void;
  /** Drops what waits, without saying it (the page left). */
  cancel: () => void;
}

export function createAnnouncer(say: (text: string) => void, intervalMs: number, timers: Timers = realTimers): Announcer {
  let said: string | undefined;
  let saidAt = -Infinity;
  let waiting: { text: string; handle: unknown } | undefined;
  const emit = (text: string): void => {
    said = text;
    saidAt = timers.now();
    say(text);
  };
  return {
    push(text) {
      if (waiting) {
        // a change is already due: the latest text takes its place, and if it is what was said last there is nothing left to say
        if (text === said) {
          timers.clearTimer(waiting.handle);
          waiting = undefined;
        } else waiting.text = text;
        return;
      }
      if (text === said) return;
      const wait = saidAt + intervalMs - timers.now();
      if (wait <= 0) return emit(text);
      const pending = { text, handle: undefined as unknown };
      pending.handle = timers.setTimer(() => {
        waiting = undefined;
        emit(pending.text); // never the text already said: a push of it takes the wait away
      }, wait);
      waiting = pending;
    },
    flush() {
      if (!waiting) return;
      const { text, handle } = waiting;
      timers.clearTimer(handle);
      waiting = undefined;
      emit(text); // idem
    },
    cancel() {
      if (waiting) timers.clearTimer(waiting.handle);
      waiting = undefined;
    },
  };
}
