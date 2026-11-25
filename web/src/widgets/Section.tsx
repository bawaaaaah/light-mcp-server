import type { ReactElement } from "react";
import { useT } from "../i18n-context";
import type { WidgetProps } from "./env";

/** A song's section (target « song:section »): goes there, lit while it plays; greyed until it is bound to one. */
export function SectionWidget({ w, env }: WidgetProps): ReactElement {
  const t = useT();
  const [songId, sectionId] = (w.target ?? "").split(":");
  const bound = Boolean(songId && sectionId);
  const on = bound && env.song.song === songId && env.song.section === sectionId;
  const name = env.songs?.find((s) => s.id === songId)?.sections.find((x) => x.id === sectionId)?.name;
  const rights = env.locked("commands:trigger");
  return (
    <button
      className={`fill look ${on ? "on" : ""}`}
      disabled={rights.disabled || !bound}
      title={bound ? rights.title : t.liveWidgets.sectionUnboundHelp}
      onClick={() => void env.run("song.section.go", { song: songId, section: sectionId })}
    >
      {w.label ?? (bound ? (name ?? sectionId) : t.liveWidgets.sectionUnbound)}
    </button>
  );
}
