import { useSyncExternalStore } from "react";
import type { TempoPolicy } from "../../src/plugins/light/commands/midi-commands.js";
import { unlessSame } from "./command-store";
import { createPageStore } from "./page-store";

export const tempoPolicy = createPageStore<TempoPolicy | undefined, TempoPolicy>({
  command: "tempo.policy",
  initial: undefined,
  domains: ["machine"],
  map: (answer, previous) => unlessSame(previous, answer),
  resetOnStop: true,
  loaded: (policy) => policy !== undefined,
});

export const useTempoPolicy = (): TempoPolicy | undefined => useSyncExternalStore(tempoPolicy.subscribe, tempoPolicy.get);
