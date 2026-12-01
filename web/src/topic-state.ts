/** What followTopic reads and listens through: `cmd` of api.ts and `control` of ws.ts in a page. */
export interface TopicStateDeps {
  cmd: <T>(name: string, args?: unknown) => Promise<T>;
  control: {
    subscribe: (topic: string, handler: (data: unknown) => void) => () => void;
    onStatus: (fn: (up: boolean) => void) => () => void;
  };
}

/**
 * Follows a control topic and seeds it by a read of `command`, at the start and whenever the live link comes up (the hub
 * does not replay a topic's last value). Reads are numbered as they start, like command-store.ts's `started`: an answer
 * is used only if it is the latest read and no event came since it started, so an older read never writes after a newer
 * one or after the topic. A read that failed is not retried here: the next link-up or event brings the state. Returns
 * the function that stops it.
 */
export function followTopic<T>(deps: TopicStateDeps, topic: string, command: string, set: (value: T) => void): () => void {
  let started = 0;
  let heard = 0;
  const read = (): void => {
    const number = ++started;
    const before = heard;
    void deps.cmd<T>(command).then(
      (value) => {
        if (number === started && heard === before) set(value);
      },
      () => undefined,
    );
  };
  const off = deps.control.subscribe(topic, (data) => {
    heard++;
    set(data as T);
  });
  const offStatus = deps.control.onStatus((up) => up && read());
  read();
  return () => {
    started++; // a read still out must not write once stopped: another subscription may have written since
    off();
    offStatus();
  };
}
