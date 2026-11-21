import type { ReactElement } from "react";
import { EYE_PRIOR } from "../../../src/plugins/light/venue/placement-uncertainty";
import { mountHeight } from "../../../src/plugins/light/venue/arrange";
import { useT } from "../i18n-context";
import { parseNumber } from "../manualCalibration";
import { StagePlan, type PlanFixture, type PlanZone } from "./StagePlan";
import { CoordinatesFields, coordinatesDraft, parseCoordinates, type CoordinatesDraft } from "./SharedSightsFields";

type Margin = Record<keyof typeof EYE_PRIOR, number>;
export type PriorSigma = Record<string, Margin>;
export type EyePlacement = { id: string; mount?: string | null; position: NonNullable<PlanFixture["position"]> };
export type EyeDraft = { mount?: string; coordinates: CoordinatesDraft; margins: Record<keyof Margin, string> };
export type EyeDrafts = Record<string, EyeDraft>;
const mountOptions = ["floor", "stand", "hung", "truss", "wall", "pillar", "ceiling"] as const;
const marginAxes = ["xy", "z", "yaw"] as const;

export function eyeDraft(head: PlanFixture): EyeDraft {
  const p = head.position;
  return {
    mount: head.mount,
    coordinates: p ? coordinatesDraft({ x: p.x, y: p.z, z: p.y }) : { x: "", y: String(mountHeight(head.mount)), z: "" },
    margins: { xy: String(EYE_PRIOR.xy), z: String(EYE_PRIOR.z), yaw: String(EYE_PRIOR.yaw) },
  };
}

function eyePosition(draft: EyeDraft): PlanFixture["position"] {
  const p = parseCoordinates(draft.coordinates);
  return p ? { x: p.x, y: p.z, z: p.y } : undefined;
}

export function eyeSetup(heads: PlanFixture[], drafts: EyeDrafts): { priorSigma: PriorSigma; placements: EyePlacement[] } | undefined {
  const priorSigma: PriorSigma = {};
  const placements: EyePlacement[] = [];
  for (const head of heads) {
    const draft = drafts[head.id] ?? eyeDraft(head);
    const position = eyePosition(draft);
    const [xy, z, yaw] = marginAxes.map((axis) => parseNumber(draft.margins[axis]));
    if (!position || xy === undefined || z === undefined || yaw === undefined || xy <= 0 || z <= 0 || yaw <= 0 || yaw > 180) return undefined;
    priorSigma[head.id] = { xy, z, yaw };
    const previous = head.position;
    if (!previous || previous.x !== position.x || previous.y !== position.y || previous.z !== position.z || head.mount !== draft.mount) {
      placements.push({ id: head.id, ...(head.mount === draft.mount ? {} : { mount: draft.mount ?? null }), position: { ...position, uncertainty: { xy, z, angleDeg: yaw } } });
    }
  }
  return { placements, priorSigma };
}

export function QuickPlacement({ heads, zones, drafts, busy, onChange, onError }: {
  heads: PlanFixture[];
  zones: PlanZone[];
  drafts: EyeDrafts;
  busy: boolean;
  onChange: (changes: EyeDrafts) => void;
  onError: (message: string) => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const amount = (margin: string) => margin.replace(".", texts.decimalMark);
  const labels = { xy: t.quickXY, z: t.quickZ, yaw: t.quickYaw };
  const renderedHeads = heads.map((head) => {
    const draft = drafts[head.id] ?? eyeDraft(head);
    return { ...head, mount: draft.mount, position: eyePosition(draft) };
  });
  return (
    <section className="survey-quick-placement" aria-labelledby="survey-quick-place">
      <h4 id="survey-quick-place">{t.quickPlace}</h4>
      <p className="hint">{t.quickPlaceHelp}</p>
      <figure className="survey-plan">
        <figcaption className="hint">{texts.viewTop} · {texts.audience} ↓</figcaption>
        <StagePlan fixtures={renderedHeads} zones={zones} onError={onError} compact initialPlacing shownColors={{}} beamsShown={false} height={290}
          onMove={busy ? undefined : (moves) => onChange(Object.fromEntries(moves.map(({ fixture, position }) => {
            const draft = drafts[fixture.id] ?? eyeDraft(fixture);
            return [fixture.id, { ...draft, coordinates: coordinatesDraft({ x: position.x, y: parseNumber(draft.coordinates.y) ?? position.z, z: position.y }) }];
          })))} />
      </figure>
      <div className="survey-quick-settings">
        <p className="hint">{t.quickPlaceWarnings}</p>
        <div className="survey-head-settings">
          {heads.map((head) => {
            const draft = drafts[head.id] ?? eyeDraft(head);
            const placed = eyePosition(draft);
            const edit = (next: EyeDraft) => onChange({ [head.id]: next });
            const margin = `± ${amount(draft.margins.xy)} m / ${amount(draft.margins.z)} m / ${amount(draft.margins.yaw)}°`;
            return (
              <details key={head.id}>
                <summary>
                  <strong>{head.name}</strong>
                  <span className={placed ? "hint" : "warn"}>{placed ? margin : t.quickUnplaced}</span>
                </summary>
                <div className="survey-head-fields">
                  <label className="field">
                    <span>{t.quickMount}</span>
                    <select value={draft.mount ?? ""} onChange={(e) => {
                      const mount = mountOptions.find((candidate) => candidate === e.target.value);
                      const y = draft.coordinates.y === String(mountHeight(draft.mount)) ? String(mountHeight(mount)) : draft.coordinates.y;
                      edit({ ...draft, mount, coordinates: { ...draft.coordinates, y } });
                    }}>
                      <option value="">—</option>
                      {mountOptions.map((mount) => <option key={mount} value={mount}>{t.quickMounts[mount]}</option>)}
                    </select>
                  </label>
                  <CoordinatesFields draft={draft.coordinates} onChange={(coordinates) => edit({ ...draft, coordinates })} />
                  <fieldset className="survey-margin-fields">
                    <legend>{t.quickMargin}</legend>
                    <p className="hint">{t.quickMarginHelp}</p>
                    <div className="survey-coordinates">
                      {marginAxes.map((axis) => {
                        const value = parseNumber(draft.margins[axis]) ?? 0;
                        const invalid = value <= 0 || (axis === "yaw" && value > 180);
                        return (
                          <label key={axis} className="field">
                            <span>{labels[axis]}</span>
                            <input type="text" inputMode="decimal" autoComplete="off" value={draft.margins[axis]} aria-invalid={invalid || undefined}
                              onChange={(e) => edit({ ...draft, margins: { ...draft.margins, [axis]: e.target.value } })} />
                            {invalid && <small className="error">{axis === "yaw" ? t.quickYawRange : t.positiveNumber}</small>}
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                </div>
              </details>
            );
          })}
        </div>
      </div>
    </section>
  );
}
