import type { ReactElement } from "react";
import { useT } from "../i18n-context";
import type { WidgetProps } from "./env";

/**
 * ◀ the song playing and its section ▶: the buttons step through the sections of that song (song.prev, song.next), greyed
 * with no song, and at the first or last section where there is nowhere to go.
 */
export function SongNavWidget({ env }: WidgetProps): ReactElement {
  const t = useT();
  const { locked, run, song, songs } = env;
  const current = song.song ? songs?.find((s) => s.id === song.song) : undefined;
  const at = current ? current.sections.findIndex((x) => x.id === song.section) : -1;
  const noSong = !song.song;
  const rights = locked("commands:trigger");
  const off = (atEnd: boolean) => Boolean(rights.disabled) || noSong || atEnd;
  const why = (label: string) => (rights.disabled ? rights.title : noSong ? t.liveWidgets.noSongHelp : label);
  const section = current?.sections[at];
  return (
    <div className="fill row song-nav">
      <button title={why(t.liveWidgets.prevSection)} aria-label={t.liveWidgets.prevSection} disabled={off(at === 0)} onClick={() => void run("song.prev")}>◀</button>
      <span className="grow" title={noSong ? t.liveWidgets.noSongHelp : undefined}>
        {noSong ? "—" : `${current?.title ?? song.song} · ${section?.name ?? song.section ?? ""}`}
      </span>
      <button title={why(t.liveWidgets.nextSection)} aria-label={t.liveWidgets.nextSection} disabled={off(current !== undefined && at >= 0 && at === current.sections.length - 1)} onClick={() => void run("song.next")}>▶</button>
    </div>
  );
}
