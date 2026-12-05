import { useId, useMemo, useState, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { useLookFrames, type VisualizerMode } from "../hooks/useLookFrames";
import { fixtureState, frameColors, frameStrobe } from "../visualizer";
import { LiveStage } from "./StagePlan";
import { SegmentedRadio } from "./SegmentedRadio";
import type { CanvasRender } from "../canvas-blocks";

const degrees = (v: number, mark: string) => `${v.toFixed(1).replace(".", mark)}°`;

/**
 * « Visualiser » in the look editor (docs/specs/ui-dashboards.md): the draft played on the stage plan as the show would
 * play it — colours and dimmer, the moving heads' pan and tilt and their beams (top, front, 3D), the gobos — from
 * frames the server computes with the show's own code (`look.frames`), never sent to the fixtures. « Seul » (the
 * default): the look alone and at full; « Avec ce qui joue »: over what plays now, as if launched now. Play / pause,
 * back to the start, the colour step played, and each fixture's pan, tilt and level under the plan.
 */
export function LookVisualizer({ draft, steps, fixtures, render, heads, onError }: {
  /** The draft, or null while the server cannot play it (a path without a usable stop). */
  draft: unknown;
  /** The look's colour steps: « pas n / total ». */
  steps: number;
  fixtures: { id: string; name: string }[];
  /** The canvas's render and the moving heads the look places (look.preview): the fixtures listed under the plan. */
  render: readonly CanvasRender[];
  heads?: readonly string[];
  onError: (message: string) => void;
}): ReactElement {
  const t = useT();
  const v = t.visualizer;
  const [mode, setMode] = useState<VisualizerMode>("alone");
  const modeLabel = useId();
  const { frame, playing, loading, error, warnings, frozen, tooFast, toggle, restart } = useLookFrames(draft, mode);
  const colors = useMemo(() => frameColors(frame), [frame]);
  const strobe = useMemo(() => frameStrobe(frame), [frame]);
  const listed = useMemo(() => new Set([...render.flatMap((r) => r.targets.map((x) => x.fixture)), ...(heads ?? [])]), [render, heads]);
  const rows = fixtures.filter((f) => listed.has(f.id) && frame?.fixtures[f.id]);
  return (
    <div className="look-visualizer" data-testid="look-visualizer" data-mode={mode} aria-busy={loading}>
      <div className="row visu-controls">
        <span id={modeLabel} className="visu-mode-label">{v.mode}</span>
        <SegmentedRadio
          labelledBy={modeLabel}
          className="visu-mode"
          buttonClassName="ghost"
          options={[
            { value: "alone" as const, label: v.alone, title: v.aloneHelp, testId: "visu-mode-alone" },
            { value: "live" as const, label: v.live, title: v.liveHelp, testId: "visu-mode-live" },
          ]}
          value={mode}
          onChange={setMode}
        />
      </div>
      <div className="row visu-controls">
        {/* one label, its state in aria-pressed: the icon alone says play or pause */}
        <button type="button" className="visu-play" aria-pressed={playing} disabled={frozen || draft === null} onClick={toggle} data-testid="visu-play">
          <span aria-hidden="true">{playing ? "⏸" : "▶"}</span> {v.play}
        </button>
        <button type="button" className="visu-restart" disabled={draft === null} onClick={restart} data-testid="visu-restart">
          <span aria-hidden="true">⏮</span> {v.restart}
        </button>
        <span className="visu-clock" data-testid="visu-clock">
          {(frame?.t ?? 0).toFixed(1).replace(".", t.decimalMark)} s
          {frame?.step !== undefined && steps > 1 && <> · {v.step.replace("{n}", String(frame.step + 1)).replace("{total}", String(steps))}</>}
        </span>
        {loading && <small className="hint">{v.loading}</small>}
      </div>
      <p className="hint">{mode === "live" ? v.noteLive : v.note}</p>
      {draft === null && <p className="hint" role="status" data-testid="visu-nothing">{v.nothing}</p>}
      {frozen && <p className="peek-frozen" role="status">{t.previewFrozen}</p>}
      {tooFast && <p className="hint" role="status" data-testid="visu-too-fast">{v.tooFast}</p>}
      {error && <p className="error" role="status" data-testid="visu-error">{error}</p>}
      {warnings.length > 0 && (
        <ul className="visu-warnings" role="status" data-testid="visu-warnings">
          {warnings.map((w) => <li key={w}><span aria-hidden="true">⚠ </span>{w}</li>)}
        </ul>
      )}
      <LiveStage onError={onError} shownColors={colors} shownBeams={frame?.beams ?? {}} shownStrobe={strobe} views />
      {rows.length > 0 && (
        <ul className="visu-readout" aria-label={v.readout}>
          {rows.map((f) => {
            const x = frame!.fixtures[f.id]!;
            const state = fixtureState(x);
            return (
              <li key={f.id} data-testid="visu-head" data-fixture={f.id} data-pan={x.pan} data-tilt={x.tilt} data-level={x.level} data-state={state}>
                <span className="visu-swatch" aria-hidden="true" style={{ background: state === "lit" ? x.colors[Math.floor(x.colors.length / 2)] : undefined }} />
                <span className="visu-name">{f.name}</span>
                {x.panDeg !== undefined && <span>{v.pan} {degrees(x.panDeg, t.decimalMark)}</span>}
                {x.tiltDeg !== undefined && <span>{v.tilt} {degrees(x.tiltDeg, t.decimalMark)}</span>}
                {x.level !== undefined && state !== "untouched" && <span>{v.level} {Math.round(x.level * 100)} %</span>}
                {state !== "lit" && <span className="visu-state">{state === "untouched" ? v.untouched : v.dark}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
