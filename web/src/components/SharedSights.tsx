import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { askConfirm } from "./AskConfirm";
import { cmd } from "../api";
import { estimatedMiss, type AimReply } from "../aim-feedback";
import { useT } from "../i18n-context";
import { useDomainEvents } from "../hooks/useTopic";
import { useMotionHeads } from "../hooks/useMotionHeads";
import { defaultSpan, type PadSpan } from "../correctionPad";
import { metresText } from "../target-status";
import type { SharedCalibrationSession } from "../../../src/plugins/light/commands/shared-calibration";
import { scalePlanPoint, scalePlanZone } from "../../../src/plugins/light/venue/plan-scale";
import type { Point3 } from "../../../src/plugins/light/venue/target-aim";
import type { SurveyCoverage, SurveyFailure, SurveyResult, SurveyScale, SurveySolution } from "../../../src/plugins/light/venue/triangulate";
import { StagePlan, type PlanFixture, type PlanGhost, type PlanZone } from "./StagePlan";
import { XyPad } from "./XyPad";
import { QuickPlacement, eyeSetup, type EyeDrafts, type EyePlacement, type PriorSigma } from "./QuickPlacement";
import { ResizeMeasurements, ResizeReview, type ResizePreview } from "./SurveyResize";
import {
  CoordinatesFields, MarkEditor, NamedOptions, PlacementEditor, ScaleFields, coordinatesDraft, parseCoordinates, scaleDraft, scaleOf,
  type Mark, type Named,
} from "./SharedSightsFields";
import "./SharedSights.css";

interface SurveyReport {
  session: SharedCalibrationSession | null;
  coverage?: SurveyCoverage;
  problem?: string;
  sharedWith: string[];
  eligibleFixtures: string[];
}
type MarkReply = SurveyReport & { point: string };
type SightingReply = SurveyReport & { note?: string };
type Preview = SurveySolution & { preview: string; applicable: boolean; sharedWith: string[]; frozen: string[]; proposal?: string; resize?: ResizePreview };
type SolveReply = Preview | (Extract<SurveyResult, { ok: false }> & { applicable: false; sharedWith: string[] });
type ViewResult = { revision: string; reply: SolveReply; scale: SurveyScale | null; fixtures: PlanFixture[]; zones: PlanZone[] };
type Mutation = "start" | "point" | "sight" | "unsight" | "forget" | "place" | "clear";
type Editor = { kind: "mark"; id?: string } | { kind: "placement"; id: string };
type Fixture = Pick<PlanFixture, "id" | "name" | "position" | "mount">;
type SetupArgs = { fixtures: string[]; reference: string; fixedTilt: string[]; origin: Point3; scale?: SurveyScale; priorSigma?: PriorSigma };
const zero = { x: 0, y: 0, z: 0 };

