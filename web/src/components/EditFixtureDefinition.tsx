import { useRef, useState, type ReactElement } from "react";
import { cmd } from "../api";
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

export function EditFixtureDefinition({ target, showSession, onClose, onSaved }: {
  target: FixtureDefinitionTarget;
  showSession: string;
  onClose: () => void;
  onSaved: () => void;
}): ReactElement {
  const t = useT();
  const labels = t.definitionEditor;
  const stale = useShowSession() !== showSession;
  const [privateId, setPrivateId] = useState(target.folder === "venue" ? target.id : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const working = useRef(false);
  const createCopy = async () => {
    if (stale || working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      const { id } = await cmd<{ id: string }>("library.duplicate", {
        id: target.id, sameName: true, requireEffective: true,
      }, { showSession });
      setPrivateId(id);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  if (privateId && !stale) return (
    <DefinitionEditor initialSource={{ kind: "library", id: privateId, action: "edit" }}
      initialMode={target.mode} showSession={showSession} onClose={onClose} onSaved={onSaved} />
  );
  return (
    <Modal label={labels.editDefinition} className="narrow" onClose={() => { if (!working.current) onClose(); }}>
      <h2>{target.manufacturer} {target.model}</h2>
      {!stale && <p>{labels.editVenueHelp}</p>}
      {(stale || error) && <p className="error" role="alert">{stale ? labels.editScopeChanged : error}</p>}
      <div className="row">
        <button type="button" onClick={onClose} disabled={busy}>{stale ? t.close : t.cancel}</button>
        {!stale && <button type="button" className="primary" onClick={() => void createCopy()} disabled={busy}>
          {busy ? t.loading : labels.editVenueCopy}
        </button>}
      </div>
    </Modal>
  );
}
