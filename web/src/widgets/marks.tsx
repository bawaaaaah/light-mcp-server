import type { ReactElement } from "react";
import { useT } from "../i18n-context";

/** « → 42 % »: the level sent, beside the level asked, while it glides. */
export function Sent({ level }: { level: number | undefined }): ReactElement | null {
  if (level === undefined) return null;
  return <small className="sent"> → {Math.round(level * 100)}%</small>;
}

/** « ≈ »: the fader is smoothed (docs/specs/groups-masters.md, « Lissage »). */
export function SmoothedMark({ on }: { on: boolean }): ReactElement | null {
  const t = useT();
  return on ? (
    <small className="smoothed-mark" title={t.smoothedMark}>
      {" "}≈
    </small>
  ) : null;
}

/**
 * What a widget shows in place of its control when it has none: nothing to drive (no target), its list still being
 * read (neutral, not an error), or a target the show no longer has (the red frame, said). The whole sentence is in
 * the title: a small cell cuts it.
 */
export function MissingCell({ target, read, canChoose }: { target: string | undefined; read: boolean; canChoose: boolean }): ReactElement {
  const t = useT();
  if (!target) {
    const said = canChoose ? t.liveW.unboundEdit : t.liveW.unbound;
    return (
      <div className="fill missing" title={said}>
        {said}
      </div>
    );
  }
  if (!read) return <div className="fill missing pending">{t.liveW.reading}</div>;
  return <div className="fill missing">{t.targetMissing.replace("{id}", () => target)}</div>;
}
