import { useId, useState, type FormEvent, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { parseNumber } from "../manualCalibration";
import { metresText } from "../target-status";
import { DRAWN_MARK_SIGMA, widthSigma } from "../../../src/plugins/light/venue/placement-uncertainty";
import { aimSpot, cachedZoneCentre } from "../zone-shape";
import type { Point3 } from "../../../src/plugins/light/venue/target-aim";
import type { SurveyScale } from "../../../src/plugins/light/venue/triangulate";
import type { SharedCalibrationSession } from "../../../src/plugins/light/commands/shared-calibration";
import { StagePlan, type PlanGhost, type PlanZone } from "./StagePlan";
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

export type ScaleMode = "automatic" | "width" | "drawnWidth" | "relative" | "height" | "fixtures" | "points";
export interface ScaleDraft {
  mode: ScaleMode;
  fixture: string;
  zone: string;
  a: string;
  b: string;
  metres: string;
}
const scaleModes = ["automatic", "height", "fixtures", "points"] as const;

export function scaleDraft(scale?: SurveyScale, zones?: readonly PlanZone[]): ScaleDraft {
  const stage = zones?.find((zone) => zone.type === "stage") ?? zones?.[0];
  let mode: ScaleMode = zones ? (stage ? "width" : "height") : "automatic";
  if (scale?.kind === "height") mode = "height";
  if (scale?.kind === "distance") mode = scale.between;
  if (scale?.kind === "stageWidth") mode = scale.metres === undefined ? "drawnWidth" : "width";
  if (scale?.kind === "relative" && zones) mode = "relative";
  return {
    mode,
    fixture: scale?.kind === "height" ? scale.fixture : "",
    zone: scale?.kind === "stageWidth" ? scale.zone ?? stage?.id ?? "" : stage?.id ?? "",
    a: scale?.kind === "distance" ? scale.a : "",
    b: scale?.kind === "distance" ? scale.b : "",
    metres: scale && "metres" in scale && scale.metres !== undefined ? String(scale.metres) : "",
  };
}

export function scaleOf(draft: ScaleDraft, fixtures: readonly Named[], points: readonly Named[], zones: readonly PlanZone[] = []): SurveyScale | null | undefined {
  if (draft.mode === "automatic") return null;
  if (draft.mode === "relative") return { kind: "relative" };
  const metres = parseNumber(draft.metres);
  if (draft.mode === "width" || draft.mode === "drawnWidth") {
    const zone = zones.find((item) => item.id === draft.zone);
    if (!zone) return undefined;
    if (draft.mode === "drawnWidth") return { kind: "stageWidth", zone: zone.id };
    return metres !== undefined && metres > 0 ? { kind: "stageWidth", zone: zone.id, metres } : undefined;
  }
  if (metres === undefined || metres <= 0) return undefined;
  if (draft.mode === "height") return fixtures.some((f) => f.id === draft.fixture) ? { kind: "height", fixture: draft.fixture, metres } : undefined;
  const choices = draft.mode === "fixtures" ? fixtures : points;
  const valid = draft.a !== draft.b && [draft.a, draft.b].every((id) => choices.some((item) => item.id === id));
  return valid ? { kind: "distance", between: draft.mode, a: draft.a, b: draft.b, metres } : undefined;
}

export function ScaleFields({ draft, fixtures, points, zones, onChange }: {
  draft: ScaleDraft;
  fixtures: readonly Named[];
  points: readonly Named[];
  zones?: readonly PlanZone[];
  onChange: (draft: ScaleDraft) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const choices = draft.mode === "fixtures" ? fixtures : points;
  const labels = { automatic: t.automatic, height: t.knownHeight, fixtures: t.distanceHeads, points: t.distanceMarks,
    width: t.quickWidth, drawnWidth: t.quickDrawnWidth, relative: t.quickRelative };
  const modes: readonly ScaleMode[] = zones ? ["width", "drawnWidth", "height", "relative", "fixtures", "points", "automatic"] : scaleModes;
  const width = draft.mode === "width" || draft.mode === "drawnWidth";
  const widthZone = zones?.find((zone) => zone.id === draft.zone);
  const drawnWidth = widthZone && Math.max(...widthZone.polygon.map(([x]) => x)) - Math.min(...widthZone.polygon.map(([x]) => x));
  const drawnHint = drawnWidth === undefined ? "" : `${metresText(drawnWidth, texts.decimalMark)} ± ${metresText(widthSigma(drawnWidth, false), texts.decimalMark)} m`;
  const value = parseNumber(draft.metres);
  const invalid = Boolean(draft.metres) && (value === undefined || value <= 0);
  const errorId = useId();
  return (
    <div className="survey-fields">
      <label className="field">
        <span>{t.scale}</span>
        <select value={draft.mode} onChange={(e) => {
          const mode = modes.find((option) => option === e.target.value);
          if (mode) onChange({ ...draft, mode, a: "", b: "", metres: zones ? "" : draft.metres });
        }}>
          {modes.map((mode) => <option key={mode} value={mode} disabled={(mode === "points" && points.length < 2) || ((mode === "width" || mode === "drawnWidth") && !zones?.length)}>{labels[mode]}</option>)}
        </select>
      </label>
      {width && zones && (
        <label className="field">
          <span>{t.quickWidthZone}</span>
          <select value={draft.zone} onChange={(e) => onChange({ ...draft, zone: e.target.value })}>
            {!widthZone && <option value="">—</option>}
            <NamedOptions options={zones} />
          </select>
        </label>
      )}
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
      {draft.mode !== "automatic" && draft.mode !== "drawnWidth" && draft.mode !== "relative" && (
        <label className="field">
          <span>{width ? t.quickWidthMetres : t.metres}</span>
          <input type="text" inputMode="decimal" autoComplete="off" value={draft.metres} onChange={(e) => onChange({ ...draft, metres: e.target.value })}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} />
          {invalid && <small className="error" id={errorId}>{t.positiveNumber}</small>}
        </label>
      )}
      {width && <p className="hint survey-width-note">{draft.mode === "drawnWidth" ? `${t.quickDrawnHelp} ${drawnHint}` : t.quickTypedHelp}</p>}
    </div>
  );
}

type KnownMark = NonNullable<Mark["known"]>;
export interface MarkFields { label: string; xyz: Point3 | null; onFloor: true | string | null; known?: KnownMark | null }
export function MarkEditor({ mark, suggestedName, zones, quick, customOrigin, busy, error, onSave, onClose }: {
  mark?: Mark;
  suggestedName: string;
  zones: readonly PlanZone[];
  quick: boolean;
  customOrigin: boolean;
  busy: boolean;
  error: string;
  onSave: (data: MarkFields) => void;
  onClose: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const title = mark ? t.editMark : t.newMark;
  const [name, setName] = useState(mark?.label ?? (quick ? "" : suggestedName));
  const [floor, setFloor] = useState<string | true | null>(mark?.onFloor ?? null);
  const [measured, setMeasured] = useState(Boolean(mark?.xyz));
  const [xyzDraft, setXyzDraft] = useState(coordinatesDraft(mark?.xyz));
  const [submitted, setSubmitted] = useState(false);
  const startingAnchor = mark?.known && "zone" in mark.known ? mark.known : undefined;
  const stage = zones.find((item) => item.type === "stage") ?? zones[0];
  const [drawn, setDrawn] = useState(Boolean(startingAnchor || (!mark && quick && stage)));
  const [zoneId, setZone] = useState(startingAnchor?.zone ?? stage?.id ?? "");
  const [anchor, setAnchor] = useState(startingAnchor?.anchor ?? (stage?.aim ? "aim" : "centre"));
  const [heightDraft, setHeight] = useState(startingAnchor?.height?.toString() ?? "");
  const zone = zones.find((item) => item.id === zoneId);
  const anchors: Named[] = [{ id: "centre", name: t.quickCentre }];
  if (zone?.aim) anchors.push({ id: "aim", name: t.quickAim });
  const corners = zone?.outline?.kind === "ellipse" ? [] : zone?.polygon ?? [];
  corners.forEach((_, index) => anchors.push({ id: `corner-${index}`, name: t.quickCorner(index + 1) }));
  const selectedAnchor = anchors.find((item) => item.id === anchor);
  const corner = anchor.startsWith("corner-") ? corners[Number(anchor.slice(7))] : undefined;
  const height = parseNumber(heightDraft);
  const invalidHeight = heightDraft.trim() !== "" && height === undefined;
  const known = drawn && zone && selectedAnchor && !invalidHeight ? { zone: zone.id, anchor, height } : null;
  const approximateLabel = zone && selectedAnchor ? `${zone.name} · ${selectedAnchor.name}`.slice(0, 160) : suggestedName;
  const defaultName = drawn ? approximateLabel : suggestedName;
  const ghost: PlanGhost | undefined = drawn && zone && selectedAnchor ? {
    id: "selected-mark", name: selectedAnchor.name, description: approximateLabel,
    position: corner ? { x: corner[0], y: corner[1], z: zone.floorHeight + (height ?? 0) } :
      { ...(anchor === "aim" ? aimSpot(zone) : cachedZoneCentre(zone.polygon)), z: zone.floorHeight + (height ?? (anchor === "aim" ? zone.aim?.height ?? 1.5 : 0)) },
  } : undefined;
  const xyz = !drawn && measured ? parseCoordinates(xyzDraft) : null;
  const close = () => { if (!busy) onClose(); };
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    if (xyz === undefined || (drawn && !known)) {
      setSubmitted(true);
      const form = e.currentTarget;
      window.requestAnimationFrame(() => form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    const existingKnown = mark?.known && !("zone" in mark.known) && !measured ? mark.known : null;
    onSave({ label: name.trim() || defaultName, xyz, onFloor: drawn ? null : floor, known: drawn ? known : existingKnown });
  };
  return (
    <Modal label={title} className="survey-modal narrow" onClose={close}>
      <h2>{title}</h2>
      <form onSubmit={save}>
        <fieldset disabled={busy} className="survey-edit">
          {(quick || startingAnchor) && (
            <label className="field">
              <span>{t.quickMarkType}</span>
              <select value={drawn ? "drawn" : "free"} onChange={(e) => setDrawn(e.target.value === "drawn")}>
                <option value="drawn" disabled={!zones.length && !startingAnchor}>{t.quickMark}</option>
                <option value="free">{t.quickFreeMark}</option>
              </select>
            </label>
          )}
          {drawn && (
            <>
              <div className="survey-fields">
                <label className="field">
                  <span>{t.quickWidthZone}</span>
                  <select value={zoneId} required onChange={(e) => {
                    const chosen = zones.find((item) => item.id === e.target.value);
                    setZone(e.target.value);
                    setAnchor(chosen?.aim ? "aim" : "centre");
                    setHeight("");
                  }}>
                    {!zone && <option value={zoneId}>—</option>}
                    <NamedOptions options={zones} />
                  </select>
                </label>
                <label className="field">
                  <span>{t.quickAnchor}</span>
                  <select value={anchor} onChange={(e) => { setAnchor(e.target.value); setHeight(""); }} required>
                    {!selectedAnchor && <option value={anchor}>—</option>}
                    <NamedOptions options={anchors} />
                  </select>
                </label>
              </div>
              <label className="field">
                <span>{t.quickMarkHeight}</span>
                <input type="text" inputMode="decimal" autoComplete="off" aria-invalid={invalidHeight || undefined}
                  value={heightDraft} placeholder={String(anchor === "aim" ? (zone?.aim?.height ?? 1.5) : 0)} onChange={(e) => setHeight(e.target.value)} />
                {invalidHeight && <small className="error">{t.number}</small>}
              </label>
              {ghost && zone && (
                <div className="survey-mark-plan">
                  <StagePlan fixtures={[]} zones={[zone]} ghosts={[ghost]} shownColors={{}} onError={() => undefined} compact height={140} />
                </div>
              )}
              <p className="hint">{t.quickMarkHelp.replace("{sigma}", metresText(mark?.priorSigma ?? DRAWN_MARK_SIGMA, texts.decimalMark))}</p>
            </>
          )}
          <label className="field">
            <span>{t.markName}</span>
            <input value={name} placeholder={defaultName} maxLength={160} onChange={(e) => setName(e.target.value)} />
          </label>
          {!drawn && (
            <>
              <div className="row">
                <label className="field">
                  <span>{t.floor}</span>
                  <select value={floor === true ? "room" : floor ? `zone:${floor}` : ""} onChange={(e) => setFloor(e.target.value === "room" ? true : e.target.value ? e.target.value.slice(5) : null)}>
                    <option value="">{t.noFloor}</option>
                    <option value="room">{t.roomFloor}</option>
                    {zones.map((item) => <option key={item.id} value={`zone:${item.id}`}>{item.name}</option>)}
                    {typeof floor === "string" && !zones.some((item) => item.id === floor) && <option value={`zone:${floor}`}>{floor}</option>}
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
            </>
          )}
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row actions">
          <button className="primary" type="submit" disabled={busy || (drawn && !known)}>{busy ? t.pending : t.saveMark}</button>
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
