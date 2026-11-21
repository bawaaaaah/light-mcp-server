import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from "react";
import type { DependencyRule, ModeDependencies } from "../../../src/plugins/light/venue/mode-dependencies";
import type { VenueCorrectionCommand } from "../api";
import { useT } from "../i18n-context";

type Dependencies = ReturnType<ModeDependencies["view"]>;

interface RuleInput {
  id: number;
  selector: string;
  min: string;
  max: string;
  blocked: number[];
}

function parseRules(draft: RuleInput[]): DependencyRule[] | undefined {
  const rules: DependencyRule[] = [];
  for (const { selector, min, max, blocked } of draft) {
    const low = Number(min);
    const high = Number(max);
    if (selector === "" || min === "" || max === "" || !Number.isInteger(low) || !Number.isInteger(high) ||
        low < 0 || high > 255 || low > high || blocked.length === 0) return undefined;
    rules.push({ selector: Number(selector), min: low, max: high, blocked });
  }
  return rules;
}

export function DmxDependenciesEditor({ fixture, command, onSaved }: {
  fixture: string;
  command: VenueCorrectionCommand;
  onSaved: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.dmxDependencies;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState(false);
  const [data, setData] = useState<Dependencies>();
  const [draft, setDraft] = useState<RuleInput[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const selectorToFocus = useRef<number | undefined>(undefined);
  useEffect(() => {
    // Keep the initial read alive while collapsed so its draft and settings version arrive together.
    if (!requested) return;
    let active = true;
    void command<Dependencies>("venue.fixture.dependencies.get", { fixture }).then(
      result => {
        if (!active) return;
        setData(result);
        setDraft((result.stale ? [] : result.rules).map(rule => ({
          id: nextId.current++,
          selector: String(rule.selector),
          min: String(rule.min),
          max: String(rule.max),
          blocked: rule.blocked,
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
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rules || busy || (!dirty && !data?.stale)) return;
    setBusy(true);
    setError("");
    void command<Dependencies>("venue.fixture.dependencies.put", { fixture, rules }).then(result => {
      setData(result);
      setDirty(false);
      onSaved();
    }, (cause: Error) => setError(cause.message)).finally(() => setBusy(false));
  }

  const change = (ruleId: number, update: Partial<RuleInput>) => {
    setDraft(current => current.map(rule => rule.id === ruleId ? { ...rule, ...update } : rule));
    setDirty(true);
  };
  const add = () => {
    const newId = nextId.current++;
    selectorToFocus.current = newId;
    setDraft(current => [...current, { id: newId, selector: "", min: "0", max: "255", blocked: [] }]);
    setDirty(true);
  };
  const remove = (ruleId: number) => {
    setDraft(current => current.filter(rule => rule.id !== ruleId));
    setDirty(true);
    addButton.current?.focus();
  };

  return (
    <div className="field dmx-dependency-entry">
      <button type="button" className="ghost" aria-expanded={open} aria-controls={id} onClick={() => {
        if (!open && !data) {
          setError("");
          setRequested(true);
        }
        setOpen(!open);
      }} disabled={busy}>
        {t.title}
      </button>
      <div id={id} hidden={!open}>
        {open && (!data && !error ? <p role="status">{texts.loading}</p> : null)}
        {open && data && (
          <form className="dmx-dependencies" aria-label={t.title} onSubmit={submit}>
            <p><strong>{t.scope.replace("{mode}", data.mode)}</strong></p>
            <p className="hint">{t.help}</p>
            {data.stale && <p className="warn" role="status">{t.stale}</p>}
            {draft.length === 0 && !data.stale && <p className="hint">{t.empty}</p>}
            {draft.map((rule, index) => (
              <fieldset key={rule.id} className="dmx-dependency-rule" disabled={busy}>
                <legend>{t.condition.replace("{n}", String(index + 1))}</legend>
                <label className="field">
                  <span>{t.selector}</span>
                  <select ref={element => {
                    if (element && selectorToFocus.current === rule.id) {
                      element.focus();
                      selectorToFocus.current = undefined;
                    }
                  }} required value={rule.selector} onChange={event => change(rule.id, {
                    selector: event.target.value,
                    blocked: rule.blocked.filter(offset => String(offset) !== event.target.value),
                  })}>
                    <option value="">{t.choose}</option>
                    {data.channels.map((name, offset) => <option key={offset} value={offset}>{offset + 1} · {name}</option>)}
                  </select>
                </label>
                <div className="dmx-dependency-range">
                  <label className="field">
                    <span>{t.min}</span>
                    <input type="number" min={0} max={255} step={1} required value={rule.min} onChange={event => change(rule.id, { min: event.target.value })} />
                  </label>
                  <label className="field">
                    <span>{t.max}</span>
                    <input type="number" min={0} max={255} step={1} required value={rule.max} onChange={event => change(rule.id, { max: event.target.value })} />
                  </label>
                </div>
                {rule.min !== "" && rule.max !== "" && Number(rule.min) > Number(rule.max) && <small className="error">{t.invalidRange}</small>}
                <fieldset className="dmx-dependency-channels" disabled={rule.selector === ""}>
                  <legend>{t.blocked}</legend>
                  {data.channels.map((name, offset) => String(offset) !== rule.selector && (
                    <label key={offset} className="tracks-channel">
                      <input type="checkbox" checked={rule.blocked.includes(offset)} onChange={event => change(rule.id, {
                        blocked: event.target.checked ? [...rule.blocked, offset] : rule.blocked.filter(item => item !== offset),
                      })} />
                      <span>{offset + 1} · {name}</span>
                    </label>
                  ))}
                </fieldset>
                {rule.selector !== "" && rule.blocked.length === 0 && <small className="hint">{t.chooseBlocked}</small>}
                <button type="button" className="ghost" onClick={() => remove(rule.id)}>{t.remove}</button>
              </fieldset>
            ))}
            <div className="row dmx-dependency-actions">
              <button type="button" ref={addButton} className="ghost" disabled={busy || data.channels.length < 2} onClick={add}>{t.add}</button>
              <button type="submit" className="primary" disabled={busy || !rules || (!dirty && !data.stale)}>
                {data.stale && draft.length === 0 ? t.clearStale : t.save}
              </button>
            </div>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
