import type { ReactElement } from "react";
import { useT } from "../i18n-context";
import { KINDS, type WidgetKind } from "../dashboard-layout";
import type { Named } from "../components/WidgetMenu";
import type { CarrySourceProps } from "../hooks/usePointerCarry";

/** What a palette chip drops: a kind of widget, possibly already bound (a look, a snapshot), and its name for the ghost. */
export interface PaletteItem {
  kind: WidgetKind;
  target?: string;
  name: string;
}

/**
 * The widgets to add while arranging: a chip per kind, then the looks, snapshots and positions already bound, found by
 * name. A chip is dragged onto the grid (pointer events, for the page's progressive edge scroll; a finger holds it
 * still first, so a swipe still scrolls the bound list), or clicked to go under the others.
 */
export function Palette({ looks, snapshots, positions, search, onSearch, onAdd, carry }: {
  looks: (Named & { swatch?: string })[];
  snapshots: Named[];
  positions: (Named & { color?: string })[];
  search: string;
  onSearch: (search: string) => void;
  onAdd: (kind: WidgetKind, target?: string) => void;
  /** The handlers that carry a chip onto the grid (usePointerCarry's `source`). */
  carry: (item: PaletteItem) => CarrySourceProps;
}): ReactElement {
  const t = useT();
  return (
    <section className="palette" aria-label={t.palette}>
      <span className="hint">{t.paletteHelp}</span>
      <div className="chips">
        {KINDS.map((k) => (
          <button key={k} className="chip" {...carry({ kind: k, name: t.widgetKinds[k] })} onClick={() => onAdd(k)}>
            {t.widgetKinds[k]}
          </button>
        ))}
      </div>
      <input className="search" placeholder={t.paletteSearch} aria-label={t.paletteSearch} value={search} onChange={(e) => onSearch(e.target.value)} />
      <div className="chips bound">
        {[
          ...looks.map((l) => ({ kind: "look" as WidgetKind, id: l.id, name: l.name, color: l.swatch })),
          ...snapshots.map((x) => ({ kind: "snapshot" as WidgetKind, id: x.id, name: `◉ ${x.name}`, color: undefined })),
          ...positions.map((x) => ({ kind: "position" as WidgetKind, id: x.id, name: `⌖ ${x.name}`, color: x.color })),
        ]
          .filter((c) => !search || c.name.toLowerCase().includes(search.toLowerCase()))
          .slice(0, 60)
          .map((c) => (
            <button
              key={`${c.kind}:${c.id}`}
              className="chip"
              style={c.color ? ({ "--wc": c.color } as React.CSSProperties) : undefined}
              {...carry({ kind: c.kind, target: c.id, name: c.name })}
              onClick={() => onAdd(c.kind, c.id)}
            >
              {c.name}
            </button>
          ))}
      </div>
    </section>
  );
}
