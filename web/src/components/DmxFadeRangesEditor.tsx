import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from "react";
import type { FadeRangesView } from "../../../src/plugins/light/venue/fade-ranges";
import type { FadeRangeRule } from "../../../src/plugins/light/venue/overrides";
import type { VenueCorrectionCommand } from "../api";
import { useT } from "../i18n-context";
import { DmxRangeFields, parseDmxRange } from "./DmxRangeFields";

interface RangeInput {
  id: number;
  offset: string;
  min: string;
  max: string;
}

function parseRules(draft: RangeInput[]): FadeRangeRule[] | undefined {
  const rules: FadeRangeRule[] = [];
  for (const { offset, min, max } of draft) {
    const range = parseDmxRange(min, max);
    if (offset === "" || !range) return undefined;
    rules.push({ offset: Number(offset), ...range });
  }
  return rules;
}

export function DmxFadeRangesEditor({ fixture, command, onSaved }: {
  fixture: string;
  command: VenueCorrectionCommand;
  onSaved: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.dmxFadeRanges;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState(false);
  const [data, setData] = useState<FadeRangesView>();
  const [draft, setDraft] = useState<RangeInput[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const channelToFocus = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!requested) return;
    let active = true;
    void command<FadeRangesView>("venue.fixture.fadeRanges.get", { fixture }).then(
      result => {
        if (!active) return;
        setData(result);
        setDraft(result.rules.map(rule => ({
          id: nextId.current++,
          offset: String(rule.offset),
          min: String(rule.min),
          max: String(rule.max),
        })));
        setDirty(false);
      },
      (cause: Error) => {
        if (!active) return;
        setError(cause.message);
        setRequested(false);
      },
    );
    return () => { active = false; };
  }, [command, fixture, requested]);

  const rules = parseRules(draft);
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!rules || busy || (!dirty && !data?.stale)) return;
    setBusy(true);
    setError("");
    void command<FadeRangesView>("venue.fixture.fadeRanges.put", { fixture, rules }).then(result => {
      setData(result);
      setDirty(false);
      onSaved();
    }, (cause: Error) => setError(cause.message)).finally(() => setBusy(false));
  }

  function change(ruleId: number, update: Partial<RangeInput>): void {
    setDraft(current => current.map(rule => rule.id === ruleId ? { ...rule, ...update } : rule));
    setDirty(true);
  }

  function add(): void {
    const newId = nextId.current++;
    channelToFocus.current = newId;
    setDraft(current => current.concat({ id: newId, offset: "", min: "", max: "" }));
    setDirty(true);
  }

  function remove(ruleId: number): void {
    setDraft(current => current.filter(rule => rule.id !== ruleId));
    setDirty(true);
    addButton.current?.focus();
  }

  return (
    <div className="field dmx-correction-entry">
      <button type="button" className="ghost" aria-expanded={open} aria-controls={id} disabled={busy} onClick={() => {
        if (!open && !data) {
          setError("");
          setRequested(true);
        }
        setOpen(!open);
      }}>
        {t.title}
      </button>
      <div id={id} hidden={!open}>
        {open && !data && !error && <p role="status">{texts.loading}</p>}
        {open && data && (
          <form className="dmx-correction-form" aria-label={t.title} onSubmit={submit}>
            <p><strong>{texts.dmxDependencies.scope.replace("{mode}", data.mode)}</strong></p>
            <p className="hint">{t.help}</p>
            {data.stale && <p className="warn" role="status">{t.stale}</p>}
            {data.eligible.length === 0 ? <p className="hint">{t.noChannels}</p>
              : draft.length === 0 && !data.stale && <p className="hint">{t.empty}</p>}
            {draft.map((rule, index) => (
              <fieldset key={rule.id} className="dmx-correction-rule" disabled={busy}>
                <legend>{t.range.replace("{n}", String(index + 1))}</legend>
                <label className="field">
                  <span>{t.channel}</span>
                  <select ref={element => {
                    if (element && channelToFocus.current === rule.id) {
                      channelToFocus.current = undefined;
                      element.focus();
                    }
                  }} required value={rule.offset} onChange={event => change(rule.id, { offset: event.target.value })}>
                    <option value="">{texts.dmxDependencies.choose}</option>
                    {data.eligible.map(offset => <option key={offset} value={offset}>{offset + 1} · {data.channels[offset]}</option>)}
                  </select>
                </label>
                <DmxRangeFields min={rule.min} max={rule.max} onChange={update => change(rule.id, update)} />
                <button type="button" className="ghost" onClick={() => remove(rule.id)}>{t.remove}</button>
              </fieldset>
            ))}
            <div className="row dmx-correction-actions">
              <button type="button" ref={addButton} className="ghost" disabled={busy || data.eligible.length === 0} onClick={add}>{t.add}</button>
              <button type="submit" className="primary" disabled={busy || !rules || (!dirty && !data.stale)}>
                {data.stale && draft.length === 0 ? texts.dmxDependencies.clearStale : t.save}
              </button>
            </div>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
