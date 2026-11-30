import type { ReactElement } from "react";
import type { Texts } from "../i18n";
import { useT } from "../i18n-context";
import type { PartialKind } from "../../../src/plugins/light/show/partial-look";

export interface LookLinkStatus {
  subLooks?: string[];
  heldBy?: string[];
  warnings?: string[];
  /** A partial look (look.list): gobo, dimmer, move or a mix: its badge. */
  partialKind?: PartialKind;
}

export interface LookLaunch {
  warnings?: string[];
  subLooks?: { skipped: { id: string; reason: string }[] };
}

export function launchMessages(result: LookLaunch, texts: Texts["subLooks"]): string[] {
  return (result.warnings ?? []).concat((result.subLooks?.skipped ?? []).map(({ id, reason }) => texts.skipped.replace("{id}", () => id).replace("{reason}", () => reason)));
}

/** Small labels work inside both a dashboard button and the Show table. */
export function SubLookMarks({ look, nameOf, compact = false }: { look: LookLinkStatus; nameOf: (id: string) => string; compact?: boolean }): ReactElement | null {
  const t = useT().subLooks;
  const partial = useT().partial;
  const names = look.heldBy?.map(nameOf);
  const latest = names?.at(-1);
  const count = look.subLooks?.length ?? 0;
  const conflict = Boolean(look.warnings?.length);
  if (!latest && !count && !conflict && !look.partialKind) return null;
  return (
    <span className="sub-look-marks">
      {look.partialKind && <small className="look-kind-pill" data-kind={look.partialKind} title={partial.badgeHelp}>{partial.badge[look.partialKind]}</small>}
      {latest && <small className="sub-look-held" title={t.heldBy.replace("{names}", () => names?.join(", ") ?? "")}><span aria-hidden="true">↳</span> <span className="sr-only">{t.heldBy.replace("{names}", () => latest)}</span><span aria-hidden="true">{latest}</span></small>}
      {count > 0 && <small title={t.count.replace("{n}", String(count))} aria-label={t.count.replace("{n}", String(count))}><span aria-hidden="true">⤷ {count}</span></small>}
      {conflict && <small className="sub-look-conflict" title={look.warnings?.join("\n")}><span aria-hidden="true">⚠</span> <span className={compact ? "sr-only" : undefined}>{t.conflict}</span></small>}
    </span>
  );
}

/** One readable warning per active conflict, even when several widgets point at the same look. */
export function SubLookWarnings({ looks }: { looks: readonly LookLinkStatus[] }): ReactElement | null {
  const t = useT().subLooks;
  const warnings = Array.from(new Set(looks.flatMap((look) => look.warnings ?? [])));
  if (!warnings.length) return null;
  return (
    <section className="sub-look-warnings" role="status" aria-label={t.warnings}>
      <strong><span aria-hidden="true">⚠ </span>{t.warnings}</strong>
      <ul>{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
    </section>
  );
}
