import type { ComponentProps, ReactElement, ReactNode, Ref } from "react";
import { useT } from "../i18n-context";
import { Versions } from "./Versions";

/**
 * The footer of an editor (T47): « Enregistrer », what the editor adds beside it, « Fermer » and « Supprimer » (a saved
 * item), the error, then its versions. Without `onSave` it closes a form: the save button submits it and the row is a
 * plain one. Below 1000 px, in an editor window, the row is stuck to the bottom (`.editor-actions` in styles.css).
 */
export function EditorActions({
  onSave,
  saveLabel,
  saveDisabled,
  closeDisabled,
  deleteDisabled,
  onClose,
  onDelete,
  error,
  onDismissError,
  alert,
  errorRef,
  status,
  versions,
  children,
}: {
  /** Absent: the save button submits the form the footer ends. */
  onSave?: () => void;
  saveLabel?: ReactNode;
  saveDisabled?: boolean;
  /** Absent: no close button. */
  onClose?: () => void;
  /** The close button greyed (a save under way whose answer the editor must still show). */
  closeDisabled?: boolean;
  /** The delete button greyed (a save or a listening under way). */
  deleteDisabled?: boolean;
  /** Absent (an item not saved yet): no delete button. */
  onDelete?: () => void;
  error?: string;
  /** Given: a click on the error dismisses it. */
  onDismissError?: () => void;
  /** The error is announced at once (role alert); a form's always is. */
  alert?: boolean;
  errorRef?: Ref<HTMLSpanElement>;
  /** Shown before the error (a warning). */
  status?: ReactNode;
  /** Its versions, under the row. */
  versions?: ComponentProps<typeof Versions>;
  /** Beside the save button (save and play, duplicate…). */
  children?: ReactNode;
}): ReactElement {
  const t = useT();
  const form = !onSave;
  return (
    <>
      <div className={form ? "row editor-actions" : "row actions editor-actions"}>
        <button type={form ? "submit" : undefined} className="primary" disabled={saveDisabled} onClick={onSave}>
          {saveLabel ?? t.save}
        </button>
        {children}
        {(onClose || onDelete) && (
          <span className="row editor-actions-end">
            {onClose && (
              <button type={form ? "button" : undefined} className="ghost" disabled={closeDisabled} onClick={() => onClose()}>
                {t.close}
              </button>
            )}
            {onDelete && (
              <button type={form ? "button" : undefined} className="ghost danger" disabled={deleteDisabled} onClick={onDelete}>
                {t.delete}
              </button>
            )}
          </span>
        )}
        {status}
        {error && (
          // focusable: a message longer than its box (styles.css) scrolls with the arrow keys; only a click dismisses it
          <span ref={errorRef} className="error" role={alert || form ? "alert" : undefined} tabIndex={0} onClick={onDismissError}>
            {error}
          </span>
        )}
      </div>
      {versions && <Versions {...versions} />}
    </>
  );
}
