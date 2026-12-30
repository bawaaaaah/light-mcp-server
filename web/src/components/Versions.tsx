import { useEffect, useState, type ReactElement } from "react";
import { ApiError, cmd } from "../api";
import { useT } from "../i18n-context";
import type { Texts } from "../i18n";
import { quoted, beforeMark } from "../typography";
import { askConfirm, useUnmountSignal } from "./AskConfirm";

type Versioned = "looks" | "groups" | "faders" | "dashboards" | "canvases" | "fixtures" | "positions" | "colours" | "setlists";
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" });

/**
 * The question a refused canvas write asks, in the interface's words (the server's sentence names API
 * arguments): the looks whose steps would no longer line up, the shows sharing the venue. Undefined when
 * the error is not such a refusal.
 */
export function canvasQuestion(t: Texts, e: unknown): string | undefined {
  if (!(e instanceof ApiError) || !e.detail?.impact) return undefined;
  const d = e.detail as { impact: { looksAffected: { id: string; name: string }[] }; broken?: string[]; shared?: string[] };
  const looks = d.impact.looksAffected.filter((l) => d.broken?.includes(l.id)).map((l) => quoted(t, l.name));
  const tc = t.canvasEditor;
  return [...(looks.length ? [`${tc.impactSteps} ${looks.join(", ")}`] : []), ...(d.shared?.length ? [`${tc.impactShared} ${d.shared.join(", ")}`] : []), "", `${looks.length ? tc.force : tc.sharedGo}${beforeMark(t)}?`].join("\n");
}

/** What a yes to that question sends: `shared` when only the venue's other shows were in the way, `force` when looks would be left out of line. */
export function canvasPass(e: unknown): { shared: true } | { force: true } {
  return e instanceof ApiError && (e.detail as { broken?: string[] } | undefined)?.broken?.length === 0 ? { shared: true } : { force: true };
}

/**
 * A look restored or taken back without the looks it names (deleted since, `missingLooks`): they are offered too.
 */
export async function offerMissingLooks(t: Texts, result: unknown, said: (reply: unknown) => void = () => undefined): Promise<void> {
  const missing = (result as { missingLooks?: { id: string; name: string; stamp: string }[] } | undefined)?.missingLooks;
  if (!missing?.length || !(await askConfirm(t, t.restoreAlsoLooks.replace("{names}", () => missing.map((l) => quoted(t, l.name)).join(", ")), { yes: t.restoreAlsoYes, no: t.restoreAlsoNo }))) return;
  for (const look of missing) said(await cmd("history.restore", { collection: "looks", id: look.id, stamp: look.stamp }));
}

/**
 * Puts a version back (history.restore). A canvas put back is checked as any canvas put (looks of exact
 * steps that would no longer line up, a shared venue): the refusal is said, and passed on a yes.
 */
export async function restoreVersion(args: { collection: Versioned; id: string; stamp: string }, t: Texts, onWarning?: (warning: string) => void): Promise<boolean> {
  // « patched anyway, but said »: the channels taken again, a missing definition…
  const said = (r: unknown) => {
    const warning = (r as { warning?: unknown } | undefined)?.warning;
    if (typeof warning === "string" && warning) onWarning?.(warning);
  };
  let result: unknown;
  try {
    result = await cmd("history.restore", args);
  } catch (e) {
    const question = canvasQuestion(t, e);
    if (question === undefined) throw e;
    if (!(await askConfirm(t, question))) return false;
    result = await cmd("history.restore", { ...args, ...canvasPass(e) });
  }
  said(result);
  // the version is back whatever happens to the offer: its failure is a warning, the screen is still read again
  await offerMissingLooks(t, result, said).catch((e: Error) => {
    if (!onWarning) throw e;
    onWarning(e.message);
  });
  return true;
}

/**
 * Earlier versions of an object (the copy the server keeps at each change: history.list), read when
 * opened. Restoring puts one back; the current version is kept in turn, so a restore is undone the
 * same way. A DCA or fader keeps its live level.
 */
