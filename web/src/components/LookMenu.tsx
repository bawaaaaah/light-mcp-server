import { useEffect, useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { useFloatingMenu } from "./menu";
import { LookPeek } from "./LookPeek";
import { folderLabel } from "../../../src/plugins/light/show/folders.js";
import { confirmDelete } from "./confirmDelete";
import type { LookDraft } from "./LookEditor";
import { launchNotes, type LookLaunch } from "./SubLookStatus";

/**
 * Right-click (or a long press) on a look of the Show page: edit it, start or stop it, move it to
 * another folder or create one from here, duplicate or delete it, and its preview, as from its
 * button on the Live.
 */
export function LookMenu({ look, parents, folder, folders, at, onEdit, onChanged, onClose }: { look: { id: string; name: string; active: boolean; standsFor?: boolean }; parents: string[]; folder?: string; folders: string[]; at: { x: number; y: number }; onEdit: (draft: LookDraft) => void; onChanged: () => void; onClose: () => void }): ReactElement {
  const t = useT();
  const playing = look.active || look.standsFor === true;
  const { box, style } = useFloatingMenu(at, onClose);
  const [wide, setWide] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 8000); // as long as in the Show list
    return () => window.clearTimeout(timer);
  }, [note]);
  const [created, setCreated] = useState("");
  const open = (copy: boolean) =>
    void cmd<LookDraft>("look.get", { id: look.id }).then(
      (full) => (onClose(), onEdit(copy ? { ...full, id: "", name: `${full.name} (${t.copySuffix})` } : full)),
      (e: Error) => setError(e.message),
    );
  const act = (p: Promise<unknown>) => void p.then(onChanged, (e: Error) => setError(e.message));
  /** A change of folder goes through the one command, which reads the whole looks server-side; on failure the menu stays open. */
  const setFolder = (name: string) => act(cmd("show.folder.move", { ids: [look.id], ...(name ? { folder: name } : {}) }));
  const create = (name: string) => {
    if (!name.trim()) return;
    setFolder(name.trim());
    setCreated("");
  };
  return (
    <div ref={box} className={wide ? "widget-menu wide" : "widget-menu"} role="dialog" aria-label={t.lookMenu} style={style} onContextMenu={(e) => e.preventDefault()}>
      <h3>{look.name}</h3>
      {parents.length > 0 && <p className="hint">{t.subLooks.parentOf.replace("{names}", () => parents.join(", "))}</p>}
      <div className="row">
        <button className="primary" onClick={() => open(false)}>
          ✎ {t.edit}
        </button>
        <button onClick={() => act(cmd<LookLaunch | undefined>(playing ? "look.stop" : "look.go", { id: look.id }).then((done) => setNote(playing || !done ? "" : launchNotes(done, t.subLooks).join(" · "))))}>{playing ? `■ ${t.stop}` : `▶ ${t.launch}`}</button>
        <button onClick={() => open(true)}>⧉ {t.duplicate}</button>
      </div>
      <label className="field">
        <span>{t.folder}</span>
        <select value={folder ?? ""} onChange={(e) => setFolder(e.target.value)}>
          <option value="">{t.noFolder}</option>
          {folders.map((f) => (
            <option key={f} value={f}>
              {folderLabel(f)}
            </option>
          ))}
          {/* the current folder may have vanished from the list while the menu is open */}
          {folder && !folders.includes(folder) && <option value={folder}>{folder}</option>}
        </select>
      </label>
      <div className="row new-folder" role="group" aria-label={t.newFolder}>
        <input value={created} placeholder={t.newFolder} aria-label={t.newFolder} onChange={(e) => setCreated(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create(created)} />
        <button className="primary" disabled={!created.trim()} aria-label={t.newFolder} onClick={() => create(created)}>
          ✔
        </button>
      </div>
      <LookPeek id={look.id} onStage={setWide} />
      {error && <p className="error">{error}</p>}
      <p className="hint" role="status">{note}</p>
      <div className="row">
        <button className="danger" onClick={() => void confirmDelete("look", look.id, look.name, t).then((done) => done && (onClose(), onChanged()), (e: Error) => setError(e.message))}>
          {t.delete}
        </button>
        <span className="grow" />
        <button onClick={onClose}>{t.close}</button>
      </div>
    </div>
  );
}
