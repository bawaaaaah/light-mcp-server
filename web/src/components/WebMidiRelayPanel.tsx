import { useState, type ReactElement } from "react";
import { WEB_MIDI_RELAY_BOUNDS, type WebMidiRelayPolicy } from "../../../src/plugins/light/midi/relay-limits.js";
import { cmd } from "../api";
import { fill } from "../intentions";
import { useT } from "../i18n-context";
import { useWebMidiPolicy, webMidiPolicy } from "../web-midi-policy";

const fields = ["batchWindowMs", "ratePerSecond", "burst"] as const;
type NumberField = (typeof fields)[number];
type Draft = Partial<Record<NumberField, string>> & { stopOnForbidden?: boolean };

export function WebMidiRelayPanel(): ReactElement {
  const t = useT();
  const range = (field: NumberField) => fill(t.webMidiRelay.range, WEB_MIDI_RELAY_BOUNDS[field]);
  const policy = useWebMidiPolicy();
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  const change = <Field extends keyof Draft>(field: Field, value: Draft[Field]) => {
    setDraft((previous) => {
      const next = { ...previous };
      if (value === undefined) delete next[field];
      else next[field] = value;
      return next;
    });
    setSaved(false);
    setError("");
  };

  const patch: Partial<WebMidiRelayPolicy> = {};
  if (policy) {
    for (const field of fields) {
      const value = draft[field];
      if (value !== undefined && Number(value) !== policy[field]) patch[field] = Number(value);
    }
    if (draft.stopOnForbidden !== undefined && draft.stopOnForbidden !== policy.stopOnForbidden) patch.stopOnForbidden = draft.stopOnForbidden;
  }
  const changed = Object.keys(patch).length > 0;

  return (
    <section id="settings-web-midi">
      <h2>{t.webMidiRelay.title}</h2>
      <p className="hint">{t.webMidiRelay.help}</p>
      {policy ? (
        <form onSubmit={(e) => {
          e.preventDefault();
          if (!changed || busy) return;
          setBusy(true);
          setSaved(false);
          setError("");
          void cmd("midi.web.configure", patch).then(
            () => {
              webMidiPolicy.refresh();
              setDraft({});
              setSaved(true);
            },
            (failure: Error) => setError(failure.message),
          ).finally(() => setBusy(false));
        }}>
          <div className="fields">
            {fields.map((field) => (
              <div key={field}>
                <label className="field">
                  <span>{t.webMidiRelay[field]}</span>
                  <input type="number" {...WEB_MIDI_RELAY_BOUNDS[field]} step={1} required disabled={busy} aria-describedby={`relay-range-${field}`} onInvalid={(e) => e.currentTarget.setCustomValidity(range(field))} onInput={(e) => e.currentTarget.setCustomValidity("")}
                    value={draft[field] ?? String(policy[field])} onChange={(e) => change(field, Number(e.target.value) === policy[field] ? undefined : e.target.value)} />
                </label>
                <small id={`relay-range-${field}`}>{range(field)}</small>
              </div>
            ))}
          </div>
          <p><label>
            <input type="checkbox" disabled={busy} checked={draft.stopOnForbidden ?? policy.stopOnForbidden}
              onChange={(e) => change("stopOnForbidden", e.target.checked === policy.stopOnForbidden ? undefined : e.target.checked)} /> {t.webMidiRelay.stopOnForbidden}
          </label></p>
          <div className="row">
            <button className="primary" type="submit" disabled={busy || !changed}>{t.save}</button>
            {saved && <span role="status">{t.webMidiRelay.saved}</span>}
          </div>
          {error && <p className="error" role="alert">{error}</p>}
        </form>
      ) : <p role="status">{t.webMidiRelay.loading}</p>}
    </section>
  );
}
