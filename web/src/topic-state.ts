/** What followTopic listens through: `control` of ws.ts in a page. */
export interface TopicStateDeps {
  control: {
    subscribe: (topic: string, handler: (data: unknown) => void) => () => void;
    onStatus: (fn: (up: boolean) => void) => () => void;
  };
}

/**
 * Follows a control topic and seeds it by `read` (a command, a route), at the start and whenever the live link comes up
 * (the hub does not replay a topic's last value). Reads are numbered as they start, like command-store.ts's `started`:
 * an answer is used only if it is the latest read and no event came since it started, so an older read never writes
 * after a newer one or after the topic. A read that failed is not retried here (`failed` hears it, unless an event or
 * a newer read came since): the next link-up or event brings the state. Returns the function that stops it.
 */
export function followTopic<T>(deps: TopicStateDeps, topic: string, read: () => Promise<T>, set: (value: T) => void, failed?: (error: unknown) => void): () => void {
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
        if (number === started && heard === before) failed?.(error); // an event since, or a newer read: the state is known or on its way
      },
    );
  };
  const off = deps.control.subscribe(topic, (data) => {
    heard++;
    set(data as T);
  });
  const offStatus = deps.control.onStatus((up) => up && start());
  start();
  return () => {
    started++; // a read still out must not write once stopped: another subscription may have written since
    off();
    offStatus();
  };
}
