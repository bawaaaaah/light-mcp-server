import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type { AuditionPreview } from "../../../src/plugins/light/commands/library-edit-audition";
import type { QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-draft";
import { ApiError, can, cmd } from "../api";
import { useMe } from "../app-context";
import { useT } from "../i18n-context";
import "./DefinitionAudition.css";

export function DefinitionAudition({ source, version, draft, initialMode, sourceUnverified, onSourceChanged }: {
  source: QxfEditSource; version: string; draft: QxfDraft; initialMode: string;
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

  return <section className="qxf-audition">
    <p className="hint">{t.intro}</p>
    <form onSubmit={(event) => { event.preventDefault(); void simulate(); }}>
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
        <label className="field"><span>{t.range}</span>
          <select disabled={!channel?.capabilities.length} value={range?.id ?? ""} onChange={(e) => { clear(); setRange(e.target.value); setInput(""); }}>
            <option value="">{t.full}</option>
            {channel?.capabilities.map((r) => <option key={r.id} value={r.id}>{r.min}–{r.max} {r.name}</option>)}
          </select>
        </label>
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
      {mayRead && source.kind === "library" && !fixtures && channel && <p className="hint">{t.findFixtures}</p>}
      <button type="submit" disabled={!channel || !valid || sourceUnverified} aria-disabled={pending || undefined}>{t.run}</button>
    </form>
    <div role="status" className={pending ? undefined : "sr-only"}>{pending ? t.pending : preview ? t.result : ""}</div>
    {error && <p className="error" role="alert">{error}</p>}
    {preview && <AuditionResult preview={preview} mayRead={mayRead} />}
  </section>;
}

function AuditionResult({ preview, mayRead }: { preview: AuditionPreview; mayRead: boolean }): ReactElement {
  const t = useT().audition;
  const { target } = preview;
  return <section className="qxf-audition-result" aria-label={t.result} aria-live="polite">
    <h3>{t.result}</h3>
    <p>{preview.mode} · {preview.channel}{preview.range && ` · ${preview.range}`}</p>
    <dl className="qxf-audition-values">
      <div><dt>{t.offset}</dt><dd>+{preview.offset}</dd></div>
      <div><dt>{t.bounds}</dt><dd>{preview.min}–{preview.max}</dd></div>
      <div><dt>{t.requested}</dt><dd>{preview.value}</dd></div>
    </dl>
    {target.status === "unselected" && mayRead && !preview.fixtures.length && <p className="hint">{t.noMatch}</p>}
    {target.status === "unavailable" && <p className="warn">{target.message}</p>}
    {target.status === "matched" && mayRead && <>
      <h4>{target.name} · {target.mode}</h4>
      <dl className="qxf-audition-values">
        <div><dt>{t.address}</dt><dd>{t.addressOf(target.universe, target.address)}</dd></div>
        <div><dt>{t.staticValue}</dt><dd>{target.staticValue}</dd></div>
        <div><dt>{t.observed}</dt><dd>{target.observed ?? t.unknown}</dd></div>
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
