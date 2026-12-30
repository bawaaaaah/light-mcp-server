import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { can, cmd, type Role } from "../api";
import { useT } from "../i18n-context";
import { OscAccess } from "../components/OscAccess";

interface Route {
  address: string;
  command: string;
  params: string[];
  description: string;
}

/** What `copied` holds after the whole table was copied (an address holds itself). */
const TABLE = "\u0000table";

/** OSC explorer (docs/specs/midi.md): every address with its parameters, searchable, one-click copy. */
export function OscPage({ role }: { role: Role }): ReactElement {
  const t = useT();
  const [routes, setRoutes] = useState<Route[]>([]);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState("");
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  useEffect(() => {
    void cmd<Route[]>("osc.table").then(setRoutes).catch(() => undefined);
  }, []);
  const shown = useMemo(() => {
    const q = query.toLowerCase();
    return routes.filter((r) => !q || r.address.includes(q) || r.description.toLowerCase().includes(q));
  }, [routes, query]);
  const copy = (text: string, key = text) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(key);
      clearTimeout(reset.current); // an earlier copy's timer must not clear this one's mark
      reset.current = setTimeout(() => setCopied(""), 1200);
    });
  };
  const exportTable = () => {
    const md = [t.oscTableHeader, "|---|---|---|", ...routes.map((r) => `| \`${r.address}\` | ${r.params.join(" ")} | ${r.description} |`)].join("\n");
    copy(md, TABLE);
  };
  return (
    <div className="osc">
      {can(role, "auth:admin") && <OscAccess />}
      <section className="bar">
        <input className="search" type="search" aria-label={t.search} placeholder={t.search} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button onClick={exportTable}>{t.copyTable}</button>
        <span role="status" className="hint">{copied === TABLE ? `✔ ${t.tableCopied}` : ""}</span>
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
