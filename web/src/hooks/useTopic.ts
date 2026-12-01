import { useEffect, useState } from "react";
import { cmd } from "../api";
import { control } from "../ws";
import { followTopic, type TopicStateDeps } from "../topic-state";
import { changesAny, type Domain } from "../../../src/plugins/light/commands/domains.js";

/** Latest value of a control topic, optionally seeded by a command. */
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
  const [value, setValue] = useState<T>(initial);
  useEffect(() => followTopic<T>({ cmd, control }, topic, command, setValue), [topic, command]);
  return value;
}

/**
 * Like useTopicState, for a topic whose state is read through something other than a command: `read` seeds it (the
 * `/state` route for light:state, which has no command). `read` must be a stable function.
 */
export function useTopicRead<T>(topic: string, read: () => Promise<T>, initial: T): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => followTopic<T>({ cmd: (() => read()) as TopicStateDeps["cmd"], control }, topic, "", setValue), [topic, read]);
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
      });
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
