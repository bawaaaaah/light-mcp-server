import { useCallback, useEffect, useState } from "react";
import { cmd } from "../api";
import type { SongInfo } from "../widgets/env";
import { useDomainEvents } from "./useTopic";

/** The show's songs, titles and sections (song.list), read again when they change; null until first read. */
export function useSongs(): SongInfo[] | null {
  const [songs, setSongs] = useState<SongInfo[] | null>(null);
  const read = useCallback(() => void cmd<SongInfo[]>("song.list").then((l) => setSongs(l.map((s) => ({ id: s.id, title: s.title, sections: s.sections.map((x) => ({ id: x.id, name: x.name })) }))), () => undefined), []);
  useEffect(read, [read]);
  useDomainEvents(["songs", "show"], read);
  return songs;
}
