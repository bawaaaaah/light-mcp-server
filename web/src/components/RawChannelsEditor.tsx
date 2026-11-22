/**
 * Raw channels of a look (docs/specs/engine-effects-timing.md, « Canaux bruts »): channels outside
 * the canvas — smoke, hazer, a lamp — with a DMX value per step, stepped with the look's clock.
 * A channel is picked by name from the fixture's definition, or by number without one; a channel
 * cut into functions (a bar's mode, its colour presets) also offers them by name, setting the value
 * to the start of the range.
 */
import { useEffect, useState, type ReactElement } from "react";
import type { NamedRange } from "../fader-functions";
import { RangeThumbnail } from "./GoboArtwork";
import { FloatingSearchPicker } from "./SearchPicker";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import type { FixtureChannels } from "./FaderEditor";

export interface LookChannelsDraft {
  targets: { fixture: string; offset: number }[];
  steps: number[][];
  syncColorSteps?: boolean;
}

function IllustratedRangePicker({ ranges, at, label, anchor, setAnchor, onPick }: {
  ranges: NamedRange[]; at: number; label: string; anchor?: HTMLButtonElement;
  setAnchor: (el?: HTMLButtonElement) => void; onPick: (v: number) => void;
}): ReactElement {
  const close = () => {
    setAnchor(undefined);
    anchor?.focus({ preventScroll: true });
  };
  const current = ranges[at];
  const text = current ? `${current.name} (${current.min}–${current.max})` : "—";
  return <>
    <button type="button" className="raw-range-trigger" aria-label={`${label} · ${text}`}
      aria-expanded={Boolean(anchor)} aria-haspopup="dialog" onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => anchor ? close() : setAnchor(e.currentTarget)}>
      <RangeThumbnail artwork={current?.artwork} />{text}<span aria-hidden> ▾</span>
    </button>
    {anchor && <FloatingSearchPicker anchor={anchor} title={label} onClose={close}
      items={ranges.map((r, i) => ({ key: String(i), label: r.name, detail: `${r.min}–${r.max}`, current: i === at, artwork: r.artwork }))}
      onPick={(item) => { onPick(ranges[Number(item.key)]!.min); close(); }} />}
  </>;
}

