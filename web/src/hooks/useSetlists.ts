import { useSyncExternalStore } from "react";
import { unlessSame } from "../command-store";
import { createPageStore } from "../page-store";

/** A setlist as setlist.list gives it. */
export interface SetlistRow {
  id: string;
  name: string;
  songs: string[];
}

export interface Setlists {
  setlists: SetlistRow[];
  /** False until the first answer. */
  loaded: boolean;
}

/**
 * The setlists, read through a command store (command-store.ts): one read in flight and at most one more after it, an
 * answer that a newer read has overtaken never applied (a late answer must not take a restored setlist away again).
 */
export const setlistsStore = createPageStore<Setlists, SetlistRow[]>({
  command: "setlist.list",
  initial: { setlists: [], loaded: false },
  domains: ["songs", "show"],
  ignore: ["setlist.list"],
  loaded: (s) => s.loaded,
  map: (rows, previous) => unlessSame(previous, { setlists: rows, loaded: true }),
});

/** The setlists of the open show, and a way to read them again now. */
export function useSetlists(): Setlists & { refresh: () => void } {
  const state = useSyncExternalStore(setlistsStore.subscribe, setlistsStore.get);
  return { ...state, refresh: setlistsStore.refresh };
}
