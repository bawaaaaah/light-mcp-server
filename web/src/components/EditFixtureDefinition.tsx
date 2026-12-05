import type { ReactElement } from "react";
import { useShowSession } from "../app-context";
import { useT } from "../i18n-context";
import { DefinitionEditor } from "./DefinitionEditor";
import { Modal } from "./Modal";

export interface FixtureDefinitionTarget {
  id: string;
  folder: "venue" | "shared";
  manufacturer: string;
  model: string;
  mode?: string;
}

/** Opens the definition a model uses, in place and without writing anything. A shared file offers its
 * two ways of saving (for everyone, or a copy for this venue) only when it is saved. */
export function EditFixtureDefinition({ target, showSession, readOnly, onClose, onSaved }: {
  target: FixtureDefinitionTarget;
  showSession: string;
  /** A read-only account consults the definition and saves nothing. */
  readOnly?: boolean;
  onClose: () => void;
  onSaved: () => void;
}): ReactElement {
  const t = useT();
  const labels = t.definitionEditor;
  if (useShowSession() === showSession) return (
    <DefinitionEditor initialSource={{ kind: "library", id: target.id, action: "edit" }}
      initialMode={target.mode} showSession={showSession} readOnly={readOnly} onClose={onClose} onSaved={onSaved} />
  );
  return (
    <Modal label={labels.editDefinition} className="narrow" onClose={onClose}>
      <h2>{target.manufacturer} {target.model}</h2>
      <p className="error" role="alert">{labels.editScopeChanged}</p>
      <div className="row">
        <button type="button" onClick={onClose}>{t.close}</button>
      </div>
    </Modal>
  );
}