export function RawChannelsEditor({ value, selectedStep, colorSteps, onChange }: {
  value?: LookChannelsDraft;
  selectedStep?: number;
  colorSteps?: number;
  onChange: (v: LookChannelsDraft | undefined) => void;
}): ReactElement {
  const t = useT();
  const [all, setAll] = useState<FixtureChannels[]>([]);
  const [fixture, setFixture] = useState("");
  const [offset, setOffset] = useState(0);
  const [picker, setPicker] = useState<{ step: number; column: number; anchor: HTMLButtonElement }>();
  useEffect(() => void cmd<FixtureChannels[]>("venue.fixture.channels").then(setAll).catch(() => undefined), []);

  const picked = all.find((f) => f.id === fixture);
  const rangesOf = (c: { fixture: string; offset: number }) => all.find((x) => x.id === c.fixture)?.channels.find((x) => x.offset === c.offset)?.ranges;
  const label = (c: { fixture: string; offset: number }) => {
    const f = all.find((x) => x.id === c.fixture);
    return `${f?.name ?? c.fixture} · ${f?.channels.find((x) => x.offset === c.offset)?.name ?? `${t.channel} ${c.offset + 1}`}`;
  };
  const add = () => {
    if (!fixture) return;
    const target = { fixture, offset };
    if (value?.targets.some((x) => x.fixture === fixture && x.offset === offset)) return;
    onChange(value ? { ...value, targets: [...value.targets, target], steps: value.steps.map((row) => [...row, 0]) } : { targets: [target], steps: [[255]] });
  };
  const removeTarget = (k: number) => {
    if (!value) return;
    const targets = value.targets.filter((_, i) => i !== k);
    onChange(targets.length ? { ...value, targets, steps: value.steps.map((row) => row.filter((_, i) => i !== k)) } : undefined);
  };
  const setCell = (s: number, k: number, v: number) => value && onChange({ ...value, steps: value.steps.map((row, i) => (i === s ? row.map((x, j) => (j === k ? Math.max(0, Math.min(255, Math.round(v))) : x)) : row)) });
  const addStep = () => value && onChange({ ...value, steps: [...value.steps, [...value.steps[value.steps.length - 1]!]] });
  const removeStep = (s: number) => value && value.steps.length > 1 && onChange({ ...value, steps: value.steps.filter((_, i) => i !== s) });

  const sync = value?.syncColorSteps === true;
  const tooMany = colorSteps !== undefined && (value?.steps.length ?? 0) > colorSteps;
  const changeSync = (option: string): void => {
    if (!value) return;
    if (option === "sync") {
      if (colorSteps === undefined || tooMany) return;
      const last = value.steps[value.steps.length - 1]!;
      const steps = Array.from({ length: colorSteps }, (_, index) => value.steps[index] ?? last.slice());
      onChange({ ...value, syncColorSteps: true, steps });
    } else {
      onChange({ ...value, syncColorSteps: option === "independent" ? false : undefined });
    }
  };
  const rows = value?.steps.entries();
  return (
    <div className="raw-channels">
      <p className="hint">{t.rawChannelsHelp}</p>
      <p className="hint raw-dca">{t.rawChannelsDcaHelp}</p>
      <div className="fields">
        <label className="field">
          <span>{t.fixture}</span>
          <select
            aria-label={t.fixture}
            value={fixture}
            onChange={(e) => {
              setFixture(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">—</option>
            {all.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t.channel}</span>
          {picked?.channels.length ? (
            <select aria-label={t.channel} value={offset} onChange={(e) => setOffset(Number(e.target.value))}>
              {picked.channels.map((c) => (
                <option key={c.offset} value={c.offset}>
                  {c.offset + 1}. {c.name}
                </option>
              ))}
            </select>
          ) : (
            <input aria-label={t.channel} type="number" min={1} max={512} value={offset + 1} onChange={(e) => setOffset(Math.max(0, Number(e.target.value) - 1))} />
          )}
        </label>
        <button onClick={add} disabled={!fixture}>
          + {t.addChannel}
        </button>
      </div>
      {value && (
        <label className="field">
          <span>{t.stepSync.rawMode}</span>
          <select value={sync ? "sync" : value.syncColorSteps === false ? "independent" : "auto"} onChange={(event) => changeSync(event.currentTarget.value)}>
            <option value="auto">{t.stepSync.auto}</option>
            <option value="independent">{t.stepSync.independent}</option>
            {colorSteps !== undefined && <option value="sync" disabled={tooMany}>{t.stepSync.follow}</option>}
          </select>
          <small className="hint">{tooMany ? t.stepSync.rawTooMany : sync ? t.stepSync.selected.replace("{n}", String((selectedStep ?? 0) + 1)) : colorSteps === undefined ? t.stepSync.rawLegacyHelp : t.stepSync.rawHelp}</small>
        </label>
      )}
      {value && rows && (
        <div className="raw-steps-scroll" role="region" aria-label={t.rawSteps} tabIndex={0}>
          <table className="raw-steps">
            <thead>
              <tr>
                <th>{t.step}</th>
                {value.targets.map((c, k) => (
                  <th key={`${c.fixture}:${c.offset}`}>
                    {label(c)}{" "}
                    <button className="ghost" aria-label={`${t.delete} ${label(c)}`} onClick={() => removeTarget(k)}>
                      ×
                    </button>
                  </th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {Array.from(rows).filter(([index]) => !sync || index === selectedStep).map(([s, row]) => (
                <tr key={s}>
                  <td>{s + 1}</td>
                  {row.map((v, k) => {
                    const ranges = rangesOf(value.targets[k]!);
                    const at = ranges?.findIndex((r) => v >= r.min && v <= r.max) ?? -1;
                    const rangeLabel = `${t.step} ${s + 1} · ${label(value.targets[k]!)} · ${t.rangeName}`;
                    return (
                      <td key={k}>
                        <input aria-label={`${t.step} ${s + 1} · ${label(value.targets[k]!)}`} type="number" min={0} max={255} value={v} onChange={(e) => setCell(s, k, Number(e.target.value))} />
                        {ranges?.some((r) => r.artwork) ? (
                          <IllustratedRangePicker ranges={ranges} at={at} label={rangeLabel}
                            anchor={picker?.step === s && picker.column === k ? picker.anchor : undefined}
                            setAnchor={(anchor) => setPicker(anchor ? { step: s, column: k, anchor } : undefined)}
                            onPick={(dmx) => setCell(s, k, dmx)} />
                        ) : ranges && (
                          <select className="range" aria-label={rangeLabel} value={at} onChange={(e) => setCell(s, k, ranges[Number(e.target.value)]!.min)}>
                            {at < 0 && <option value={-1}>—</option>}
                            {ranges.map((r, i) => (
                              <option key={i} value={i}>
                                {r.name} ({r.min}–{r.max})
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                    );
                  })}
                  <td>
                    {!sync && value.steps.length > 1 && (
                      <button className="ghost" aria-label={`${t.delete} ${t.step} ${s + 1}`} onClick={() => removeStep(s)}>
                        ×
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {value && !sync && (
        <button className="ghost" onClick={addStep}>
          + {t.addStep}
        </button>
      )}
    </div>
  );
}