function Setup({ heads, zones, busy, onStart, onError }: {
  heads: PlanFixture[];
  zones: PlanZone[];
  busy: boolean;
  onStart: (args: SetupArgs, placements: EyePlacement[]) => void;
  onError: (message: string) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const [quick, setQuick] = useState(false);
  const [eyeDrafts, setEyeDrafts] = useState<EyeDrafts>({});
  const [selectedIds, setSelected] = useState<string[]>([]);
  const [referenceId, setReference] = useState("");
  const [fixedTilt, setFixedTilt] = useState<string[]>([]);
  const [originDraft, setOrigin] = useState(coordinatesDraft(zero));
  const [scale, setScale] = useState(() => scaleDraft());
  const selected = heads.filter((head) => selectedIds.includes(head.id));
  const reference = selected.find((head) => head.id === referenceId) ?? selected.find((head) => head.position) ?? selected[0];
  const origin = quick ? zero : parseCoordinates(originDraft);
  const measure = scaleOf(scale, selected, []);
  const eye = quick ? eyeSetup(selected, eyeDrafts) : undefined;
  const valid = selected.length >= 2 && reference && origin && (quick ? eye !== undefined : measure !== undefined);
  const missing = busy || valid ? "" : selected.length < 2 ? texts.lieu.startNeedsTwo : !origin ? texts.lieu.startNeedsOrigin : quick ? texts.lieu.startNeedsEye : texts.lieu.startNeedsScale;
  const toggle = (items: string[], id: string) => items.includes(id) ? items.filter((value) => value !== id) : items.concat(id);
  const start = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy && valid) {
      onStart({
        fixtures: selected.map((head) => head.id),
        reference: reference.id,
        fixedTilt: fixedTilt.filter((id) => selected.some((head) => head.id === id)),
        origin: { x: origin.x, y: origin.z, z: origin.y },
        ...(!quick && measure ? { scale: measure } : {}),
        ...(eye ? { priorSigma: eye.priorSigma } : {}),
      }, eye?.placements ?? []);
    }
  };
  return (
    <form onSubmit={start}>
      {heads.length < 2 ? <p className="hint">{t.needsHeads}</p> : (
        <fieldset disabled={busy} className="survey-edit">
          <div className="survey-modes" role="group" aria-label={t.mode}>
            <button type="button" aria-pressed={!quick} onClick={() => setQuick(false)}>{t.title}</button>
            <button type="button" aria-pressed={quick} onClick={() => setQuick(true)}>{t.quickMode}</button>
          </div>
          {quick && <p className="hint">{t.quickHelp}</p>}
          <h3>{t.setup}</h3>
          <p className="hint">{t.setupHelp}</p>
          <fieldset className="survey-choices">
            <legend className="sr-only">{texts.heads}</legend>
            {heads.map((head) => (
              <label className="survey-check" key={head.id}>
                <input type="checkbox" checked={selectedIds.includes(head.id)} onChange={() => setSelected((ids) => toggle(ids, head.id))}
                  disabled={!selectedIds.includes(head.id) && selected.length >= 10} />
                {head.name}
              </label>
            ))}
          </fieldset>
          {selected.length === 10 && <small className="hint">{t.maximumHeads}</small>}
          {quick && selected.length > 0 && <QuickPlacement heads={selected} zones={zones} drafts={eyeDrafts} busy={busy} onError={onError}
            onChange={(changes) => setEyeDrafts((current) => ({ ...current, ...changes }))} />}
          <label className="field survey-choice">
            <span>{t.reference}</span>
            <select value={reference?.id ?? ""} onChange={(e) => setReference(e.target.value)}>
              {!reference && <option value="">—</option>}
              <NamedOptions options={selected} />
            </select>
          </label>
          {!quick && reference && !reference.position && <small className="hint">{t.referenceHelp}</small>}
          <details>
            <summary>{t.fixedTilt}</summary>
            <fieldset className="survey-choices">
              <legend className="sr-only">{t.fixedTilt}</legend>
              {selected.map((head) => (
                <label className="survey-check" key={head.id}>
                  <input type="checkbox" checked={fixedTilt.includes(head.id)} onChange={() => setFixedTilt((ids) => toggle(ids, head.id))} />
                  {head.name}
                </label>
              ))}
            </fieldset>
          </details>
          {!quick && <>
            <fieldset className="survey-origin">
              <legend>{t.origin}</legend>
              <p className="hint">{t.originHelp}</p>
              <CoordinatesFields draft={originDraft} onChange={setOrigin} showErrors />
            </fieldset>
            <ScaleFields draft={scale} fixtures={selected} points={[]} onChange={setScale} />
          </>}
          <div className="row actions">
            <button className="primary" type="submit" disabled={!valid || busy} aria-describedby={missing ? "survey-start-state" : undefined}>{busy ? t.pending : t.start}</button>
          </div>
          {/* a disabled button says nothing: what it still lacks is said beside it */}
          <p id="survey-start-state" className="hint" aria-live="polite">{missing}</p>
        </fieldset>
      )}
    </form>
  );
}

interface Travel {
  panMax: number;
  tiltMax: number;
  step: PadSpan["step"];
  fine: PadSpan["fine"];
}

