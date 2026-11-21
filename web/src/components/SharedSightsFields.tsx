import { useId, useState, type FormEvent, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { parseNumber } from "../manualCalibration";
import type { Point3 } from "../../../src/plugins/light/venue/target-aim";
import type { SurveyScale } from "../../../src/plugins/light/venue/triangulate";
import type { SharedCalibrationSession } from "../../../src/plugins/light/commands/shared-calibration";
import type { PlanZone } from "./StagePlan";
import { Modal } from "./Modal";

export type Mark = SharedCalibrationSession["points"][number];
export type Named = { id: string; name: string };
export type CoordinatesDraft = Record<keyof Point3, string>;
const AXES = ["x", "y", "z"] as const;
export const coordinatesDraft = (point?: Point3): CoordinatesDraft => ({
  x: point?.x.toString() ?? "",
  y: point?.y.toString() ?? "",
  z: point?.z.toString() ?? "",
});

export function parseCoordinates(draft: CoordinatesDraft): Point3 | undefined {
  const [x, y, z] = AXES.map((axis) => parseNumber(draft[axis]));
  if (x === undefined || y === undefined || z === undefined) return undefined;
  return { x, y, z };
}

export function CoordinatesFields({ draft, onChange, showErrors = false }: {
  draft: CoordinatesDraft;
  onChange: (draft: CoordinatesDraft) => void;
  showErrors?: boolean;
}): ReactElement {
  const t = useT().sharedSights;
  const id = useId();
  const labels = { x: t.right, y: t.up, z: t.away };
  return (
    <div className="survey-coordinates">
      {AXES.map((axis) => {
        const invalid = (showErrors || Boolean(draft[axis])) && parseNumber(draft[axis]) === undefined;
        return (
          <label key={axis} className="field">
            <span>{labels[axis]}</span>
            <input type="text" inputMode="decimal" autoComplete="off" value={draft[axis]} onChange={(e) => onChange({ ...draft, [axis]: e.target.value })}
              aria-invalid={invalid || undefined} aria-describedby={invalid ? `${id}-${axis}` : undefined} />
            {invalid && <small className="error" id={`${id}-${axis}`}>{t.number}</small>}
          </label>
        );
      })}
    </div>
  );
}

export function NamedOptions({ options }: { options: readonly Named[] }): ReactElement {
  return <>{options.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</>;
}

export type ScaleMode = "automatic" | "height" | "fixtures" | "points";
export interface ScaleDraft {
  mode: ScaleMode;
  fixture: string;
  a: string;
  b: string;
  metres: string;
}
export function scaleDraft(scale?: SurveyScale): ScaleDraft {
  return {
    mode: scale?.kind === "height" ? "height" : scale?.kind === "distance" ? scale.between : "automatic",
    fixture: scale?.kind === "height" ? scale.fixture : "",
    a: scale?.kind === "distance" ? scale.a : "",
    b: scale?.kind === "distance" ? scale.b : "",
    metres: scale?.kind === "height" || scale?.kind === "distance" ? String(scale.metres) : "",
  };
}

export function scaleOf(draft: ScaleDraft, fixtures: readonly Named[], points: readonly Named[]): SurveyScale | null | undefined {
  if (draft.mode === "automatic") return null;
  const metres = parseNumber(draft.metres);
  if (metres === undefined || metres <= 0) return undefined;
  if (draft.mode === "height") return fixtures.some((f) => f.id === draft.fixture) ? { kind: "height", fixture: draft.fixture, metres } : undefined;
  const choices = draft.mode === "fixtures" ? fixtures : points;
  const valid = draft.a !== draft.b && [draft.a, draft.b].every((id) => choices.some((item) => item.id === id));
  return valid ? { kind: "distance", between: draft.mode, a: draft.a, b: draft.b, metres } : undefined;
}

export function ScaleFields({ draft, fixtures, points, onChange }: {
  draft: ScaleDraft;
  fixtures: readonly Named[];
  points: readonly Named[];
  onChange: (draft: ScaleDraft) => void;
}): ReactElement {
  const t = useT().sharedSights;
  const choices = draft.mode === "fixtures" ? fixtures : points;
  const labels = { automatic: t.automatic, height: t.knownHeight, fixtures: t.distanceHeads, points: t.distanceMarks };
  const modes: readonly ScaleMode[] = ["automatic", "height", "fixtures", "points"];
  const value = parseNumber(draft.metres);
  const invalid = Boolean(draft.metres) && (value === undefined || value <= 0);
  const errorId = useId();
  return (
    <div className="survey-fields">
      <label className="field">
        <span>{t.scale}</span>
        <select value={draft.mode} onChange={(e) => {
          const mode = modes.find((option) => option === e.target.value);
          if (mode) onChange({ ...draft, mode, a: "", b: "" });
        }}>
          {modes.map((mode) => <option key={mode} value={mode} disabled={mode === "points" && points.length < 2}>{labels[mode]}</option>)}
        </select>
      </label>
      {draft.mode === "height" && (
        <label className="field">
          <span>{t.heightHead}</span>
          <select value={draft.fixture} onChange={(e) => onChange({ ...draft, fixture: e.target.value })}>
            <option value="">—</option><NamedOptions options={fixtures} />
          </select>
        </label>
      )}
      {(draft.mode === "fixtures" || draft.mode === "points") && (
        <>
          <label className="field">
            <span>{t.first}</span>
            <select value={draft.a} onChange={(e) => onChange({ ...draft, a: e.target.value, b: draft.b === e.target.value ? "" : draft.b })}>
              <option value="">—</option><NamedOptions options={choices} />
            </select>
          </label>
          <label className="field">
            <span>{t.second}</span>
            <select value={draft.b} onChange={(e) => onChange({ ...draft, b: e.target.value })}>
              <option value="">—</option><NamedOptions options={choices.filter((item) => item.id !== draft.a)} />
            </select>
          </label>
        </>
      )}
      {draft.mode !== "automatic" && (
        <label className="field">
          <span>{t.metres}</span>
          <input type="text" inputMode="decimal" autoComplete="off" value={draft.metres} onChange={(e) => onChange({ ...draft, metres: e.target.value })}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} />
          {invalid && <small className="error" id={errorId}>{t.positiveNumber}</small>}
        </label>
      )}
    </div>
  );
}

export interface MarkFields { label: string; xyz: Point3 | null; onFloor: true | string | null }
export function MarkEditor({ mark, suggestedName, zones, customOrigin, busy, error, onSave, onClose }: {
  mark?: Mark;
  suggestedName: string;
  zones: readonly PlanZone[];
  customOrigin: boolean;
  busy: boolean;
  error: string;
  onSave: (data: MarkFields) => void;
  onClose: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const title = mark ? t.editMark : t.newMark;
  const [name, setName] = useState(mark?.label ?? suggestedName);
  const [floor, setFloor] = useState<string | true | null>(mark?.onFloor ?? null);
  const [measured, setMeasured] = useState(Boolean(mark?.xyz));
  const [xyzDraft, setXyzDraft] = useState(coordinatesDraft(mark?.xyz));
  const [submitted, setSubmitted] = useState(false);
  const xyz = measured ? parseCoordinates(xyzDraft) : null;
  const close = () => { if (!busy) onClose(); };
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    if (xyz === undefined) {
      setSubmitted(true);
      const form = e.currentTarget;
      window.requestAnimationFrame(() => form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    onSave({ label: name.trim() || suggestedName, xyz, onFloor: floor });
  };
  return (
    <Modal label={title} className="survey-modal narrow" onClose={close}>
      <h2>{title}</h2>
      <form onSubmit={save}>
        <fieldset disabled={busy} className="survey-edit">
          <label className="field">
            <span>{t.markName}</span>
            <input value={name} maxLength={160} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="row">
            <label className="field">
              <span>{t.floor}</span>
              <select value={floor === true ? "room" : floor ? `zone:${floor}` : ""} onChange={(e) => setFloor(e.target.value === "room" ? true : e.target.value ? e.target.value.slice(5) : null)}>
                <option value="">{t.noFloor}</option>
                <option value="room">{t.roomFloor}</option>
                {zones.map((zone) => <option key={zone.id} value={`zone:${zone.id}`}>{zone.name}</option>)}
                {typeof floor === "string" && !zones.some((zone) => zone.id === floor) && <option value={`zone:${floor}`}>{floor}</option>}
              </select>
            </label>
          </div>
          <label className="survey-check">
            <input type="checkbox" checked={measured} onChange={(e) => setMeasured(e.target.checked)} />
            {t.measured}
          </label>
          {measured && (
            <>
              <p className="hint">{customOrigin ? t.customAxes : t.axes}</p>
              <CoordinatesFields draft={xyzDraft} onChange={setXyzDraft} showErrors={submitted} />
            </>
          )}
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row actions">
          <button className="primary" type="submit" disabled={busy}>{busy ? t.pending : t.saveMark}</button>
          <button className="ghost" type="button" disabled={busy} onClick={close}>{texts.close}</button>
        </div>
      </form>
    </Modal>
  );
}

type Placement = SharedCalibrationSession["placements"][number];
export type PlacementInput = Placement | { fixture: string; anchor: null };

export function PlacementEditor({ fixture, fixtures, points, placement, busy, error, onSave, onClose }: {
  fixture: Named;
  fixtures: readonly Named[];
  points: readonly Mark[];
  placement?: Placement;
  busy: boolean;
  error: string;
  onSave: (data: PlacementInput) => void;
  onClose: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const [anchorValue, setAnchor] = useState(placement ? `${placement.anchor.kind}:${placement.anchor.id}` : "");
  const initialDistance = placement && "metres" in placement ? placement.metres : undefined;
  const initialOffset = placement && "offset" in placement ? placement.offset : undefined;
  const [distance, setDistance] = useState(initialDistance !== undefined);
  const [offsetDraft, setOffset] = useState(coordinatesDraft(initialOffset));
  const [metresDraft, setMetres] = useState(initialDistance?.toString() ?? "");
  const [submitted, setSubmitted] = useState(false);
  const anchorId = anchorValue.slice(anchorValue.indexOf(":") + 1);
  const anchor: Placement["anchor"] = { kind: anchorValue.startsWith("point:") ? "point" : "fixture", id: anchorId };
  const offset = parseCoordinates(offsetDraft);
  const metres = parseNumber(metresDraft);
  const distanceInvalid = metres === undefined || metres <= 0;
  const distanceError = distance && (submitted || Boolean(metresDraft)) && distanceInvalid;
  const distanceErrorId = useId();
  const close = () => { if (!busy) onClose(); };
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy || !anchorId) return;
    if (distance && !distanceInvalid) {
      onSave({ fixture: fixture.id, anchor, metres });
    } else if (!distance && offset) {
      onSave({ fixture: fixture.id, anchor, offset });
    } else {
      setSubmitted(true);
      const form = e.currentTarget;
      window.requestAnimationFrame(() => form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
    }
  };
  const title = t.placementTitle.replace("{name}", () => fixture.name);
  const known = points.filter((p) => p.xyz);
  return (
    <Modal label={title} className="survey-modal narrow" onClose={close}>
      <h2>{title}</h2>
      <form onSubmit={save}>
        <fieldset disabled={busy} className="survey-edit">
          <label className="field">
            <span>{t.anchor}</span>
            <select value={anchorValue} onChange={(e) => setAnchor(e.target.value)} required>
              <option value="">—</option>
              <optgroup label={texts.heads}>
                {fixtures.filter((f) => f.id !== fixture.id).map((f) => <option key={f.id} value={`fixture:${f.id}`}>{f.name}</option>)}
              </optgroup>
              {known.length > 0 && (
                <optgroup label={t.measuredMarks}>
                  {known.map((p) => <option key={p.id} value={`point:${p.id}`}>{p.label}</option>)}
                </optgroup>
              )}
            </select>
          </label>
          <label className="field">
            <span>{t.placementMode}</span>
            <select value={distance ? "distance" : "offset"} onChange={(e) => setDistance(e.target.value === "distance")}>
              <option value="offset">{t.offset}</option>
              <option value="distance">{t.distanceOnly}</option>
            </select>
          </label>
          {distance ? (
            <label className="field">
              <span>{t.metres}</span>
              <input type="text" inputMode="decimal" autoComplete="off" value={metresDraft} onChange={(e) => setMetres(e.target.value)}
                aria-invalid={distanceError || undefined} aria-describedby={distanceError ? distanceErrorId : undefined} />
              {distanceError && <small className="error" id={distanceErrorId}>{t.positiveNumber}</small>}
            </label>
          ) : (
            <>
              <p className="hint">{t.offsetHelp}</p>
              <CoordinatesFields draft={offsetDraft} onChange={setOffset} showErrors={submitted} />
            </>
          )}
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row actions">
          <button className="primary" type="submit" disabled={busy}>{busy ? t.pending : t.savePlacement}</button>
          {placement && <button className="ghost" type="button" disabled={busy} onClick={() => onSave({ fixture: fixture.id, anchor: null })}>{t.removePlacement}</button>}
          <button className="ghost" type="button" disabled={busy} onClick={close}>{texts.close}</button>
        </div>
      </form>
    </Modal>
  );
}
