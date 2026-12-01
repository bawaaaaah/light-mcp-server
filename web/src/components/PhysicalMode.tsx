import { useRef, useState, type ReactElement } from "react";
import type { PhysicalMode } from "../../../src/plugins/light/venue/physical-mode.js";
import { ApiError, cmd } from "../api";
import { useT } from "../i18n-context";
import { Modal } from "./Modal";
import "./PhysicalMode.css";

export interface PhysicalModeFixture {
  id: string;
  name: string;
  universe: number;
  address: number;
  /** Not installed for the open show. */
  absent?: boolean;
  physicalMode?: PhysicalMode;
}

export type PhysicalModeReview = PhysicalModeFixture & { physicalMode: Exclude<PhysicalMode, { status: "unavailable" }> };

export function PhysicalModeStatus({ fixture, canWrite, onOpen }: {
  fixture: PhysicalModeFixture;
  canWrite: boolean;
  onOpen: (review: PhysicalModeReview) => void;
}): ReactElement | null {
  const t = useT().physicalMode;
  const mode = fixture.physicalMode;
  if (!mode) return null;
  if (fixture.absent) return <span className="physical-mode-status">{t.absent}</span>;
  const label = t[mode.status];
  if (mode.status === "unavailable" || !canWrite) {
    return <span className="physical-mode-status" data-state={mode.status}>{label}</span>;
  }
  // the state is a badge (what it is), the button an action (what it does): an orange « À confirmer » read as a state yet opened the check
  return (
    <>
      <span className="physical-mode-state" data-state={mode.status}>
        {mode.status === "confirmed" ? t.patchConfirmed : t.patchUnconfirmed}
      </span>
      <button
        type="button"
        className="ghost physical-mode-status"
        aria-label={`${t.verifyMode} · ${fixture.name}`}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onOpen({ id: fixture.id, name: fixture.name, universe: fixture.universe, address: fixture.address, physicalMode: mode });
        }}
      >
        {t.verifyMode}
      </button>
    </>
  );
}

/** The operator attests to a fixed comparison. Changes in the patch require opening it again. */
export function PhysicalModeDialog({ review, current, canWrite, onSaved, onRefresh, onClose }: {
  review: PhysicalModeReview;
  current?: PhysicalModeFixture;
  canWrite: boolean;
  onSaved: (mode: PhysicalMode) => void;
  onRefresh: () => void;
  onClose: () => void;
}): ReactElement {
  const strings = useT();
  const t = strings.physicalMode;
  const mode = review.physicalMode;
  const now = current?.physicalMode;
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rejected, setRejected] = useState<"patch" | "permission">();
  const [error, setError] = useState("");
  const sending = useRef(false);
  const confirmed = mode.status === "confirmed";
  const changed = !current || current.absent || !now || now.status === "unavailable"
    || now.signature !== mode.signature || now.status !== mode.status
    || current.universe !== review.universe || current.address !== review.address
    || now.nextFreeAddress !== mode.nextFreeAddress;
  const issue = rejected === "permission" || !canWrite ? t.permission : rejected === "patch" || changed ? t.changed : error;
  const blocked = !canWrite || changed || Boolean(rejected) || busy;
  const close = () => { if (!sending.current) onClose(); };

  const confirmMode = async () => {
    if (blocked || !checked || sending.current || confirmed) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await cmd<{ physicalMode: PhysicalMode }>("venue.fixture.mode.confirm", { id: review.id, signature: mode.signature });
      onSaved(result.physicalMode);
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setRejected("permission");
      } else if (e instanceof ApiError && ["stale", "absent", "unavailable"].includes(String(e.detail?.reason))) {
        setRejected("patch");
        onRefresh();
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const presentAddress = `U${review.universe}.${review.address}`;
  return (
    <Modal label={t.title} className="physical-mode-dialog" onClose={close}>
      <h2>{t.title}</h2>
      <p className="physical-mode-fixture"><strong>{review.name}</strong> <span>{mode.manufacturer} {mode.model}</span></p>
      <p>{confirmed ? t.verified : t.help}</p>
      <dl>
        <dt>{strings.fixtureMode.dmxTitle}</dt><dd>{mode.mode}</dd>
        <dt>{strings.cols.channels}</dt><dd>{mode.channels}</dd>
        <dt>{t.patchAddress}</dt><dd>{presentAddress}</dd>
        <dt>{t.next}</dt><dd>{mode.nextFreeAddress === null ? t.noNext : `U${review.universe}.${mode.nextFreeAddress}`}</dd>
      </dl>
      {issue && <p className="error" role="alert">{issue}</p>}
      {!confirmed && (
        <>
          <label className="physical-mode-attest">
            <input type="checkbox" checked={checked} aria-disabled={blocked} onChange={(event) => { if (!blocked) setChecked(event.target.checked); }} />
            {t.attest}
          </label>
          <p className="hint">{t.record}</p>
        </>
      )}
      <div className="row physical-mode-actions">
        <button type="button" aria-disabled={busy} onClick={close}>{confirmed ? strings.close : strings.cancel}</button>
        {!confirmed && (
          <button type="button" className="primary" aria-disabled={blocked || !checked} onClick={() => void confirmMode()}>
            {busy ? t.saving : t.confirm}
          </button>
        )}
      </div>
    </Modal>
  );
}
