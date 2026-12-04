/** The output's start settings (output.network): the address it is sent from, and what a start does without it. */
import { useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";

export interface OutputNetworkState {
  running: { bindAddress?: string };
  saved: { bindAddress?: string; onBindFailure: "muted" | "stop" };
  restartRequired: boolean;
  addresses: string[];
}
type Draft = { bindAddress?: string; onBindFailure?: OutputNetworkState["saved"]["onBindFailure"] };

export function OutputNetwork({ network, cut, editable, onSaved }: { network: OutputNetworkState; cut: boolean; editable: boolean; onSaved: () => void }): ReactElement {
  const t = useT();
  const texts = t.outputNetwork;
  // only what the operator changed: the page reads the status again every few seconds
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saved = network.saved.bindAddress ?? "";
  const address = draft.bindAddress ?? saved;
  const policy = draft.onBindFailure ?? network.saved.onBindFailure;
  const changed = address !== saved || policy !== network.saved.onBindFailure;
  // the saved address stays listed when this machine no longer has it
  const addresses = [...new Set([...network.addresses, ...(saved ? [saved] : [])])];
  const save = () => {
    setBusy(true);
    setError("");
    void cmd("output.network", {
      ...(address === saved ? {} : { bindAddress: address || null }),
      ...(policy === network.saved.onBindFailure ? {} : { onBindFailure: policy }),
    }).then(
      () => (setDraft({}), onSaved()),
      (e: Error) => setError(e.message),
    ).finally(() => setBusy(false));
  };
  return (
    <fieldset className="output-network" disabled={!editable || busy}>
      <legend>{texts.title}</legend>
      <label>
        {texts.address}
        <select value={address} onChange={(e) => setDraft((d) => ({ ...d, bindAddress: e.target.value }))}>
          <option value="">{texts.all}</option>
          {addresses.map((ip) => <option key={ip} value={ip}>{ip}{network.addresses.includes(ip) ? "" : ` (${texts.missing})`}</option>)}
        </select>
      </label>
      <label>
        {texts.onFailure}
        <select value={policy} onChange={(e) => setDraft((d) => ({ ...d, onBindFailure: e.target.value === "stop" ? "stop" : "muted" }))}>
          <option value="muted">{texts.muted}</option>
          <option value="stop">{texts.stop}</option>
        </select>
      </label>
      {cut && policy === "stop" && !network.restartRequired && address === saved && <p className="warn">⚠ {texts.stopWarning}</p>}
      {editable && <button type="button" className="primary" disabled={!changed} onClick={save}>{t.save}</button>}
      {network.restartRequired && <p className="warn" role="status">{texts.restart}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </fieldset>
  );
}
