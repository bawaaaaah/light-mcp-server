import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useT } from "../i18n-context";
import type { LookTemplate } from "./LookEditor";

/**
 * « + Nouveau look » and the templates under it (docs/specs/ui-dashboards.md, « Looks partiels »): the button makes a
 * colour look as it always did; the chevron opens the menu of the four templates — colour, gobo / optics only, dimmer
 * only, move only — the colour one first. The arrows move through the entries, Escape closes and gives the focus back.
 */
export function NewLookMenu({ onPick }: { onPick: (template: "colour" | LookTemplate) => void }): ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const items = (): HTMLButtonElement[] => [...(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [open]);
  const keys = (e: KeyboardEvent): void => {
    if (!open) return;
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      toggle.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      all[(at + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
    } else if (e.key === "Tab") setOpen(false);
  };
  const choose = (template: "colour" | LookTemplate): void => {
    setOpen(false);
    onPick(template);
  };
  const entries: ("colour" | LookTemplate)[] = ["colour", "gobo", "dimmer", "move"];
  return (
    <span className="new-look-split" ref={root} onKeyDown={keys}>
      <button className="ghost" onClick={() => choose("colour")}>
        + {t.newLook}
      </button>
      <button ref={toggle} className="ghost new-look-more" aria-haspopup="menu" aria-expanded={open} aria-label={t.partial.menu} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="new-look-menu" role="menu" aria-label={t.partial.menuTitle}>
          {entries.map((entry) => (
            <button key={entry} type="button" role="menuitem" data-template={entry} onClick={() => choose(entry)}>
              {t.partial.templates[entry]}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
