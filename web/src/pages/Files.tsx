import "../lieu.css";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { can, cmd, downloadBackup, type Role } from "../api";
import { useT } from "../i18n-context";
import { ArchiveButtons } from "../components/ArchiveButtons";
import { askConfirm } from "../components/AskConfirm";
import { PageMessage, note, type PageNote } from "../components/PageMessage";
import { Installation } from "../components/Installation";
import { IntentionsManager } from "../components/IntentionsManager";
import { quoted } from "../typography";

interface ShowRow {
  id: string;
  name: string;
  venue: string;
  active: boolean;
  changedAt: string;
}
interface BackupRow {
  file: string;
  size: number;
  createdAt: string;
  show?: string;
}
type VenueChoice = "current" | "copy" | "new";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });

const NOT_LOADED = "restore-not-loaded";

/**
 * Shows and backups, as the File menu of a lighting console: open, new, duplicate (« Enregistrer
 * sous »), rename, delete, reset, and .lightshow backups kept on the server. Opening a show switches
 * every screen (the app reloads when the open show changes).
 */
export function FilesPage({ role }: { role: Role }): ReactElement {
  const t = useT();
  const [shows, setShows] = useState<ShowRow[]>([]);
  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [rename, setRename] = useState("");
  const [draft, setDraft] = useState<{ name: string; from: string; venue: VenueChoice }>({ name: "", from: "", venue: "current" });
  const [label, setLabel] = useState("");
  const [withVenue, setWithVenue] = useState(false);
  /** What the page says after an action: a failure, or what was done (shown in view, over the page). */
  const [message, setMessage] = useState<PageNote | null>(null);
  const setError = useCallback((text: string) => setMessage(note("error", text)), []);
  const setDone = useCallback((text: string) => setMessage(note("info", text)), []);
  const closeMessage = useCallback(() => setMessage(null), []);
  const write = can(role, "show:write");
  const admin = can(role, "show:admin");

  const load = () => {
    void cmd<ShowRow[]>("show.list").then(setShows).catch((e: Error) => setError(e.message));
    void cmd<BackupRow[]>("backup.list").then(setBackups).catch(() => undefined);
  };
  useEffect(load, [setError]);
  // said after the reload a restored file asks for
  useEffect(() => {
    const list = sessionStorage.getItem(NOT_LOADED);
    if (!list) return;
    sessionStorage.removeItem(NOT_LOADED);
    setMessage(note("warning", t.notLoadedFiles.replace("{list}", () => list)));
  }, [t]);
  const act = (p: Promise<unknown>, done?: string) =>
    void p.then(
      (r) => {
        // a restore writes back what will not load: said with its success
        const notLoaded = (r as { notLoaded?: string[] } | undefined)?.notLoaded;
        // files to repair: a warning, which stays until it is closed
        if (notLoaded?.length) setMessage(note("warning", [done ?? "", t.notLoadedFiles.replace("{list}", () => notLoaded.join(" ; "))].filter(Boolean).join(" — ")));
        else setDone(done ?? "");
        load();
      },
      (e: Error) => setError(e.message),
    );
  const current = shows.find((s) => s.active);

  return (
    <div className="files">
      <PageMessage message={message} onClose={closeMessage} />
      <section>
        <h2>{t.openShow}</h2>
        <p className="current-show">
          <strong>{current?.name ?? "…"}</strong> <small className="hint">({t.venue} {current?.venue})</small>
        </p>
        {write && (
          <div className="row">
            <input aria-label={t.renameShow} placeholder={t.renameShow} value={rename} onChange={(e) => setRename(e.target.value)} />
            <button disabled={!rename.trim()} onClick={() => act(cmd("show.rename", { name: rename.trim() }).then(() => setRename("")), t.renamed)}>
              {t.rename}
            </button>
          </div>
        )}
      </section>

      <section>
        <h2>{t.shows}</h2>
        <table className="shows">
          <tbody>
            {shows.map((s) => (
              <tr key={s.id} className={s.active ? "active" : undefined}>
                <td>
                  {s.active ? "▶ " : ""}
                  {s.name}
                </td>
                <td className="hint">
                  {t.venue} {s.venue}
                </td>
                <td className="hint">{when(s.changedAt)}</td>
                <td className="row">
                  {write && !s.active && <button onClick={() => act(cmd("show.open", { id: s.id }))}>{t.open}</button>}
                  {write && (
                    <button onClick={() => setDraft({ name: `${s.name} (${t.copySuffix})`, from: s.id, venue: "current" })}>{t.duplicate}</button>
                  )}
                  {admin && !s.active && (
                    <button className="ghost" onClick={() => void askConfirm(t, `${t.deleteShowConfirm} ${quoted(t, s.name)}`, { danger: true, yes: t.delete }).then((yes) => yes && act(cmd("show.delete", { id: s.id }), t.deleted))}>
                      {t.delete}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {write && (
        <section className="new-show">
          <h2>{draft.from ? t.duplicateShow : t.newShow}</h2>
          <div className="row">
            <input aria-label={t.showName} placeholder={t.showName} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <label className="inline">
              {t.startFrom}{" "}
              <select value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })}>
                <option value="">{t.emptyShow}</option>
                {shows.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="inline">
              {t.venue}{" "}
              <select value={draft.venue} onChange={(e) => setDraft({ ...draft, venue: e.target.value as VenueChoice })}>
                <option value="current">{t.venueSame}</option>
                <option value="copy">{t.venueCopy}</option>
                <option value="new">{t.venueNew}</option>
              </select>
            </label>
            <button
              className="primary"
              disabled={!draft.name.trim()}
              onClick={() => act(cmd("show.create", { name: draft.name.trim(), from: draft.from || undefined, venue: draft.venue }).then(() => setDraft({ name: "", from: "", venue: "current" })))}
            >
              {t.createAndOpen}
            </button>
          </div>
          <p className="hint">{t.newShowHelp}</p>
        </section>
      )}

      {/* the personal intention library: this machine's, whatever show is open (T15) */}
      {write && <IntentionsManager library onError={setError} />}

      <section>
        <h2>{t.backups}</h2>
        {write && (
          <div className="row">
            <input aria-label={t.backupLabel} placeholder={t.backupLabel} value={label} onChange={(e) => setLabel(e.target.value)} />
            <button onClick={() => act(cmd("backup.create", label.trim() ? { label: label.trim() } : {}).then(() => setLabel("")), t.backupSaved)}>{t.saveBackup}</button>
          </div>
        )}
        <p className="hint">{t.archiveFileHelp}</p>
        <p className="hint">{t.autoBackupsHelp}</p>
        <ArchiveButtons
          onError={setError}
          onInfo={setDone}
          onRestored={(notLoaded) => {
            if (notLoaded?.length) sessionStorage.setItem(NOT_LOADED, notLoaded.join(" ; "));
            location.reload();
          }}
        />
        {backups.length === 0 && <p className="hint">{t.noBackups}</p>}
        <table className="backups">
          <tbody>
            {backups.map((b) => (
              <tr key={b.file}>
                <td>
                  {when(b.createdAt)}
                  {b.file.endsWith("-auto.lightshow") && <span className="badge"> {t.autoBadge}</span>}
                </td>
                <td className="hint">{b.file}</td>
                <td className="hint">{Math.max(1, Math.round(b.size / 1024))} {t.kib}</td>
                <td className="row">
                  {write && (
                    <button aria-label={`${t.lieu.restoreThisBackup} ${b.file}`} onClick={() => void askConfirm(t, `${t.restoreBackupConfirm}\n\n${b.file}`, { yes: t.restore }).then((yes) => yes && act(cmd("backup.restore", { file: b.file }), t.restored))}>{t.lieu.restoreThisBackup}</button>
                  )}
                  <button className="ghost" aria-label={`${t.download} ${b.file}`} title={t.download} onClick={() => void downloadBackup(b.file).catch((e: Error) => setError(e.message))}>
                    ⤓
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {can(role, "auth:admin") && <Installation />}

      {admin && (
        <section className="danger-zone">
          <h2>{t.resetShow}</h2>
          <p className="hint">{t.resetHelp}</p>
          <div className="row">
            <label className="inline">
              <input type="checkbox" checked={withVenue} onChange={(e) => setWithVenue(e.target.checked)} /> {t.resetVenueToo}
            </label>
            <button className="danger" onClick={() => void askConfirm(t, withVenue ? t.resetConfirmVenue : t.resetConfirm, { danger: true, yes: t.resetShow }).then((yes) => yes && act(cmd("show.reset", { venue: withVenue }), t.resetDone))}>
              {t.resetShow}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
