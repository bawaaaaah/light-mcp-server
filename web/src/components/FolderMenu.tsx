import { useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { useBoxFocus, useFloatingMenu, useMenuFocus } from "./menu";
import { folderLabel } from "../../../src/plugins/light/show/folders.js";
import { askConfirm } from "./AskConfirm";
import { isTouchPrimary } from "../touch";

/**
 * Right-click (or a long press) on a folder header of the Show list: rename it (its `dossier:` tag
 * is rewritten on every look, its sub-folders keep their tail, an existing name merges the two),
 * create a sub-folder into it, or disband it (its looks — the whole subtree — go back « sans
 * dossier », the looks themselves stay). Written through the folder commands.
 */
export function FolderMenu({ folder, at, onChanged, onClose, returnFocus }: { folder: string; at: { x: number; y: number }; onChanged: () => void; onClose: () => void; /** the folder's header, where the focus goes back on close */ returnFocus?: () => HTMLElement | null | undefined }): ReactElement {
  const t = useT();
  const { box, style } = useFloatingMenu(at, onClose);
  // Tab stays inside; the focus goes back to the folder's header on close (not to what had it before a long press)
  const trap = useMenuFocus(box, returnFocus);
  const [mode, setMode] = useState<"idle" | "rename" | "sub">("idle");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  // the name takes the focus with a keyboard; with a finger the menu does (the button pressed is gone, the name's focus would raise the on-screen keyboard)
  const nameFirst = !isTouchPrimary();
  // opened, the menu holds the focus, so that Tab goes round its actions at once
  useBoxFocus(box, mode === "idle");
  useBoxFocus(box, mode !== "idle" && !nameFirst);
  const act = (p: Promise<unknown>) => void p.then(() => (onClose(), onChanged()), (e: Error) => setError(e.message));
  const submit = () => {
    const v = name.trim();
    if (!v) return;
    void act(cmd(mode === "sub" ? "show.folder.create" : "show.folder.rename", mode === "sub" ? { folder: v } : { from: folder, to: v }));
  };
  return (
    <div ref={box} className="widget-menu" role="dialog" tabIndex={-1} aria-label={t.folder} style={style} onContextMenu={(e) => e.preventDefault()} onKeyDown={trap}>
      <h3>{folderLabel(folder)}</h3>
      {mode === "idle" ? (
        <div className="row">
          <button className="primary" onClick={() => (setMode("rename"), setName(folder))}>
            {t.renameFolder}
          </button>
          <button onClick={() => (setMode("sub"), setName(`${folder}/`))}>
            {t.newSub}
          </button>
          <button className="danger" onClick={() => void askConfirm(t, t.disbandFolderConfirm.replace("{name}", () => folder), { danger: true, yes: t.disbandFolder }).then((yes) => yes && act(cmd("show.folder.delete", { folder })))}>
            {t.disbandFolder}
          </button>
        </div>
      ) : (
        <div className="row new-folder">
          <input
            autoFocus={nameFirst}
            value={name}
            aria-label={mode === "sub" ? t.newSub : t.renameFolder}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void submit()}
          />
          <button className="primary" disabled={!name.trim()} aria-label={t.save} title={t.save} onClick={() => void submit()}>
            ✔
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <span className="grow" />
        <button onClick={onClose}>{t.close}</button>
      </div>
    </div>
  );
}
