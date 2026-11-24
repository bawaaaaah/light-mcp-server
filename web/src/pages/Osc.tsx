import { useEffect, useMemo, useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";

interface Route {
  address: string;
  command: string;
  params: string[];
  description: string;
}

/** OSC explorer (docs/specs/midi.md): every address with its parameters, searchable, one-click copy. */
export function OscPage(): ReactElement {
  const t = useT();
  const [routes, setRoutes] = useState<Route[]>([]);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState("");
  const [tableCopied, setTableCopied] = useState(false);
  useEffect(() => {
    void cmd<Route[]>("osc.table").then(setRoutes).catch(() => undefined);
  }, []);
  const shown = useMemo(() => {
    const q = query.toLowerCase();
    return routes.filter((r) => !q || r.address.includes(q) || r.description.toLowerCase().includes(q));
  }, [routes, query]);
  const copy = (text: string, done?: () => void) => {
    void navigator.clipboard?.writeText(text).then(() => {
      (done ?? (() => setCopied(text)))();
      setTimeout(() => (done ? setTableCopied(false) : setCopied("")), 1200);
    });
  };
  const exportTable = () => {
    const md = [t.oscTableHeader, "|---|---|---|", ...routes.map((r) => `| \`${r.address}\` | ${r.params.join(" ")} | ${r.description} |`)].join("\n");
    copy(md, () => setTableCopied(true));
  };
  return (
    <div className="osc">
      <section className="bar">
        <input className="search" type="search" aria-label={t.search} placeholder={t.search} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button onClick={exportTable}>{tableCopied ? t.tableCopied : t.copyTable}</button>
        <span className="hint">{t.oscHelp}</span>
      </section>
      {routes.length > 0 && shown.length === 0 && <p className="hint">{t.noMatch}</p>}
      <table>
        <tbody>
          {shown.map((r) => (
            <tr key={r.address}>
              <td>
                <code>{r.address}</code>
              </td>
              <td>
                <small>{r.params.join(" ")}</small>
              </td>
              <td>{r.description}</td>
              <td>
                <button className="ghost" aria-label={`${t.copyAddress} ${r.address}`} title={copied === r.address ? t.copied : t.copyAddress} onClick={() => copy(r.address)}>
                  {copied === r.address ? "✔" : "⧉"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
