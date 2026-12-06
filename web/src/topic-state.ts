/** What followTopic listens through: `control` of ws.ts in a page. */
export interface TopicStateDeps {
  control: {
    subscribe: (topic: string, handler: (data: unknown) => void, params?: unknown, afterSubscribe?: () => void) => () => void;
    onStatus: (fn: (up: boolean) => void) => () => void;
  };
}

/** What followTopic tells its caller besides the values. */
export interface TopicHooks {
  failed?: (error: unknown) => void;
  lost?: () => void;
}

/**
 * Follows a control topic and seeds it by `read` (a command, a route), at the start, on link-up and once a subscription added to a live link is acknowledged
 * (the hub does not replay a topic's last value). Reads are numbered as they start, like command-store.ts's `started`:
 * an answer is used only if it is the latest read and no event came since it started, so an older read never writes
 * after a newer one or after the topic. A read that failed is not retried here (`failed` hears it, unless an event or
 * a newer read came since): the next link-up or event brings the state. When the link drops, `lost` hears it and every
 * read still out is dropped (it was started on the other side of the cut): the state is not known to be current until
 * the link is back. Returns the function that stops it.
 */
export function followTopic<T>(deps: TopicStateDeps, topic: string, read: () => Promise<T>, set: (value: T) => void, hooks: TopicHooks = {}): () => void {
  let started = 0;
  let heard = 0;
  const start = (): void => {
    const number = ++started;
    const before = heard;
    void read().then(
      (value) => {
        if (number === started && heard === before) set(value);
      },
      (error: unknown) => {
        if (number === started && heard === before) hooks.failed?.(error); // an event since, or a newer read: the state is known or on its way
      },
    );
  };
  const off = deps.control.subscribe(topic, (data) => {
    heard++;
    set(data as T);
  }, undefined, start);
  const offStatus = deps.control.onStatus((up) => {
    if (up) start();
    else {
      started++; // the reads out were made before the cut
      hooks.lost?.();
    }
  });
  start();
  return () => {
    started++; // a read still out must not write once stopped: another subscription may have written since
    off();
    offStatus();
  };
}
