import type { ReactElement } from "react";
import { useT } from "../i18n-context";
import type { PartialKind } from "../../../src/plugins/light/show/partial-look";
import type { Chain } from "../../../src/plugins/light/show/model";

export interface LookLinkStatus {
  subLooks?: string[];
  /** The look that takes this one's place after a number of cycles or a time (T59). */
  then?: Chain;
  heldBy?: string[];
  /** Not playing, but what took its place through its hand-overs is (T59): its button still stops it. */
  standsFor?: boolean;
  warnings?: string[];
  /** A partial look (look.list): gobo, dimmer, move or a mix: its badge. */
  partialKind?: PartialKind;
  /** A partial look: whether something lights its fixtures now (look.list `lit`); false: launched alone it leaves them dark. */
  lit?: boolean;
  /** A partial look: what it writes, « Lyre A · Gobo Wheel » (look.list `writes`), for its row. */
  writes?: string[];
}

export { launchMessages, launchNotes, type LookLaunch } from "../launch-messages";

/**
 * The badge of a partial look: « + gobo », the plus meaning « adds itself to another look ». Outside a button it is a
 * note whose accessible name carries the explanation; inside a button (`inButton`) it is short text, and the button
 * carries the explanation once through `aria-describedby` (see `KindHelp`). `dark`: nothing lights the look's
 * fixtures (dashed border; the word « éteint » is read, and shown where there is room).
 */
export function KindPill({ kind, dark = false, inButton = false }: { kind: PartialKind; dark?: boolean; inButton?: boolean }): ReactElement {
  const partial = useT().partial;
  const named = inButton ? {} : { role: "note", "aria-label": `${partial.badge[kind]} : ${partial.badgeHelp}` };
  return (
    <small className="look-kind-pill" data-kind={kind} {...(dark ? { "data-dark": "" } : {})} {...named} title={dark ? partial.darkHelp : partial.badgeHelp}>
      {dark && <span className="dark-sign" aria-hidden="true">○ </span>}
      {partial.badge[kind]}
      {dark && <span className="dark-text"> · {partial.dark}</span>}
    </small>
  );
}

/** The `aria-describedby` of a button that holds a partial badge, and the hidden text it points at (once per button). */
export const kindHelpId = (key: string): string => `kind-help-${key}`;
export function KindHelp({ look, helpKey }: { look: LookLinkStatus; helpKey: string }): ReactElement | null {
  const partial = useT().partial;
  return look.partialKind ? <span id={kindHelpId(helpKey)} hidden>{partial.badgeHelp}</span> : null;
}

/** Small labels work inside both a dashboard button and the Show table. */
export function SubLookMarks({ look, nameOf, compact = false, helpKey }: { look: LookLinkStatus; nameOf: (id: string) => string; compact?: boolean; helpKey?: string }): ReactElement | null {
  const t = useT().subLooks;
  const names = look.heldBy?.map(nameOf);
  const latest = names?.at(-1);
  const count = look.subLooks?.length ?? 0;
  const conflict = Boolean(look.warnings?.length);
  if (!latest && !count && !conflict && !look.partialKind && !look.then) return null;
  const dark = Boolean(look.partialKind) && look.lit === false;
  return (
    <span className="sub-look-marks">
      {look.partialKind && <KindPill kind={look.partialKind} dark={dark} inButton />}
      {helpKey && <KindHelp look={look} helpKey={helpKey} />}
      {latest && <small className="sub-look-held" title={t.heldBy.replace("{names}", () => names?.join(", ") ?? "")}><span aria-hidden="true">↳</span> <span className="sr-only">{t.heldBy.replace("{names}", () => latest)}</span><span aria-hidden="true">{latest}</span></small>}
      {count > 0 && <small title={t.count.replace("{n}", String(count))} aria-label={t.count.replace("{n}", String(count))}><span aria-hidden="true">⤷ {count}</span></small>}
      {look.then && <ChainMark then={look.then} name={nameOf(look.then.look)} />}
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

/** What a look hands over to, and when: « ⇢ Boucle », the whole sentence on hover and for a screen reader. */
export function ChainMark({ then, name }: { then: Chain; name: string }): ReactElement {
  const t = useT().chain;
  const { after } = then;
  const when = "cycles" in after ? t.afterCycles.replace("{n}", String(after.cycles))
    : "beats" in after ? t.afterBeats.replace("{n}", String(after.beats))
      : after.seconds >= 60 && after.seconds % 60 === 0 ? t.afterMinutes.replace("{n}", String(after.seconds / 60)) : t.afterSeconds.replace("{n}", String(after.seconds));
  const sentence = t.markTitle.replace("{name}", () => name).replace("{after}", () => when);
  return <small className="look-chain-mark" title={sentence} aria-label={sentence}><span aria-hidden="true">{t.mark.replace("{name}", () => name)}</span></small>;
}
