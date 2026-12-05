import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import type { VenueCorrectionCommand } from "../api";
import { useT } from "../i18n-context";
import { DmxRangeFields, parseDmxRange } from "./DmxRangeFields";

type Range = NonNullable<ReturnType<typeof parseDmxRange>>;
type DraftRange = { channel: string; min: string; max: string };
type ModeView<Rule> = { mode: string; channels: string[]; rules: Rule[]; stale: boolean };

export interface DmxCorrectionProps {
  fixture: string;
  command: VenueCorrectionCommand;
  onSaved: () => void;
}

export function DmxCorrectionEditor<Rule, Draft extends DraftRange, View extends ModeView<Rule>>({
  fixture, command, onSaved, route, title, help, stale, empty, legend, channel, add, remove, save,
  entryClass, emptyDraft, toDraft, toRule, eligible, noChannels, changeChannel, details,
}: DmxCorrectionProps & {
  route: string;
  title: string;
  help: string;
  stale: string;
  empty: string;
  legend: string;
  channel: string;
  add: string;
  remove: string;
  save: string;
  entryClass: string;
  emptyDraft: Draft;
  toDraft: (rule: Rule) => Draft;
  toRule: (draft: Draft, range: Range, offset: number) => Rule | undefined;
  eligible: (view: View) => number[];
  noChannels?: string;
  changeChannel?: (draft: Draft, channel: string) => Partial<Draft>;
  details?: (draft: Draft, change: (update: Partial<Draft>) => void, channels: string[]) => ReactNode;
}): ReactElement {
  const texts = useT();
  const t = texts.dmxDependencies;
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState(false);
  const [data, setData] = useState<View>();
  const [draft, setDraft] = useState<{ id: number; value: Draft }[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const channelToFocus = useRef<number | undefined>(undefined);

  useEffect(() => {
    // Keep the initial read alive while collapsed so its draft and settings version arrive together.
    if (!requested) return;
    let active = true;
    void command<View>(route + ".get", { fixture }).then(result => {
      if (!active) return;
      setData(result);
      setDraft((result.stale ? [] : result.rules).map(rule => ({ id: nextId.current++, value: toDraft(rule) })));
      setDirty(false);
    }, (cause: Error) => {
      if (!active) return;
      setError(cause.message);
      setRequested(false);
    });
    return () => { active = false; };
  }, [command, fixture, requested, route, toDraft]);

  const rules = draft.map(({ value }) => {
    const range = parseDmxRange(value.min, value.max);
    return value.channel !== "" && range ? toRule(value, range, Number(value.channel)) : undefined;
  });
  const canSave = Boolean(data && !busy && (dirty || data.stale) && rules.every(rule => rule !== undefined));
  const offsets = data ? eligible(data) : [];

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError("");
    void command<View>(route + ".put", { fixture, rules }).then(result => {
      setData(result);
      setDirty(false);
      onSaved();
    }, (cause: Error) => setError(cause.message)).finally(() => setBusy(false));
  }

  function change(id: number, update: Partial<Draft> | Pick<DraftRange, "channel"> | { min: string } | { max: string }): void {
    setDraft(current => current.map(row => row.id === id ? { ...row, value: { ...row.value, ...update } } : row));
    setDirty(true);
  }

  function addRule(): void {
    const newId = nextId.current++;
    channelToFocus.current = newId;
    setDraft(current => current.concat({ id: newId, value: emptyDraft }));
    setDirty(true);
  }

  function removeRule(id: number): void {
    setDraft(current => current.filter(row => row.id !== id));
    setDirty(true);
    addButton.current?.focus();
  }

  return (
    <div className={`field ${entryClass}`}>
      <button type="button" className="ghost" aria-expanded={open} aria-controls={panelId} disabled={busy} onClick={() => {
        if (!open && !data) {
          setError("");
          setRequested(true);
        }
        setOpen(!open);
      }}>
        {title}
      </button>
      <div id={panelId} hidden={!open}>
        {open && !data && !error && <p role="status">{texts.loading}</p>}
        {open && data && (
          <form className="dmx-correction-form" aria-label={title} onSubmit={submit}>
            <p><strong>{t.scope.replace("{mode}", () => data.mode)}</strong></p>
            <p className="hint">{help}</p>
            {data.stale && <p className="warn" role="status">{stale}</p>}
            {offsets.length === 0 && noChannels ? <p className="hint">{noChannels}</p>
              : draft.length === 0 && !data.stale && <p className="hint">{empty}</p>}
            {draft.map(({ id: ruleId, value }, index) => (
              <fieldset key={ruleId} className="dmx-correction-rule" disabled={busy}>
                <legend>{legend.replace("{n}", String(index + 1))}</legend>
                <label className="field">
                  <span>{channel}</span>
                  <select ref={element => {
                    if (element && channelToFocus.current === ruleId) {
                      channelToFocus.current = undefined;
                      element.focus();
                    }
                  }} required value={value.channel} onChange={event => {
                    const next = event.target.value;
                    change(ruleId, changeChannel?.(value, next) ?? { channel: next });
                  }}>
                    <option value="">{t.choose}</option>
                    {offsets.map(offset => <option key={offset} value={offset}>{offset + 1} · {data.channels[offset]}</option>)}
                  </select>
                </label>
                <DmxRangeFields min={value.min} max={value.max} onChange={update => change(ruleId, update)} />
                {details?.(value, update => change(ruleId, update), data.channels)}
                <button type="button" className="ghost" onClick={() => removeRule(ruleId)}>{remove}</button>
              </fieldset>
            ))}
            <div className="row dmx-correction-actions">
              <button type="button" ref={addButton} className="ghost" disabled={busy || offsets.length === 0} onClick={addRule}>{add}</button>
              <button type="submit" className="primary" disabled={!canSave}>
                {data.stale && draft.length === 0 ? t.clearStale : save}
              </button>
            </div>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
