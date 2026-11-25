import { useEffect, useState } from "react";
import { cmd } from "../api";
import { control } from "../ws";
import { changesAny, type Domain } from "../../../src/plugins/light/commands/domains.js";

/** Latest value of a control topic, optionally seeded by a command. */
export function useTopic<T>(topic: string, initial: T): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => control.subscribe(topic, (d) => setValue(d as T)), [topic]);
  return value;
}

/**
 * Like useTopic, but the value is also read with `command` when the page mounts and whenever the live link comes up:
 * the hub does not replay a topic's last value, so a page that mounts later (or after a reconnection) would otherwise
 * show the initial value until the next change. A value that arrived on the topic is never overwritten by an older read.
 */
export function useTopicState<T>(topic: string, command: string, initial: T): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => {
    let heard = 0;
    const read = () => {
      const before = heard;
      void cmd<T>(command).then((v) => heard === before && setValue(v), () => undefined);
    };
    const off = control.subscribe(topic, (d) => {
      heard++;
      setValue(d as T);
    });
    const offStatus = control.onStatus((up) => up && read());
    read();
    return () => {
      off();
      offStatus();
    };
  }, [topic, command]);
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