function SightingPad({ mark, head, busy, onPending, onSight, onUnsight, onAim, onError }: {
  mark: Mark;
  head: Fixture;
  busy: boolean;
  onPending: (value: boolean) => void;
  onSight: () => void;
  onUnsight: () => void;
  onAim: () => Promise<boolean>;
  onError: (message: string) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const { heads, refresh } = useMotionHeads({ fixtures: [head.id] });
  const motion = heads[0];
  const [padPending, setPadPending] = useState(false);
  const [span, setSpan] = useState<PadSpan>();
  const [reading, setReading] = useState(false);
  const seen = mark.sights.some((sight) => sight.fixture === head.id);
  const frozen = motion?.motion?.lock === "hard";
  const held = motion?.motion?.pan.layer === "manual" && motion.motion.tilt.layer === "manual";
  const moving = motion?.motion?.pan.moving || motion?.motion?.tilt.moving;
  const canAim = Boolean(head.position && (mark.xyz || mark.known || mark.sights.filter((sight) => sight.fixture !== head.id).length >= 2));
  const disabled = busy || padPending || reading;
  const asyncSpan = async () => {
    const center = motion?.sent ?? motion?.manual;
    if (!center || disabled) return;
    setReading(true);
    try {
      const travel = await cmd<Travel>("venue.fixture.travel", { fixture: head.id });
      setSpan({ center, half: defaultSpan(travel.step), travel: { pan: travel.panMax, tilt: travel.tiltMax }, fine: travel.fine, step: travel.step });
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setReading(false);
    }
  };
  return (
    <div className="survey-sighting">
      <p className="hint">{t.movingHelp}</p>
      <div className="row survey-pad-options" role="group" aria-label={t.padSpan}>
        <button type="button" className={span ? "ghost" : "ghost on"} aria-pressed={!span} disabled={disabled} onClick={() => setSpan(undefined)}>{t.fullPad}</button>
        <button type="button" className={span ? "ghost on" : "ghost"} aria-pressed={Boolean(span)} disabled={disabled || !(motion?.sent ?? motion?.manual)}
          onClick={() => void asyncSpan()}>{t.finePad}{span ? ` ±${span.half}°` : ""}</button>
        {span && <button type="button" className="ghost" disabled={disabled} onClick={() => void asyncSpan()}>{t.recenter}</button>}
      </div>
      <div className="calibration-pad">
        <XyPad fixture={head.id} label={head.name} disabled={busy || reading} span={span} onError={onError} onWritePending={(pending) => {
          setPadPending(pending);
          onPending(pending);
        }} />
      </div>
      <div className="survey-pad-controls">
        <p className="hint">{frozen ? texts.motionLock.calibrationFrozen : !held ? t.held : t.captureHelp}</p>
        <div className="row actions">
          <button className="primary" type="button" disabled={disabled || frozen || !held || moving}
            onClick={onSight}>{seen ? t.rerecord : t.record}</button>
          {seen && <button type="button" className="ghost" disabled={disabled} onClick={onUnsight}>{t.unsight}</button>}
          {canAim && <button type="button" disabled={disabled || frozen} onClick={() => void onAim().then((done) => {
            if (done) {
              setSpan(undefined);
              refresh();
            }
          })}>{t.suggestAim}</button>}
        </div>
      </div>
    </div>
  );
}

function Failure({ failure, headName, markName, busy, onRetake }: {
  failure: Extract<SurveyResult, { ok: false }>;
  headName: (id: string) => string;
  markName: (id: string) => string;
  busy: boolean;
  onRetake: (point: string, fixture: string) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const messages: Partial<Record<SurveyFailure, string>> = {
    "invalid-input": t.invalid,
    "insufficient-anchors": t.needsAnchors,
    "reference-position": t.needsReference,
    "height-needs-floor": t.needsFloor,
    "relative-floor-levels": t.relativeFloors,
    coverage: t.notEnough,
    degenerate: t.geometry,
    "aligned-points": t.aligned,
    nonphysical: t.nonphysical,
    "no-convergence": t.noConvergence,
    "inconsistent-controls": t.inconsistent,
    "high-residual": t.highResidual,
  };
  return (
    <div className="survey-failure">
      <p className="error" role="alert">{messages[failure.reason] ?? t.invalid}</p>
      {failure.reason === "high-residual" && (failure.suspects ? (
        <>
          <p className="hint">{t.retakeFirst}</p>
          <ul>
            {failure.suspects.map((sight) => (
              <li key={`${sight.point}:${sight.fixture}`}>
                <span>{markName(sight.point)} · {headName(sight.fixture)} · {metresText(sight.errorDeg, texts.decimalMark)}°</span>{" "}
                <button type="button" className="ghost" onClick={() => onRetake(sight.point, sight.fixture)} disabled={busy}>{t.retake}</button>
              </li>
            ))}
          </ul>
        </>
      ) : <p className="hint">{t.retakeAll}</p>)}
    </div>
  );
}

const format = (value: number, decimalMark: string) => Number.isFinite(value) ? metresText(value, decimalMark) : "—";

function Coverage({ coverage, sights, headName, markName }: {
  coverage: SurveyCoverage | undefined;
  sights: number;
  headName: (id: string) => string;
  markName: (id: string) => string;
}): ReactElement {
  const t = useT().sharedSights;
  return (
    <div className="survey-coverage">
      <p role="status">{t.coverage(sights, coverage?.missingSights ?? 0, coverage?.additionalPoints ?? 0)}</p>
      {coverage && (
        <>
          {!coverage.connected && <p className="hint">{t.disconnected}</p>}
          {coverage.underseen.length + coverage.underseenFixtures.length > 0 && (
            <ul className="hint">
              {coverage.underseen.map(({ point }) => <li key={point}>{t.incompleteMark.replace("{name}", () => markName(point))}</li>)}
              {coverage.underseenFixtures.map(({ fixture, missingSights }) => (
                <li key={fixture}>{t.incompleteHead.replace("{name}", () => headName(fixture)).replace("{count}", String(missingSights))}</li>
              ))}
            </ul>
          )}
          {coverage.unseenPairs.length > 0 && (coverage.missingSights > 0 || coverage.underseen.length > 0 || !coverage.connected) && (
            <details>
              <summary>{t.availablePairs}</summary>
              <ul className="hint">{coverage.unseenPairs.map(({ point, fixture }) => <li key={`${point}:${fixture}`}>{markName(point)} · {headName(fixture)}</li>)}</ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}

function Result({ preview, fixtures, zones, origin, headName, markName, showName, applied, quick, busy, error, onError, onApply, onKeepPlan, onRetake, onUndo }: {
  preview: Preview;
  fixtures: PlanFixture[];
  zones: PlanZone[];
  origin: Point3;
  headName: (id: string) => string;
  markName: (id: string) => string;
  showName: (id: string) => string;
  applied: boolean;
  quick: boolean;
  busy: boolean;
  error: string;
  onError: (message: string) => void;
  onApply: (rescalePlan: boolean) => Promise<boolean>;
  onKeepPlan: () => void;
  onRetake: (point: string, fixture: string) => void;
  onUndo: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const [reviewResize, setReviewResize] = useState(false);
  const { resize } = preview;
  const metric = preview.units === "metres";
  const base = metric ? origin : zero;
  const amount = (value: number) => format(value, texts.decimalMark);
  const coordinate = (position: Point3) => [position.x - base.x, position.z - base.z, position.y - base.y].map(amount).join(" / ");
  const unit = metric ? "m" : t.relativeUnit;
  const placed = metric ? fixtures.flatMap((fixture) => {
    const { position } = fixture;
    if (!position || fixture.absent) return [];
    const reconstructed = preview.fixtures.some((head) => head.id === fixture.id);
    if (!quick && !resize) return [fixture];
    const point = { x: position.x, y: position.y, z: position.z };
    return [{ ...fixture, hideName: reconstructed, position: resize && resize.fixtures.includes(fixture.id) ? scalePlanPoint(point, resize) : point }];
  }) : [];
  const reshaped = metric ? zones.map((zone) => resize?.zones.includes(zone.id) ? scalePlanZone(zone, resize) : zone) : [];
  const comparison = resize ? zones.filter((zone) => resize.zones.includes(zone.id)) : [];
  const ghosts: PlanGhost[] = preview.fixtures.map((head) => ({
    id: `fixture:${head.id}`, name: headName(head.id), description: t.previewHead.replace("{name}", () => headName(head.id)),
    position: head.position, yaw: head.yaw, uncertainty: quick ? head.uncertainty : undefined,
  }));
  for (const point of preview.points) {
    ghosts.push({ id: `point:${point.id}`, name: markName(point.id), description: t.previewMark.replace("{name}", () => markName(point.id)), position: point.position });
  }
  const margin = (value: number) => `± ${amount(value)} ${unit}`;
  return (
    <div className="survey-result">
      <h4>{t.preview}</h4>
      <p className={metric ? "hint" : "warn"}>{metric ? t.metric : t.relative}</p>
      {quick && <p className="hint">{t.quickResultHelp}</p>}
      {resize && !applied && (
        <div className="survey-resize-banner">
          <h4>{t.resizeTitle}</h4>
          <p>{t.resizeReason}</p>
          <ResizeMeasurements resize={resize} />
          {resize.blocked.length > 0 && <ul className="warn">{resize.blocked.map((message) => <li key={message}>{message}</li>)}</ul>}
        </div>
      )}
      <figure className="survey-plan">
        <figcaption className="hint">
          {texts.viewTop} · {texts.audience} ↓
          {resize && <span className="survey-resize-legend">{t.resizeLegend}</span>}
        </figcaption>
        <StagePlan fixtures={placed} zones={reshaped} comparisonZones={comparison} onError={onError} compact shownColors={{}}
          ghosts={ghosts} beamsShown={false} height={350} />
      </figure>
      <div className="survey-table-wrap">
        <table className="survey-table" role="table">
          <thead><tr><th scope="col">{texts.heads}</th><th scope="col">X / Y / Z ({unit})</th><th scope="col">{t.yaw}</th><th scope="col">{t.tilt}</th>{quick ? <>
            <th scope="col">{t.quickHorizontal}</th><th scope="col">{t.quickVertical}</th>
          </> : <th scope="col">{t.uncertainty} ({unit})</th>}
           <th scope="col">{t.rms}</th></tr></thead>
          <tbody>
            {preview.fixtures.map((head) => (
              <tr key={head.id}>
                <th scope="row">{headName(head.id)}</th>
                <td className="survey-position"><span aria-hidden="true">X / Y / Z ({unit})</span>{coordinate(head.position)}</td>
                <td><span aria-hidden="true">{t.yaw}</span>{amount(head.yaw)}°</td>
                <td><span aria-hidden="true">{t.tilt}</span>{amount(head.tiltOffset)}°</td>
                {quick ? <>
                  <td className="survey-band"><span aria-hidden="true">{t.quickHorizontal}</span>{margin(head.uncertainty.xy)}</td>
                  <td className="survey-band"><span aria-hidden="true">{t.quickVertical}</span>{margin(head.uncertainty.z)}</td>
                </> : <td><span aria-hidden="true">{t.uncertainty} ({unit})</span>{amount(head.positionSigma)}</td>}
                <td className={head.errorDeg > 3 ? "warn" : undefined}><span aria-hidden="true">{t.rms}</span>{amount(head.errorDeg)}°</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {preview.checkInversions.length > 0 && <p className="warn">{t.checks}{texts.colon} {preview.checkInversions.map(headName).join(", ")}</p>}
      {preview.frozen.length > 0 && <p className="warn">{t.frozen}{texts.colon} {preview.frozen.map(headName).join(", ")}</p>}
      {preview.sharedWith.length > 0 && <p className="warn">{t.shared.replace("{shows}", () => preview.sharedWith.map(showName).join(", "))}</p>}
      {metric && (
        <div className="row actions">
          {applied ? <>
            <span role="status">{t.applied}</span>
            <button className="ghost" type="button" onClick={onUndo} disabled={busy}>{t.undoApply}</button>
          </> : <>
            {resize ? <>
              <button className="primary" type="button" onClick={() => setReviewResize(true)}
                disabled={busy || !preview.applicable || resize.blocked.length > 0}>{t.resizeReview}</button>
              <button type="button" className="ghost" disabled={busy} onClick={onKeepPlan}>{t.resizeKeep}</button>
            </> : <button className="primary" type="button" onClick={() => void onApply(false)} disabled={busy || !preview.applicable}>{t.patchApply}</button>}
            {!preview.applicable && <span className="hint">{t.unavailable}</span>}
          </>}
        </div>
      )}
      {resize && reviewResize && !applied && (
        <ResizeReview resize={resize} headName={headName} zoneName={(id) => zones.find((zone) => zone.id === id)?.name ?? id}
          sharedWith={preview.sharedWith.map(showName)} busy={busy} error={error} onClose={() => setReviewResize(false)}
          onConfirm={() => void onApply(true).then((done) => { if (done) setReviewResize(false); })} />
      )}
      <details className="survey-errors">
        <summary>{t.errors}</summary>
        <ul>
          {preview.sights.slice().sort((a, b) => b.errorDeg - a.errorDeg).map((sight) => (
            <li key={`${sight.point}:${sight.fixture}`}>
              <span className={sight.errorDeg > 3 ? "warn" : undefined}>{markName(sight.point)} · {headName(sight.fixture)} · {amount(sight.errorDeg)}°</span>
              <button type="button" className="ghost" onClick={() => onRetake(sight.point, sight.fixture)} disabled={busy}>{t.retake}</button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

export function SharedSights({ fixtures, zones, showName, onApplied }: {
  fixtures: PlanFixture[];
  zones: PlanZone[];
  showName: (id: string) => string;
  onApplied: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const [report, setReport] = useState<SurveyReport>();
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const readSequence = useRef(0);
  const mounted = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<Editor & { revision: string; sessionId: string }>();
  const [selection, setSelection] = useState({ point: "", head: "" });
  const [padPending, setPadPending] = useState(false);
  const [override, setOverride] = useState<{ session: string; draft: ReturnType<typeof scaleDraft> }>();
  const [result, setResult] = useState<ViewResult>();
  const [undo, setUndo] = useState<{ id: string; preview: string }>();
  const newMark = useRef<HTMLButtonElement>(null);
  const focusNewMark = useRef(false);
  const headSelect = useRef<HTMLSelectElement>(null);
  const solveHeading = useRef<HTMLHeadingElement>(null);

  const read = useCallback(() => {
    const sequence = ++readSequence.current;
    void cmd<SurveyReport>("calibration.shared.get").then(
      (data) => { if (mounted.current && sequence === readSequence.current) setReport(data); },
      (cause: Error) => { if (mounted.current && sequence === readSequence.current && !working.current) setError(cause.message); },
    );
  }, []);
  useEffect(() => {
    mounted.current = true;
    read();
    return () => { mounted.current = false; };
  }, [read]);
  useDomainEvents(["calibration", "definitions", "patch", "zones", "show"], read);

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    if (working.current) return false;
    working.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      return true;
    } catch (cause) {
      setError((cause as Error).message);
      return false;
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const setCurrent = (data: SurveyReport) => {
    readSequence.current++;
    setReport(data);
    setResult(undefined);
  };
  const mutate = <Reply extends SurveyReport = SurveyReport>(name: Mutation, args: unknown, after?: (reply: Reply) => void) =>
    run(async () => {
      const reply = await cmd<Reply>(`calibration.shared.${name}`, args);
      setCurrent(reply);
      after?.(reply);
    });
  const reload = () => {
    setError("");
    setResult(undefined);
    read();
  };
  const revert = () => void run(async () => {
    if (!undo) return;
    const { sharedWith } = await cmd<SurveyReport>("calibration.shared.get");
    if (sharedWith.length) {
      const shows = await cmd<Named[]>("show.list").catch(() => []);
      const names = sharedWith.map((id) => shows.find((show) => show.id === id)?.name ?? showName(id));
      if (!(await askConfirm(texts, t.shared.replace("{shows}", () => names.join(", ")) + "\n" + t.sharedUndo))) return;
    }
    await cmd("show.revert", { id: undo.id, shared: sharedWith.length > 0 });
    setUndo(undefined);
    setResult(undefined);
    setNotice(t.reverted);
    onApplied();
  });
  const undoAction = undo && (
    <div className="row actions"><span role="status">{t.applied}</span>
      <button type="button" className="ghost" disabled={busy} onClick={revert}>{t.undoApply}</button>
    </div>
  );
  const candidates = fixtures.filter((head) => report?.eligibleFixtures.includes(head.id));
  const session = report?.session;
  useEffect(() => {
    if (busy || !session || !focusNewMark.current || !newMark.current || newMark.current.disabled) return;
    focusNewMark.current = false;
    newMark.current.focus();
  }, [busy, session]);
  const headName = (id: string) => fixtures.find((fixture) => fixture.id === id)?.name ?? id;
  if (!session) {
    return (
      <div className="survey">
        {error && <p role="alert" className="error">{error}</p>}
        {error && report && <button type="button" className="ghost" onClick={reload}>{t.refresh}</button>}
        {notice && <p role="status">{notice}</p>}
        {undoAction}
        {report ? (
          <Setup heads={candidates} zones={zones} busy={busy} onError={setError} onStart={(args, placements) => void run(async () => {
            const shared = placements.length > 0 && report.sharedWith.length > 0;
            if (shared && !(await askConfirm(texts, t.shared.replace("{shows}", () => report.sharedWith.map(showName).join(", "))))) return;
            const started = await cmd<SurveyReport>("calibration.shared.start", { ...args, revision: null, draftPlacements: placements, shared });
            focusNewMark.current = true;
            setCurrent(started);
            if (placements.length) onApplied();
          })} />
        ) : (
          <div className="row">
            {!error && <p role="status" className="hint">{t.loading}</p>}
            <button type="button" className="ghost" onClick={reload}>{t.refresh}</button>
          </div>
        )}
      </div>
    );
  }

  const { revision } = session;
  const quick = session.priorSigma !== undefined;
  const members: Fixture[] = session.fixtures.map((id) => candidates.find((fixture) => fixture.id === id) ?? { id, name: headName(id) });
  const point = session.points.find((mark) => mark.id === selection.point) ?? session.points[0];
  const member = members.find((head) => head.id === selection.head) ?? members.find((head) => head.id === session.reference);
  const activeHead = member && candidates.some((head) => head.id === member.id) ? member : undefined;
  const markName = (id: string) => session.points.find((mark) => mark.id === id)?.label ?? id;
  const marks: Named[] = session.points.map((mark) => ({ id: mark.id, name: mark.label }));
  const scaleZones = quick || session.scale?.kind === "stageWidth" ? zones : undefined;
  const draft = override?.session === session.id ? override.draft : scaleDraft(session.scale, scaleZones);
  const scale = scaleOf(draft, members, marks, scaleZones);
  const resultNow = result?.revision === revision ? result : undefined;
  const currentPreview = resultNow?.reply.ok ? resultNow.reply : undefined;
  const failure = resultNow?.reply.ok === false ? resultNow.reply : undefined;
  const sightCount = session.points.reduce((total, mark) => total + mark.sights.length, 0);
  const coverage = failure?.coverage ?? report.coverage;
  const actionDisabled = busy || padPending;
  const edit = (next: Editor) => { setError(""); setEditor({ ...next, revision, sessionId: session.id }); };
  const editorNow = editor?.sessionId === session.id ? editor : undefined;
  const close = () => { setEditor(undefined); setError(""); };
  const pair = point && activeHead ? { point: point.id, fixture: activeHead.id, revision } : undefined;
  const customOrigin = Object.values(session.origin).some((value) => value !== 0);
  const origin = { x: session.origin.x, y: session.origin.z, z: session.origin.y };
  const calculate = (chosenScale: SurveyScale | null) => void run(async () => {
    setResult(undefined);
    const reply = await cmd<SolveReply>("calibration.shared.solve", { revision, scale: chosenScale });
    setResult({ revision, reply, scale: chosenScale, fixtures, zones });
    window.requestAnimationFrame(() => solveHeading.current?.focus());
  });
  const apply = (preview: Preview, rescalePlan: boolean) => run(async () => {
    if (!resultNow || !preview.applicable || preview.units !== "metres") return;
    const shared = preview.sharedWith.length > 0;
    if (shared && !rescalePlan && !(await askConfirm(texts, t.shared.replace("{shows}", () => preview.sharedWith.map(showName).join(", ")) + "\n" + t.sharedConfirm))) return;
    const reply = await cmd<SolveReply>("calibration.shared.solve", { revision, scale: resultNow.scale, apply: true, preview: preview.preview, shared, ...(rescalePlan ? { rescalePlan } : {}) });
    if (reply.ok && reply.proposal) {
      setUndo({ id: reply.proposal, preview: preview.preview });
      if (rescalePlan) read();
      onApplied();
    } else {
      setResult({ ...resultNow, reply });
    }
  });
  const retake = (mark: string, fixture: string) => {
    setSelection({ point: mark, head: fixture });
    headSelect.current?.scrollIntoView({ block: "center" });
    headSelect.current?.focus({ preventScroll: true });
  };
  const placementFixture = editorNow?.kind === "placement" ? members.find((head) => head.id === editorNow.id) : undefined;

  return (
    <div className="survey" aria-busy={busy}>
      {quick && <h3>{t.quickMode}</h3>}
      <div className="row survey-session">
        <span className="hint">{t.reference}{texts.colon} {headName(session.reference)}</span>
        <span className="hint">{t.origin}{texts.colon} {customOrigin ? `${origin.x} / ${origin.y} / ${origin.z} m` : t.defaultOrigin}</span>
        <button type="button" className="ghost" disabled={actionDisabled} onClick={reload}>{t.refresh}</button>
        <button type="button" className="ghost" disabled={actionDisabled} onClick={() => {
          void askConfirm(texts, t.clearConfirm, { danger: true, yes: t.clear }).then((yes) => yes && mutate("clear", { revision }));
        }}>{t.clear}</button>
      </div>
      {report.problem && <p className="error" role="alert">{report.problem}</p>}
      {error && !editorNow && <p className="error survey-feedback" role="alert">{error}</p>}
      {notice && <p role="status" className="survey-feedback">{notice}</p>}
      {undo?.preview !== currentPreview?.preview && undoAction}
      <section className="survey-section" aria-labelledby="survey-capture">
        <h3 id="survey-capture">{t.capture}</h3>
        {quick && <p className="hint">{t.quickCaptureHelp}</p>}
        <Coverage coverage={coverage} sights={sightCount} headName={headName} markName={markName} />
        <div className="survey-fields">
          {point && (
            <label className="field">
              <span>{t.marks}</span>
              <select value={point.id} disabled={actionDisabled} onChange={(e) => setSelection({ ...selection, point: e.target.value })}>
                {session.points.map((mark) => <option key={mark.id} value={mark.id}>{mark.label} · {t.pointCount(mark.sights.length, members.length)}</option>)}
              </select>
            </label>
          )}
          <div className="row actions">
            <button ref={newMark} className={point ? undefined : "primary"} type="button" disabled={actionDisabled || session.points.length >= 12} onClick={() => edit({ kind: "mark" })}>{t.newMark}</button>
            {point && <>
              <button type="button" className="ghost" disabled={actionDisabled} onClick={() => edit({ kind: "mark", id: point.id })}>{t.editMark}</button>
              <button type="button" className="ghost" disabled={actionDisabled} onClick={() => {
                void askConfirm(texts, t.forgetConfirm.replace("{name}", () => point.label), { danger: true, yes: t.forgetMark }).then((yes) => yes && mutate("forget", { revision, point: point.id }));
              }}>{t.forgetMark}</button>
            </>}
          </div>
        </div>
        {point ? (
          <>
            <label className="field survey-choice">
              <span>{t.chooseHead}</span>
              <select ref={headSelect} value={member?.id ?? ""} disabled={actionDisabled} onChange={(e) => setSelection({ ...selection, head: e.target.value })}>
                {members.map((head) => <option key={head.id} value={head.id}>{head.name} · {point.sights.some((sight) => sight.fixture === head.id) ? t.recorded : t.missing}</option>)}
              </select>
            </label>
            {activeHead && pair && (
              <SightingPad key={`${session.id}:${point.id}:${activeHead.id}`} mark={point} head={activeHead} busy={busy}
                onPending={setPadPending} onError={setError}
                onSight={() => void mutate<SightingReply>("sight", pair, (reply) => { if (reply.note) setNotice(reply.note); })}
                onUnsight={() => void mutate("unsight", pair)}
                onAim={() => run(async () => {
                  const reply = await cmd<AimReply>("calibration.shared.aim", pair);
                  const aim = reply.results.find((item) => item.fixture === pair.fixture);
                  if (aim?.error) throw new Error(aim.error);
                  setNotice(aim?.missBy === undefined ? t.aimed : `${t.aimed} · ${estimatedMiss(texts, aim.missBy)}`);
                })}
              />
            )}
          </>
        ) : <p className="hint">{t.selectMark}</p>}
      </section>
      <details className="survey-section survey-placements">
        <summary>{t.placements}</summary>
        <p className="hint">{t.placementsHelp}</p>
        <ul>
          {members.map((head) => {
            const placement = session.placements.find((item) => item.fixture === head.id);
            const anchor = placement?.anchor;
            const anchorName = anchor?.kind === "point" ? markName(anchor.id) : anchor ? headName(anchor.id) : undefined;
            const measure = placement && ("offset" in placement ? [placement.offset.x, placement.offset.y, placement.offset.z].map((value) => format(value, texts.decimalMark)).join(" / ") : format(placement.metres, texts.decimalMark));
            return (
              <li key={head.id}>
                <span>{head.name}{anchorName && ` · ${anchorName} · ${measure} m`}</span>
                <button type="button" className="ghost" disabled={actionDisabled} onClick={() => edit({ kind: "placement", id: head.id })}>
                  {placement ? t.editPlacement : t.addPlacement}
                </button>
              </li>
            );
          })}
        </ul>
      </details>
      <section className="survey-section" aria-labelledby="survey-calculate">
        <h3 ref={solveHeading} id="survey-calculate" tabIndex={-1}>{t.calculate}</h3>
        <fieldset disabled={actionDisabled} className="survey-edit">
          {quick && <p className="hint">{t.quickScaleHelp}</p>}
          <ScaleFields draft={draft} fixtures={members} points={marks} zones={scaleZones} onChange={(next) => {
            setOverride({ session: session.id, draft: next });
            setResult(undefined);
          }} />
          <div className="row actions">
            <button className="primary" type="button" disabled={!sightCount || scale === undefined || Boolean(report.problem)} onClick={() => {
              if (scale === undefined) return;
              calculate(scale);
            }}>{busy ? t.pending : t.calculate}</button>
          </div>
        </fieldset>
        {failure && <Failure failure={failure} headName={headName} markName={markName} busy={actionDisabled} onRetake={retake} />}
        {failure?.checkInversions?.length ? <p className="warn">{t.checks} · {failure.checkInversions.map(headName).join(", ")}</p> : null}
        {currentPreview && resultNow && (
          <Result key={currentPreview.preview} preview={currentPreview} fixtures={resultNow.fixtures} zones={resultNow.zones} origin={session.origin}
            headName={headName} markName={markName} showName={showName} applied={undo?.preview === currentPreview.preview}
            quick={quick} busy={actionDisabled} error={error} onError={setError} onApply={(rescale) => apply(currentPreview, rescale)}
            onKeepPlan={() => {
              const previous = resultNow.scale;
              if (previous?.kind !== "stageWidth") return;
              const drawnScale: SurveyScale = { kind: "stageWidth", zone: previous.zone };
              setOverride({ session: session.id, draft: scaleDraft(drawnScale, scaleZones) });
              calculate(drawnScale);
            }}
            onRetake={retake} onUndo={revert} />
        )}
      </section>
      {editorNow?.kind === "mark" && (
        <MarkEditor key={editorNow.id ?? "new"} mark={session.points.find((mark) => mark.id === editorNow.id)}
          suggestedName={`P${session.points.length + 1}`} customOrigin={customOrigin} zones={zones} quick={quick} busy={busy} error={error} onClose={close}
          onSave={(data) => void mutate<MarkReply>("point", { ...data, id: editorNow.id, revision: editorNow.revision }, (reply) => {
            setSelection((previous) => ({ ...previous, point: reply.point }));
            close();
          })} />
      )}
      {placementFixture && editorNow && (
        <PlacementEditor key={placementFixture.id} fixture={placementFixture} fixtures={members} points={session.points}
          placement={session.placements.find((item) => item.fixture === placementFixture.id)}
          busy={busy} error={error} onClose={close}
          onSave={(data) => void mutate("place", { ...data, revision: editorNow.revision }, close)} />
      )}
    </div>
  );
}
