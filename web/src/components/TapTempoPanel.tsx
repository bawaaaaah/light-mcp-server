import { useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { tempoPolicy, useTempoPolicy } from "../tempo-policy";

/** The machine's tap tempo setting (administrator): whether the tap goes past 20..400 BPM. Saved as it is ticked. */
export function TapTempoPanel(): ReactElement {
  const t = useT();
  const policy = useTempoPolicy();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (unboundedTap: boolean) => {
    setBusy(true);
    setError("");
    void cmd("tempo.configure", { unboundedTap }).then(
      () => tempoPolicy.refresh(),
      (failure: Error) => setError(failure.message),
    ).finally(() => setBusy(false));
  };
  return (
    <section id="settings-tap-tempo">
      <h2>{t.tapTempo.title}</h2>
      {policy ? (
        <p><label>
          <input type="checkbox" disabled={busy} checked={policy.unboundedTap} aria-describedby="tap-unbounded-help" onChange={(e) => set(e.target.checked)} /> {t.tapTempo.unbounded}
        </label></p>
      ) : <p role="status">{t.tapTempo.loading}</p>}
      <p id="tap-unbounded-help" className="hint">{t.tapTempo.help}</p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
