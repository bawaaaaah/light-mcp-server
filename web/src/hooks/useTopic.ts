import { useCallback, useEffect, useRef, useState } from "react";
import { cmd } from "../api";
import { control } from "../ws";
import { followTopic, type TopicHooks } from "../topic-state";
import { changesAny, type Domain } from "../../../src/plugins/light/commands/domains.js";

/** Latest value of a control topic: the events only, nothing is read at the mount (for a state, see useTopicState). */
export function useTopic<T>(topic: string, initial: T): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => control.subscribe(topic, (d) => setValue(d as T)), [topic]);
  return value;
}

/**
 * Like useTopic, but the value is also read with `command` when the page mounts and whenever the live link comes up
 * (topic-state.ts): the hub does not replay a topic's last value. It takes the topic's payload rather than reading again
 * after each event (createPageStore would), because a song's position is published every half beat.
 */
export function useTopicState<T>(topic: string, command: string, initial: T): T {
  const read = useCallback(() => cmd<T>(command), [command]);
  return useTopicRead(topic, read, initial);
}

/**
 * The base of useTopicState: the state is read by `read` (a command, or a route such as `/state` for light:state, which
 * has no command), at the mount and whenever the live link comes up (topic-state.ts). `read` must be stable (memoized):
 * a new one follows the topic again. `hooks.failed` hears a read that was refused, `hooks.lost` the loss of the link.
 * `enabled` (true by default) is for a read that needs something first (a signed-in role): nothing is read or heard
 * until it is true, and the topic is followed again, and read, the moment it becomes true.
 */
export function useTopicRead<T>(topic: string, read: () => Promise<T>, initial: T, hooks?: TopicHooks, enabled = true): T {
  const [value, setValue] = useState<T>(initial);
  const latest = useRef(hooks);
  latest.current = hooks;
  useEffect(() => (enabled ? followTopic<T>({ control }, topic, read, setValue, { failed: (e) => latest.current?.failed?.(e), lost: () => latest.current?.lost?.() }) : undefined), [topic, read, enabled]);
  return value;
}

/**
 * Calls `fn` whenever a command that changes one of `domains` succeeds (its event says what it changes:
 * src/plugins/light/commands/domains.ts), or after every command with "any", and whenever the live link comes up: what
 * changed while it was down (a server restart, a tablet's Wi-Fi) or before it first connected was not heard, so the page
 * reads it again.
 */
export function useDomainEvents(domains: readonly Domain[] | "any", fn: () => void): void {
  useEffect(
    () => {
      const offEvents = control.subscribe("light:command", (d) => {
        const e = d as { ok: boolean; changes?: readonly Domain[] };
        if (e.ok && (domains === "any" || changesAny(e.changes, domains))) fn();
      }, undefined, fn);
      const offStatus = control.onStatus((up) => up && fn());
      return () => {
        offEvents();
        offStatus();
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [domains === "any" ? domains : domains.join(",")],
  );
}
