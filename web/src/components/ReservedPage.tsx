import "../lieu.css";
import type { ReactElement } from "react";
import { useT } from "../i18n-context";

/** What a role sees on a page it has no right to (a link or a bookmark to it): said, with the way back, never a silent redirect. */
export function ReservedPage({ role, backLabel, onBack }: { role: string; backLabel: string; onBack: () => void }): ReactElement {
  const t = useT();
  return (
    <section className="reserved-page" role="status">
      <h2>{t.lieu.reserved}</h2>
      <p>{t.lieu.reservedHelp.replace("{role}", () => role)}</p>
      <button type="button" className="primary" onClick={onBack}>
        {t.lieu.reservedBack.replace("{page}", backLabel)}
      </button>
    </section>
  );
}