export function Versions({
  collection,
  id,
  onRestored,
  help,
  restore: restoreWith,
}: {
  collection: Versioned;
  id: string;
  onRestored: () => void;
  /** What these versions keep, when the usual sentence (a DCA's level) is off the subject. */
  help?: string;
  /** Puts a version back in the caller's own way (an editor that asks in its window); the usual restore otherwise. */
  restore?: (v: { stamp: string; at: string }) => void;
}): ReactElement {
  const t = useT();
  const unmounted = useUnmountSignal();
  const [list, setList] = useState<{ stamp: string; at: string }[] | null>(null);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const load = () =>
    void cmd<{ stamp: string; at: string }[]>("history.list", { collection, id }).then(setList, (e: Error) => setError(e.message));
  const restore = (v: { stamp: string; at: string }) => {
    if (restoreWith) return restoreWith(v); // the caller asks in its own window; the version replaced is kept in turn
    void askConfirm(t, `${t.restoreVersionConfirm}\n\n${t.replacedOn} ${when(v.at)}`, { signal: unmounted() })
      .then((yes) => yes && restoreVersion({ collection, id, stamp: v.stamp }, t, setWarning))
      .then((done) => done && onRestored(), (e: Error) => setError(e.message));
  };
  return (
    <details className="versions" onToggle={(e) => e.currentTarget.open && list === null && load()}>
      <summary>{t.versions}</summary>
      <p className="hint">{help ?? t.versionsHelp}</p>
      {list?.length === 0 && <p className="hint">{t.noVersions}</p>}
      <ul>
        {list?.map((v) => (
          <li key={v.stamp}>
            <span>
              {t.replacedOn} {when(v.at)}
            </span>{" "}
            <button onClick={() => restore(v)}>{t.restore}</button>
          </li>
        ))}
      </ul>
      {warning && <p className="warn" role="status">{warning}</p>}
      {error && (
        <p className="error" onClick={() => setError("")}>
          {error}
        </p>
      )}
    </details>
  );
}

interface Gone {
  id: string;
  name?: string;
  stamp: string;
  at: string;
}

/**
 * What was deleted and can come back (history.deleted), by kind, read when opened. Restoring puts
 * the last copy back through the usual checks.
 */
export function RecentlyDeleted({ collections, onRestored, watch }: { collections: Versioned[]; onRestored: () => void; /** Anything that changes when something may have been deleted: the list is read again while open */ watch?: unknown }): ReactElement {
  const t = useT();
  const unmounted = useUnmountSignal();
  const [lists, setLists] = useState<Partial<Record<Versioned, Gone[]>> | null>(null);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [open, setOpen] = useState(false);
  const load = () =>
    void Promise.all(collections.map((c) => cmd<Gone[]>("history.deleted", { collection: c }).then((l) => [c, l] as const)))
      .then((pairs) => setLists(Object.fromEntries(pairs)))
      .catch((e: Error) => setError(e.message));
  // read at each opening, and again while open when `watch` changes (a delete made meanwhile)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` only reads `collections`
  useEffect(() => { if (open) load(); }, [open, watch]);
  const restore = (collection: Versioned, g: Gone) => {
    void askConfirm(t, `${t.restoreDeletedConfirm} ${quoted(t, g.name ?? g.id)}${beforeMark(t)}?`, { signal: unmounted() })
      .then((yes) => yes && restoreVersion({ collection, id: g.id, stamp: g.stamp }, t, setWarning))
      .then((done) => {
        if (!done) return;
        load();
        onRestored();
      })
      .catch((e: Error) => setError(e.message));
  };
  const empty = lists !== null && collections.every((c) => !lists[c]?.length);
  return (
    <details className="versions recently-deleted" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t.recentlyDeleted}</summary>
      {empty && <p className="hint">{t.nothingDeleted}</p>}
      {collections.map((c) =>
        lists?.[c]?.length ? (
          <div key={c}>
            <h3>{t.collectionNames[c]}</h3>
            <ul>
              {lists[c]!.map((g) => (
                <li key={g.id}>
                  <span>
                    {g.name ?? g.id} <small className="hint">{c === "positions" || c === "colours" || c === "setlists" ? t.deletedOnFeminine : t.deletedOn} {when(g.at)}</small>
                  </span>{" "}
                  <button onClick={() => restore(c, g)}>{t.restore}</button>
                </li>
              ))}
            </ul>
          </div>
        ) : null,
      )}
      {warning && <p className="warn" role="status">{warning}</p>}
      {error && (
        <p className="error" onClick={() => setError("")}>
          {error}
        </p>
      )}
    </details>
  );
}
