import { useSyncExternalStore } from "react";
import type { WebMidiRelayPolicy } from "../../src/plugins/light/midi/relay-limits.js";
import { unlessSame } from "./command-store";
import { createPageStore } from "./page-store";

export const webMidiPolicy = createPageStore<WebMidiRelayPolicy | undefined, WebMidiRelayPolicy>({
  command: "midi.web.policy",
  initial: undefined,
  domains: ["machine"],
  map: (answer, previous) => unlessSame(previous, answer),
  resetOnStop: true,
  loaded: (policy) => policy !== undefined,
});

export const useWebMidiPolicy = (): WebMidiRelayPolicy | undefined => useSyncExternalStore(webMidiPolicy.subscribe, webMidiPolicy.get);
