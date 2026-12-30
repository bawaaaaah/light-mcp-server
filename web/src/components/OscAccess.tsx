import { useEffect, useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";

const LEVELS = ["none", "play", "edit", "all"] as const;
type Level = (typeof LEVELS)[number];
interface Access {
  level: Level;
  peers: { address: string; level: Level }[];
}

/** Who may do what over OSC (docs/specs/midi.md): everybody's level and the exceptions by address. Administrators only. */
export function OscAccess(): ReactElement | null {
  const t = useT();
  const [access, setAccess] = useState<Access | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    void cmd<Access>("osc.access.get").then(setAccess, (e: Error) => setError(e.message));
  }, []);
  if (!access) return error ? <p className="error">{error}</p> : null;
  const change = (next: Access) => {
    setAccess(next);
    setSaved(false);
    setError("");
  };
  const levels = (value: Level, label: string, onChange: (level: Level) => void) => (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value as Level)}>
      {LEVELS.map((level) => (
        <option key={level} value={level}>
          {t.oscAccess.levels[level]}
        </option>
      ))}
    </select>
  );
  const peer = (at: number, patch: Partial<Access["peers"][number]>) => change({ ...access, peers: access.peers.map((p, i) => (i === at ? { ...p, ...patch } : p)) });
  return (
    <section className="osc-access">
      <h3>{t.oscAccess.title}</h3>
      <p className="hint">{t.oscAccess.help}</p>
      <label className="field">
        <span>{t.oscAccess.everybody}</span>
        {levels(access.level, t.oscAccess.everybody, (level) => change({ ...access, level }))}
      </label>
      <ul>
        {access.peers.map((p, i) => (
          <li key={i}>
            <input aria-label={t.oscAccess.address} placeholder="192.0.2.10" value={p.address} onChange={(e) => peer(i, { address: e.target.value })} />
            {levels(p.level, t.oscAccess.level, (level) => peer(i, { level }))}
            <button onClick={() => change({ ...access, peers: access.peers.filter((_, j) => j !== i) })}>{t.oscAccess.remove}</button>
          </li>
        ))}
      </ul>
      <div className="osc-access-actions">
        <button onClick={() => change({ ...access, peers: [...access.peers, { address: "", level: "all" }] })}>{t.oscAccess.add}</button>{" "}
        <button
          className="primary"
          onClick={() =>
            void cmd<Access>("osc.access.set", { ...access }).then(
              (next) => {
                change(next);
                setSaved(true);
              },
              (e: Error) => setError(e.message),
            )
          }
        >
          {t.oscAccess.save}
        </button>
        <span aria-live="polite" className="hint">
          {saved ? `✔ ${t.oscAccess.saved}` : ""}
        </span>
      </div>
      {error && <p className="error">{error}</p>}
    </section>
  );
}
