/**
 * Step editor for the « pas » technique: one row per step, one square per canvas cell. Click (or
 * drag) paints with the brush: a colour, « éteint » ("-") or « non piloté » (""). The squares are
 * shown in `order` (the stage's, from jardin to cour) on the look editor's grid, a separator where
 * a new fixture begins; painting one paints its own cell of the canvas.
 */
import { useState, type ReactElement } from "react";
import { moveStop } from "../path-edit";
import { useT } from "../i18n-context";
import { PresetColorInput } from "./SchemaFields";
import type { Block } from "../canvas-blocks";

/** The fixture behind each run of cells, on the same grid as the squares (the look editor's). */
export function BlockNames({ blocks }: { blocks: Block[] }): ReactElement | null {
  const t = useT();
  if (!blocks.some((b) => b.label)) return null;
  return (
    <div className="step-row step-blocks" aria-label={t.stepBlocks}>
      <small />
      {blocks.map((b) => (
        <span key={b.from} className={`block${b.from > 0 ? " block-start" : ""}`} style={{ gridColumn: `span ${b.to - b.from + 1}` }} title={`${b.label || "—"} · ${b.to - b.from + 1} ${t.cellsShort}`}>
          {b.color && <span className="swatch-dot" style={{ background: b.color }} aria-hidden />}
          {b.label}
        </span>
      ))}
    </div>
  );
}

/** For structural changes, use the old index of each new row (null starts a new row). */
export interface StepEdit {
  sources: (number | null)[];
  selected: number;
}

export function StepsEditor({ steps, cells, blocks = [], order, selected, onSelect, limit, onChange }: {
  steps: string[][];
  cells: number;
  blocks?: Block[];
  order?: number[];
  selected?: number;
  onSelect?: (index: number) => void;
  limit?: number;
  onChange: (steps: string[][], edit?: StepEdit) => void;
}): ReactElement {
  const t = useT();
  const [brush, setBrush] = useState("#ff0000");
  const [mode, setMode] = useState<"color" | "off" | "free">("color");
  const value = mode === "color" ? brush : mode === "off" ? "-" : "";
  const rows = steps.map((r) => Array.from({ length: cells }, (_, k) => r[k] ?? ""));
  const shown = order ?? Array.from({ length: cells }, (_, k) => k);
  const indexes = rows.map((_, index) => index);
  const canAdd = limit === undefined || rows.length < limit;
  const move = (from: number, to: number): void => {
    onChange(moveStop(rows, from, to), { sources: moveStop(indexes, from, to), selected: to });
  };
  const duplicate = (index: number): void => {
    const sources = indexes.slice();
    sources.splice(index + 1, 0, index);
    onChange(sources.map((source) => rows[source]!.slice()), { sources, selected: index + 1 });
  };
  const remove = (index: number): void => {
    const sources = indexes.filter((source) => source !== index);
    const current = selected ?? index;
    const next = current > index ? current - 1 : Math.min(current, sources.length - 1);
    onChange(sources.map((source) => rows[source]!), { sources, selected: next });
  };
  const append = (): void => {
    const step = Array.from({ length: cells }, () => "-");
    onChange(rows.concat([step]), { sources: [...indexes, null], selected: rows.length });
  };
  const starts = new Set(blocks.filter((b) => b.from > 0).map((b) => b.from));
  const paint = (s: number, k: number) => {
    if (rows[s]![k] === value) return;
    onChange(rows.map((r, i) => (i === s ? r.map((c, j) => (j === k ? value : c)) : r)));
  };

  return (
    <div className="steps-editor">
      <div className="row">
        <label className="row">
          <input type="radio" checked={mode === "color"} onChange={() => setMode("color")} />
          <PresetColorInput field={t.colours.color} value={brush} onChange={(c) => (setBrush(c), setMode("color"))} />
        </label>
        <label className="row">
          <input type="radio" checked={mode === "off"} onChange={() => setMode("off")} /> {t.off}
        </label>
        <label className="row">
          <input type="radio" checked={mode === "free"} onChange={() => setMode("free")} /> {t.untouched}
        </label>
      </div>
      {selected !== undefined && (
        <div className="row sync-step-navigation">
          <strong>{t.stepSync.selected.replace("{n}", String(selected + 1))}</strong>
          <button type="button" disabled={selected === 0} onClick={() => move(selected, selected - 1)}>{t.stepSync.up}</button>
          <button type="button" disabled={selected >= rows.length - 1} onClick={() => move(selected, selected + 1)}>{t.stepSync.down}</button>
        </div>
      )}
      <BlockNames blocks={blocks} />
      {rows.map((r, s) => (
        <div key={s} className={selected === s ? "step-row active-color-step" : "step-row"}>
          {onSelect ? <button type="button" className="step-number" aria-pressed={selected === s}
            aria-label={t.stepSync.select.replace("{n}", String(s + 1))} onClick={() => onSelect(s)}>{s + 1}</button> : <small>{s + 1}</small>}
          {shown.map((k, i) => {
            const c = r[k]!;
            return (
              <span
                key={k}
                className={`${c === "" ? "cell free" : "cell"}${starts.has(i) ? " block-start" : ""}`}
                style={{ background: c === "-" ? "#000" : c === "" ? undefined : c.slice(0, 7) }}
                onPointerDown={() => paint(s, k)}
                onPointerEnter={(e) => e.buttons && paint(s, k)}
              />
            );
          })}
          <button className="ghost" title={t.duplicate} aria-label={t.duplicate} disabled={!canAdd} onClick={() => duplicate(s)}>
            ⧉
          </button>
          {rows.length > 1 && (
            <button className="ghost" title={t.delete} aria-label={t.delete} onClick={() => remove(s)}>
              ✕
            </button>
          )}
        </div>
      ))}
      <button disabled={!canAdd} onClick={append}>+ {t.step}</button>
      {!canAdd && <p className="hint">{t.stepSync.limit.replace("{n}", String(limit))}</p>}
    </div>
  );
}
