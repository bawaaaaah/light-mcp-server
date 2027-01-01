/**
 * Raw channels of a look (docs/specs/engine-effects-timing.md, « Canaux bruts »): channels outside
 * the canvas — smoke, hazer, a lamp — with a DMX value per step, stepped with the look's clock.
 * A channel is picked by name from the fixture's definition, or by number without one; a channel
 * cut into functions (a bar's mode, its colour presets) also offers them by name, setting the value
 * to the start of the range. Several fixtures at once, a group or ticked ones: the channel is picked by its name and
 * added on each fixture that has it, the grid keeping one column for the same channel (one value for all of them) while
 * the look stores one target per fixture and offset. A channel without named functions (a dimmer, a zoom) is typed in
 * per cent, one with functions (a wheel) by the name of its slot; the byte stays visible and editable beside either.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { rangeAt, type NamedRange } from "../fader-functions";
import { ActiveFunction } from "./ActiveFunction";
import { RangeThumbnail } from "./GoboArtwork";
import { FloatingSearchPicker } from "./SearchPicker";
import { cmd } from "../api";
import { fill } from "../intentions";
import { useDomainEvents } from "../hooks/useTopic";
import { useT } from "../i18n-context";
import type { FixtureChannels } from "./FaderEditor";
import { channelsByName, columnsOf, DIMMER_FUNCTION, defaultRawValue, dimmerOf, unclearDimmers, fromPercent, missingFor, opticsFirst, splitKeysOf, targetsNamed, toPercent, type RawColumn } from "../raw-channels";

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

interface GroupInfo {
  id: string;
  name: string;
  fixtureIds?: string[];
}

export function RawChannelsEditor({ value, selectedStep, colorSteps, all, preset, onChange }: {
  value?: LookChannelsDraft;
  selectedStep?: number;
  colorSteps?: number;
  /** The fixtures and their channels (venue.fixture.channels), read once by the editor. */
  all: FixtureChannels[];
  /** A partial look's template: the channel offered first (the dimmer, the gobo wheel) and its help. */
  preset?: "gobo" | "dimmer";
  onChange: (v: LookChannelsDraft | undefined) => void;
}): ReactElement {
  const t = useT();
  const [picked, setPicked] = useState<string[]>([]);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [group, setGroup] = useState("");
  const [channelName, setChannelName] = useState("");
  /** The user chose a channel by hand: from then on an automatic add does not move the choice. */
  const touched = useRef(false);
  /** What the last add did (the channel and how many fixtures), told until the choice changes. */
  const [added, setAdded] = useState<{ channel: string; count: number }>();
  const [offset, setOffset] = useState(0);
  const [picker, setPicker] = useState<{ step: number; column: number; anchor: HTMLButtonElement }>();
  useEffect(() => void cmd<GroupInfo[]>("group.list").then(setGroups).catch(() => undefined), []);

  const found = channelsByName(all, picked);
  const names = preset === "gobo" ? opticsFirst(found) : found;
  /** The channel asked for when it is offered, else the template's (the dimmer, the gobo wheel), else the first. */
  const presetName = preset === "dimmer"
    // the dimmer function when it is offered, else the name of a dimmer the server designates (the master, not the first intensity channel)
    ? names.find((n) => n.name === DIMMER_FUNCTION)?.name
      ?? names.find((n) => targetsNamed(all, picked, n.name).some(({ target, channel }) => dimmerOf(all.find((f) => f.id === target.fixture)!) === channel))?.name
    : preset === "gobo" ? names.find((n) => /gobo/i.test(n.name))?.name : undefined;
  /** What the template adds for fixtures: their dimmer (the one the server designates), or their gobo wheel (« Gobo Wheel », « Gobo 1 »…): each by its own name. */
  const templateTargets = (ids: readonly string[]) => (preset === "dimmer"
    ? targetsNamed(all, ids, DIMMER_FUNCTION)
    : all.filter((f) => ids.includes(f.id)).flatMap((f) => {
      const channel = f.channels.find((c) => /gobo/i.test(c.name));
      return channel ? [{ target: { fixture: f.id, offset: channel.offset }, channel }] : [];
    }));
  const chosen = names.some((n) => n.name === channelName) ? channelName : presetName ?? names[0]?.name ?? "";
  const byNumber = picked.length > 0 && names.length === 0;
  const chosenLabel = chosen === DIMMER_FUNCTION ? t.partial.fnDimmer : chosen;
  /** The ticked fixtures the choice leaves out, each told by its name (with the dimmer it has under another one). */
  const unclear = preset === "dimmer" ? unclearDimmers(all, picked) : [];
  const missing = byNumber ? [] : missingFor(all, picked, chosen);
  // one column per fixture is sticky: set when the look is opened for the channels whose values differ, or by the user; only
  // the user's own choice merges columns again (values meeting while one types must never do it)
  const [splitAll, setSplitAll] = useState(false);
  const [splitKeys, setSplitKeys] = useState<ReadonlySet<string>>(new Set());
  const opened = useRef(false);
  // before the grid is painted: drawn merged first, its « one value per fixture » box would show unticked for a moment
  useLayoutEffect(() => {
    if (opened.current || !all.length) return; // the definitions are read after the editor opens
    opened.current = true;
    if (value) setSplitKeys(splitKeysOf(value.targets, all, value.steps));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the definitions arrive
  }, [all]);
  const columns = value ? columnsOf(value.targets, all, t.channel, splitAll || splitKeys, t.partial.fnDimmer) : [];
  const columnLabel = (c: RawColumn) => (c.fixtures.length === 1 ? `${c.fixtures[0]} · ${c.name}` : `${c.name} (${fill(t.partial.fixtureCount, { n: c.fixtures.length })})`);

  /** Another set of fixtures: what the last add said is no longer about it. */
  const pick = (next: string[] | ((now: string[]) => string[])) => {
    setAdded(undefined);
    setPicked(next);
  };
  const chooseGroup = (id: string) => {
    setGroup(id);
    const ids = groups.find((g) => g.id === id)?.fixtureIds;
    if (ids) pick(all.filter((f) => ids.includes(f.id)).map((f) => f.id));
  };
  const toggle = (id: string, on: boolean) => {
    setGroup("");
    pick((now) => (on ? [...now, id] : now.filter((x) => x !== id)));
  };
  /** The targets the choice gives, each with the channel its start value reads. */
  const wanted = byNumber
    ? picked.map((id) => ({ target: { fixture: id, offset }, channel: undefined }))
    : targetsNamed(all, picked, chosen);
  const fresh = wanted.filter(({ target }) => !value?.targets.some((x) => x.fixture === target.fixture && x.offset === target.offset));
  const add = () => addTargets(chosen, fresh);
  const addTargets = (name: string, list: typeof fresh, auto = false) => {
    if (!list.length) return;
    const starts = list.map(({ channel }) => defaultRawValue(channel));
    const targets = list.map((x) => x.target);
    const next = value ? { ...value, targets: [...value.targets, ...targets], steps: value.steps.map((row) => [...row, ...starts]) } : { targets, steps: [starts] };
    // a fixture added with a value that differs from the channel's keeps its own column, for good (never read again while typing)
    // only for the channels this add made differ: one the user merged by hand stays merged when another channel is added
    const before = value ? splitKeysOf(value.targets, all, value.steps) : new Set<string>();
    setSplitKeys((now) => new Set([...now, ...[...splitKeysOf(next.targets, all, next.steps)].filter((key) => !before.has(key))]));
    onChange(next);
    // the next channel not yet on every ticked fixture is offered: adding the channels of a model is a run of clicks
    const later = names.slice(names.findIndex((n) => n.name === name) + 1).find((n) => targetsNamed(all, picked, n.name).some(({ target }) => !value?.targets.some((x) => x.fixture === target.fixture && x.offset === target.offset)));
    if (later && (!auto || !touched.current)) setChannelName(later.name); // the next one, unless an add the editor makes itself would move a choice the user made
    setAdded({ channel: name === DIMMER_FUNCTION ? t.partial.fnDimmer : name, count: list.length });
  };
  // a gobo or dimmer template: the channel it is about comes with the fixtures ticked since, one click less (the ones it leaves
  // out stay to pick). Only for a look the editor opened empty, and not any more once its column was removed by hand.
  const ticked = useRef<string[]>([]);
  const startedEmpty = useRef(value === undefined);
  const autoOff = useRef(false);
  const addedByTemplate = useRef(new Set<string>()); // fixture:offset of what the template added itself
  useEffect(() => {
    const newly = picked.filter((id) => !ticked.current.includes(id));
    ticked.current = picked;
    if (!preset || !presetName || !startedEmpty.current || autoOff.current || !newly.length) return;
    const list = templateTargets(newly).filter(({ target }) => !value?.targets.some((x) => x.fixture === target.fixture && x.offset === target.offset));
    for (const { target } of list) addedByTemplate.current.add(`${target.fixture}:${target.offset}`);
    addTargets(presetName, list, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the ticked fixtures change, not at every edit of the look
  }, [picked]);
  const removeColumn = (c: RawColumn) => {
    if (!value) return;
    setAdded(undefined);
    // the user does not want the template's channel (the one the template adds: its dimmer, its gobo wheel)
    if (c.at.some((i) => addedByTemplate.current.has(`${value.targets[i]!.fixture}:${value.targets[i]!.offset}`))) autoOff.current = true;
    const drop = new Set(c.at);
    const targets = value.targets.filter((_, i) => !drop.has(i));
    onChange(targets.length ? { ...value, targets, steps: value.steps.map((row) => row.filter((_, i) => !drop.has(i))) } : undefined);
  };
  /** One value for every target of a column: the same channel on each fixture. */
  const setCell = (s: number, c: RawColumn, v: number) => {
    if (!value) return;
    const byte = Math.max(0, Math.min(255, Math.round(v)));
    onChange({ ...value, steps: value.steps.map((row, i) => (i === s ? row.map((x, j) => (c.at.includes(j) ? byte : x)) : row)) });
  };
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
  // who doses the dimmers of this look, from the server's own rule (dmx.explain: show/dca.ts), read when the dimmers change
  const dimmerTargets = (value?.targets ?? []).flatMap((x) => {
    const fixture = all.find((f) => f.id === x.fixture);
    return fixture && fixture.channels.find((c) => c.offset === x.offset)?.attribute === "intensity" ? [{ fixture, offset: x.offset }] : [];
  });
  const dimmerKey = dimmerTargets.map(({ fixture, offset: at }) => `${fixture.id}:${at}`).join(",");
  const [doses, setDoses] = useState<{ id: string; name: string; level: number; fixtures: string[] }[]>([]);
  /** dmx.explain's answer per dimmer channel (fixture id and offset): one read each, until a group changes (a DCA's level or members). */
  const explained = useRef(new Map<string, Promise<{ id: string; name: string; effective: number }[]>>());
  const [groupsAt, setGroupsAt] = useState(0);
  useDomainEvents(["groups"], () => {
    explained.current.clear();
    setGroupsAt((n) => n + 1);
  });
  useEffect(() => {
    let current = true;
    const reads = dimmerTargets.map(({ fixture, offset: at }) => {
      const key = `${fixture.id}:${at}`;
      let read = explained.current.get(key);
      if (!read) {
        // the command takes a universe and a channel, not a fixture: where two fixtures share an address it may speak of the other one
        read = cmd<{ fixture?: { id: string }; intensity?: { dcas?: { id: string; name: string; effective: number }[] } }>("dmx.explain", { universe: fixture.universe, channel: fixture.address + at }).then((e) => (e.fixture?.id === fixture.id ? e.intensity?.dcas ?? [] : []));
        explained.current.set(key, read);
        read.catch(() => explained.current.delete(key)); // a failed read is tried again next time, not remembered
      }
      return read.then((dcas) => dcas.map((d) => ({ ...d, fixture: fixture.id })));
    });
    // the answers that came are kept; a dimmer whose read failed only adds nothing to the line
    void Promise.allSettled(reads).then((settled) => {
      if (!current) return;
      const byId = new Map<string, { id: string; name: string; level: number; fixtures: string[] }>();
      for (const one of settled) if (one.status === "fulfilled") for (const d of one.value) byId.set(d.id, { id: d.id, name: d.name, level: d.effective, fixtures: [...(byId.get(d.id)?.fixtures ?? []), d.fixture] });
      setDoses([...byId.values()]);
    });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the dimmers of the look, not the array made at each render
  }, [dimmerKey, groupsAt]);
  const dosedCount = new Set(dimmerTargets.map(({ fixture }) => fixture.id)).size;
  const nameOf = (id: string): string => all.find((f) => f.id === id)?.name ?? id;
  const rows = value?.steps.entries();
  return (
    <div className="raw-channels">
      <p className="hint">{t.rawChannelsHelp}</p>
      <p className="hint raw-dca">{t.rawChannelsDcaHelp}</p>
      {preset && <p className="hint partial-hint">{t.partial.templateHelp[preset]}</p>}
      <fieldset className="raw-fixtures">
        <legend>{t.partial.fixtures}</legend>
        <div className="fields">
          <label className="field">
            <span>{t.partial.group}</span>
            {/* the fixtures come after the groups: a group chosen before them would tick nothing */}
            <select aria-label={t.partial.group} value={group} disabled={!all.length} onChange={(e) => chooseGroup(e.target.value)}>
              <option value="">—</option>
              {groups.filter((g) => g.fixtureIds?.length).map((g) => (
                <option key={g.id} value={g.id}>{g.name} ({g.fixtureIds!.length})</option>
              ))}
            </select>
          </label>
          <button type="button" className="ghost" disabled={!all.length} onClick={() => (setGroup(""), pick(all.map((f) => f.id)))}>{t.partial.all}</button>
          <button type="button" className="ghost" onClick={() => (setGroup(""), pick([]))}>{t.partial.none}</button>
        </div>
        <div className="raw-fixture-list" role="group" aria-label={t.partial.fixtures}>
          {all.map((f) => (
            <label key={f.id} className="raw-fixture">
              <input type="checkbox" checked={picked.includes(f.id)} onChange={(e) => toggle(f.id, e.target.checked)} /> <span>{f.name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="fields">
        <label className="field">
          <span>{t.channel}</span>
          {byNumber ? (
            <input aria-label={t.channel} type="number" min={1} max={512} value={offset + 1} onChange={(e) => setOffset(Math.max(0, Number(e.target.value) - 1))} />
          ) : (
            <select aria-label={t.channel} value={chosen} disabled={!names.length} onChange={(e) => (setAdded(undefined), (touched.current = true), setChannelName(e.target.value))}>
              {!names.length && <option value="">—</option>}
              {names.map((n) => {
                // the name alone (the number only tells apart channels of the same name, channelsByName), and « 3 sur 5 » for the fixtures that have it
                const shown = n.dimmerNames ? `${t.partial.fnDimmer} · ${n.dimmerNames.join(", ")}` : n.name; // the dimmer function says the names it covers
                const label = picked.length > 1 ? `${shown} (${fill(t.partial.ofTotal, { n: n.fixtures, total: picked.length })})` : shown;
                return <option key={n.name} value={n.name}>{label}</option>;
              })}
            </select>
          )}
        </label>
        <button type="button" onClick={add} disabled={!fresh.length}>
          + {t.addChannel}
        </button>
      </div>
      <p className="hint raw-pick-hint" role="status">
        {picked.length === 0 ? t.partial.nobody : !wanted.length ? t.partial.noChannel : picked.length > 1 ? fill(t.partial.haveChannel, { n: wanted.length, total: picked.length }) : ""}
        {added ? ` ${fill(t.partial.added, { channel: added.channel, count: added.count === 1 ? t.partial.fixtureOne : fill(t.partial.fixtureCount, { n: added.count }) })}`
          : picked.length > 0 && wanted.length > 0 && !fresh.length ? ` ${t.partial.alreadyThere}` : ""}
      </p>
      <div role="status">
        {(unclear.length > 0 || (missing.length > 0 && wanted.length > 0)) && (
          <ul className="hint raw-missing">
            {unclear.map(({ id, name }) => (
              <li key={`unclear-${id}`}>{fill(t.partial.dimmerUnclear, { fixture: name })}</li>
            ))}
            {missing.map(({ id, name, alike }) => (
              <li key={id}>{fill(alike ? t.partial.missingAlike : t.partial.missing, { fixture: name, channel: chosenLabel, alike: alike ?? "" })}</li>
            ))}
          </ul>
        )}
        {dimmerKey && doses.length > 0 && (
          <ul className="hint raw-doses">
            {doses.map((d) => (
              <li key={d.id}>
                {fill(t.partial.dosedBy, { name: d.name, level: Math.round(d.level * 100) })}
                {new Set(d.fixtures).size < dosedCount ? ` ${fill(t.partial.dosedFor, { fixtures: [...new Set(d.fixtures)].map(nameOf).join(", ") })}` : ""}
              </li>
            ))}
          </ul>
        )}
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
      {value && new Set(value.targets.map((x) => x.fixture)).size > 1 && (
        <label className="inline raw-per-fixture">
          <input type="checkbox" checked={splitAll || splitKeys.size > 0} onChange={(e) => { setSplitAll(e.target.checked); setSplitKeys(new Set()); }} /> {t.partial.perFixture}
        </label>
      )}
      {value && rows && (
        <div className="raw-steps-scroll" role="region" aria-label={t.rawSteps} tabIndex={0}>
          <table className="raw-steps">
            <thead>
              <tr>
                <th>{t.step}</th>
                {columns.map((c) => (
                  <th key={c.at[0]}>
                    {columnLabel(c)}
                    {value.steps.some((row) => c.at.some((i) => row[i] !== row[c.at[0]!])) && <small className="raw-mixed" title={t.partial.mixed} aria-label={t.partial.mixed}>≠</small>}{" "}
                    <button className="ghost" aria-label={`${t.delete} ${columnLabel(c)}`} onClick={() => removeColumn(c)}>
                      ×
                    </button>
                    {c.fixtures.length > 1 && <small className="raw-column-fixtures">{c.fixtures.join(", ")}</small>}
                  </th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {Array.from(rows).filter(([index]) => !sync || index === selectedStep).map(([s, row]) => (
                <tr key={s}>
                  <td>{s + 1}</td>
                  {columns.map((c, k) => {
                    const v = row[c.at[0]!] ?? 0;
                    const ranges = c.channel?.ranges as NamedRange[] | undefined;
                    // the same range for the list and the label under the byte, overlaps included (activeRange)
                    const current = ranges && rangeAt(ranges, v);
                    const at = ranges && current ? ranges.indexOf(current) : -1;
                    const cellLabel = `${t.step} ${s + 1} · ${columnLabel(c)}`;
                    const rangeLabel = `${cellLabel} · ${t.rangeName}`;
                    return (
                      <td key={c.at[0]}>
                        {!ranges && (
                          <label className="raw-percent">
                            <input aria-label={`${cellLabel} · ${t.partial.percent}`} type="number" min={0} max={100} value={toPercent(v)} onChange={(e) => setCell(s, c, fromPercent(Number(e.target.value)))} />
                            <span aria-hidden>%</span>
                          </label>
                        )}
                        <label className="raw-byte">
                          <span className="raw-byte-label" aria-hidden>{t.partial.dmx}</span>
                          <input aria-label={cellLabel} type="number" min={0} max={255} value={v} onChange={(e) => setCell(s, c, Number(e.target.value))} />
                        </label>
                        {ranges?.length ? <ActiveFunction ranges={ranges} value={v} label={cellLabel} /> : null}
                        {ranges?.some((r) => r.artwork) ? (
                          <IllustratedRangePicker ranges={ranges} at={at} label={rangeLabel}
                            anchor={picker?.step === s && picker.column === k ? picker.anchor : undefined}
                            setAnchor={(anchor) => setPicker(anchor ? { step: s, column: k, anchor } : undefined)}
                            onPick={(dmx) => setCell(s, c, dmx)} />
                        ) : ranges && (
                          <select className="range" aria-label={rangeLabel} value={at} onChange={(e) => setCell(s, c, ranges[Number(e.target.value)]!.min)}>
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
