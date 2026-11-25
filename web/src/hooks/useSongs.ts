import { useCallback, useEffect, useState } from "react";
import { cmd } from "../api";
import type { SongInfo } from "../widgets/env";
import { useDomainEvents } from "./useTopic";

/**
 * The show's songs, titles and sections (song.list), read again when they change: null until first read. A failed
 * read is kept (`failure`) for the section picker to say, and `read` asks again (« Relire »).
 */
export function useSongs(): { songs: SongInfo[] | null; reading: boolean; failure: string | undefined; read: () => void } {
  const [songs, setSongs] = useState<SongInfo[] | null>(null);
  const [reading, setReading] = useState(true);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const read = useCallback(() => {
    setReading(true);
    void cmd<SongInfo[]>("song.list").then(
      (l) => {
        setSongs(l.map((s) => ({ id: s.id, title: s.title, sections: s.sections.map((x) => ({ id: x.id, name: x.name })) })));
        setFailure(undefined);
        setReading(false);
      },
      (e: Error) => {
        setFailure(e.message);
        setReading(false);
      },
    );
  }, []);
  useEffect(read, [read]);
  useDomainEvents(["songs", "show"], read);
  return { songs, reading, failure, read };
}
