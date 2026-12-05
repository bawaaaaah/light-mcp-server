import type { ReactElement } from "react";
import type { Page } from "../app-context";
import type { Role } from "../api";
import { roleLabel, type Lang, type Texts } from "../i18n";
import { GROUPS } from "../nav";

/** The pages by group, as the side bar and the drawer list them (one structure, two places). */
export function NavGroups({ pages, shown, onPick, t }: { pages: readonly Page[]; shown: Page; onPick: (p: Page) => void; t: Texts }): ReactElement {
  return (
    <nav className="pages" aria-label={t.navigation}>
      {GROUPS.map(([group, ps]) => {
        const visible = ps.filter((p) => pages.includes(p));
        if (!visible.length) return null;
        return (
          <div className="nav-group" key={group}>
            <span className="nav-title">{t[group] as string}</span>
            {visible.map((p) => (
              <button key={p} className={p === shown ? "tab active" : "tab"} aria-current={p === shown ? "page" : undefined} onClick={() => onPick(p)}>
                {t[p] as string}
              </button>
            ))}
          </div>
        );
      })}
    </nav>
  );
}

/** Who is signed in, the language and sign-out: the foot of the drawer, or of the account page for a role without a drawer. */
export function SessionFoot({ role, lang, onLang, onLogout, t }: { role: Role; lang: Lang; onLang: (l: Lang) => void; onLogout: () => void; t: Texts }): ReactElement {
  const user = role.user?.name ?? role.name;
  const label = roleLabel(t, role.id, role.role ?? role.name);
  return (
    <div className="drawer-foot">
      <p className="drawer-who">
        <strong>{user}</strong>
        {label !== user && <span className="hint">{label}</span>}
      </p>
      <div className="drawer-actions">
        <select aria-label={t.language} value={lang} onChange={(e) => onLang(e.target.value as Lang)}>
          <option value="fr">FR</option>
          <option value="en">EN</option>
        </select>
        <button className="ghost" onClick={onLogout}>
          {t.logout}
        </button>
      </div>
    </div>
  );
}
