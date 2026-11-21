import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import type { AuditionPreview } from "../../../src/plugins/light/commands/library-edit-audition";
import type { QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands";
import type { QxfCapabilityDraft, QxfDraft } from "../../../src/plugins/light/venue/qxf-draft";
import { ApiError, can, cmd } from "../api";
import { useMe } from "../app-context";
import { useT } from "../i18n-context";
import { ArtNetAudition } from "./ArtNetAudition";
import type { PhysicalAuditionSelection } from "../../../src/plugins/light/commands/library-audition-commands";
import "./DefinitionAudition.css";

export function DefinitionAudition({ source, version, draft, saved, initialMode, sourceUnverified, onSourceChanged }: {
  source: QxfEditSource; version: string; draft: QxfDraft; saved: QxfDraft; initialMode: string;
  sourceUnverified: boolean; onSourceChanged: () => void;
}): ReactElement {
  const t = useT().audition;
  const help = useId();
  const me = useMe();
  const mayRead = Boolean(me && can(me, "dashboards:view"));
  const [modeId, setMode] = useState(initialMode);
  const [slotId, setSlot] = useState("");
  const [rangeId, setRange] = useState("");
  const [input, setInput] = useState("");
  const [fixture, setFixture] = useState("");
  const [fixtures, setFixtures] = useState<AuditionPreview["fixtures"]>();
  const [preview, setPreview] = useState<AuditionPreview>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const generation = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const comparison = useRef<HTMLDivElement>(null);
  const reading = useRef<{ viewport: HTMLElement; scrollTop: number; focus: Element } | null>(null);

  const mode = draft.modes.find((m) => m.id === modeId) ?? draft.modes[0];
  const slot = mode?.channels.find((s) => s.id === slotId) ?? mode?.channels[0];
  const channel = draft.channels.find((ch) => ch.id === slot?.channel);
  const range = channel?.capabilities.find((r) => r.id === rangeId);
  const min = range?.min ?? 0;
  const max = range?.max ?? 255;
  const valid = input === "" || (Number.isInteger(Number(input)) && Number(input) >= min && Number(input) <= max);
  const invalidate = useCallback(() => { generation.current++; }, []);
  const clear = useCallback(() => {
    invalidate();
    setPreview(undefined);
    setPending(false);
    setError("");
  }, [invalidate]);
  const clearChannel = useCallback(() => {
    clear();
    setFixture("");
    setFixtures(undefined);
    setRange("");
    setInput("");
  }, [clear]);
  useLayoutEffect(() => {
    clearChannel();
    return invalidate;
  }, [clearChannel, invalidate, draft, source, version, mayRead, sourceUnverified]);

  const simulate = async () => {
    if (!mode || !slot || !channel || !valid || pending || sourceUnverified) return;
    const request = ++generation.current;
    const viewport = form.current?.closest<HTMLElement>(".qxf-editor-body");
    const focus = document.activeElement;
    reading.current = fixture && viewport && focus && form.current?.contains(focus)
      ? { viewport, scrollTop: viewport.scrollTop, focus } : null;
    setPending(true);
    setPreview(undefined);
    setError("");
    try {
      const result = await cmd<AuditionPreview>("library.edit.audition.preview", {
        source, version, draft, mode: mode.id, slot: slot.id, ...(range && { range: range.id }),
        ...(input !== "" && { value: Number(input) }), ...(mayRead && fixture && { fixture }),
      });
      if (request !== generation.current) return;
      setPreview(result);
      setFixtures(result.fixtures);
    } catch (cause) {
      if (request !== generation.current) return;
      if (cause instanceof ApiError && cause.detail?.stale === true) onSourceChanged();
      else setError((cause as Error).message);
    } finally {
      if (request === generation.current) setPending(false);
    }
  };

  useLayoutEffect(() => {
    if (!preview || !comparison.current) return;
    const start = reading.current;
    if (!start || document.activeElement !== start.focus || start.viewport.scrollTop !== start.scrollTop) return;
    const hidden = comparison.current.getBoundingClientRect().bottom - start.viewport.getBoundingClientRect().bottom;
    if (hidden > 0) start.viewport.scrollTop += hidden + 6;
  }, [preview]);

  const matched = preview?.target.status === "matched" && preview.target.fixture === fixture;
  const mayTransmit = mayRead && me && can(me, "show:write") && can(me, "commands:dmx");
  const savedChannel = saved.channels.find(ch => ch.id === channel?.id);
  const channelSaved = !matched || channel === savedChannel || JSON.stringify(channel) === JSON.stringify(savedChannel);
  const physical: PhysicalAuditionSelection | undefined = matched && mayTransmit && !sourceUnverified && channelSaved &&
    source.kind === "library" && source.action === "edit" && mode && slot && preview
    ? { source: { kind: "library", action: "edit", id: source.id }, version, fixture, mode: mode.id, slot: slot.id,
      ...(range && { range: range.id }), value: preview.value } : undefined;

  return <section className="qxf-audition">
    <p className="hint">{t.intro}</p>
    <form ref={form} onSubmit={(event) => { event.preventDefault(); void simulate(); }}>
      <div className="qxf-fields">
        <label className="field"><span>{t.mode}</span>
          <select disabled={!draft.modes.length} value={mode?.id ?? ""} onChange={(e) => { clearChannel(); setMode(e.target.value); setSlot(""); }}>
            {draft.modes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
        <label className="field"><span>{t.slot}</span>
          <select disabled={!mode?.channels.length} value={slot?.id ?? ""} onChange={(e) => { clearChannel(); setSlot(e.target.value); }}>
            {mode?.channels.map((s, i) => <option key={s.id} value={s.id}>{i + 1} · {draft.channels.find((ch) => ch.id === s.channel)?.name}</option>)}
          </select>
        </label>
        <AuditionRange ranges={channel?.capabilities} selected={range}
          onChange={(id) => { clear(); setRange(id); setInput(""); }} />
        <label className="field"><span>{t.input}</span>
          <input type="number" min={min} max={max} step="1" value={input} disabled={!slot} placeholder={t.midpoint}
            aria-invalid={!valid || undefined} aria-describedby={help} onChange={(e) => { clear(); setInput(e.target.value); }} />
        </label>
      </div>
      <p id={help} className={valid ? "hint" : "error"}>{channel ? t.valid(min, max) : t.empty}</p>
      {mayRead && Boolean(fixtures?.length || fixture) && <label className="field qxf-audition-fixture"><span>{t.fixture}</span>
        <select value={fixture} onChange={(e) => { clear(); setFixture(e.target.value); }}>
          <option value="">{t.relative}</option>
          {fixture && !fixtures?.some((f) => f.id === fixture) && <option value={fixture}>{fixture}</option>}
          {fixtures?.map((f) => <option key={f.id} value={f.id}>{f.name} · {f.id}</option>)}
        </select>
      </label>}
      {!mayRead && <p className="hint">{t.readRight}</p>}
      {mayRead && source.kind === "library" && !sourceUnverified && !fixtures && channel && <p className="hint">{t.findFixtures}</p>}
      <button type="submit" disabled={!channel || !valid} aria-disabled={pending || sourceUnverified || undefined}>{t.run}</button>
    </form>
    <div role="status" className={pending ? undefined : "sr-only"}>{pending ? t.pending : preview ? t.result : ""}</div>
    {error && <p className="error" role="alert">{error}</p>}
    {preview && <AuditionResult preview={preview} mayRead={mayRead} comparisonRef={comparison} />}
    {matched && source.kind === "library" && source.action === "edit" && (!mayTransmit || !channelSaved) &&
      <p className="hint">{mayTransmit ? t.savedOnly : t.physicalRight}</p>}
    <ArtNetAudition selection={physical} onSourceChanged={onSourceChanged} />
  </section>;
}

function AuditionRange({ ranges, selected, onChange }: {
  ranges?: readonly QxfCapabilityDraft[]; selected?: QxfCapabilityDraft; onChange: (id: string) => void;
}): ReactElement {
  const t = useT().audition;
  const select = useRef<HTMLSelectElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = select.current;
    if (!el || !selected?.name) return;
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) { setClipped(true); return; }
    const measure = () => {
      const style = getComputedStyle(el);
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      // Native selects reserve space for the arrow in addition to their CSS padding.
      const inset = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.fontSize) * 1.25;
      setClipped(ctx.measureText(el.selectedOptions[0]?.text ?? "").width > el.clientWidth - inset);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    document.fonts.addEventListener("loadingdone", measure);
    return () => { observer.disconnect(); document.fonts.removeEventListener("loadingdone", measure); };
  }, [selected]);
  return <label className="field"><span>{t.range}</span>
    <select ref={select} aria-label={t.range} disabled={!ranges?.length} value={selected?.id ?? ""} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t.full}</option>
      {ranges?.map((r) => <option key={r.id} value={r.id}>{r.min}–{r.max} {r.name}</option>)}
    </select>
    {clipped && selected?.name && <small aria-hidden="true" className="qxf-audition-range-name">{selected.name}</small>}
  </label>;
}

function AuditionResult({ preview, mayRead, comparisonRef }: {
  preview: AuditionPreview; mayRead: boolean; comparisonRef: RefObject<HTMLDivElement | null>;
}): ReactElement {
  const t = useT().audition;
  const { target } = preview;
  const fixtureHeading = useId();
  return <section className="qxf-audition-result" aria-label={t.result} aria-live="polite">
    <h3>{t.result}</h3>
    {target.status === "unavailable" && <div ref={comparisonRef}><p className="warn">{target.message}</p></div>}
    {target.status === "matched" && mayRead && <div ref={comparisonRef}>
      <h4 id={fixtureHeading}>{target.name} · {target.mode}</h4>
      <dl className="qxf-audition-values" aria-labelledby={fixtureHeading}>
        <div><dt>{t.staticValue}</dt><dd>{target.staticValue}</dd></div>
        <div><dt>{t.observed}</dt><dd>{target.observed ?? t.unknown}</dd></div>
      </dl>
    </div>}
    <p>{preview.mode} · {preview.channel}{preview.range && ` · ${preview.range}`}</p>
    <dl className="qxf-audition-values">
      <div><dt>{t.offset}</dt><dd>+{preview.offset}</dd></div>
      <div><dt>{t.bounds}</dt><dd>{preview.min}–{preview.max}</dd></div>
      <div><dt>{t.requested}</dt><dd>{preview.value}</dd></div>
    </dl>
    {target.status === "unselected" && mayRead && !preview.fixtures.length && <p className="hint">{t.noMatch}</p>}
    {target.status === "matched" && mayRead && <>
      <dl className="qxf-audition-values">
        <div><dt>{t.address}</dt><dd>{t.addressOf(target.universe, target.address)}</dd></div>
        {target.parked !== undefined && <div><dt>{t.parked}</dt><dd>{target.parked}</dd></div>}
      </dl>
      {target.blackout && <p className="warn">{t.blackout}</p>}
      {target.clamps.length > 0 && <>
        <h4>{t.clamps}</h4>
        <ul>{target.clamps.map((clamp, index) => <li key={index}>{clamp.rule} · {clamp.from} → {clamp.to}</li>)}</ul>
      </>}
      <p className="hint">{t.limits}</p>
    </>}
  </section>;
}
