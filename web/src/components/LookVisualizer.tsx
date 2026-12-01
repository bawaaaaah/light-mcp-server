import { useMemo, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { useLookFrames } from "../hooks/useLookFrames";
import { fixtureState, frameColors, frameStrobe } from "../visualizer";
import { LiveStage } from "./StagePlan";
import type { CanvasRender } from "../canvas-blocks";

const degrees = (v: number, mark: string) => `${v.toFixed(1).replace(".", mark)}°`;

/**
 * « Visualiser » in the look editor (docs/specs/ui-dashboards.md): the draft played on the stage plan as the show would
 * play it alone — colours and dimmer, the moving heads' pan and tilt and their beams (top, front, 3D), the gobos —
 * from frames the server computes with the show's own code (`look.frames`), never sent to the fixtures. Play / pause,
 * back to the start, the colour step played, and each fixture's pan, tilt and level under the plan.
 */
export function LookVisualizer({ draft, frozen, steps, fixtures, render, heads, onError }: {
  draft: unknown;
  frozen: boolean;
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
  const { frame, playing, loading, error, toggle, restart } = useLookFrames(draft, frozen);
  const colors = useMemo(() => frameColors(frame), [frame]);
  const strobe = useMemo(() => frameStrobe(frame), [frame]);
  const listed = useMemo(() => new Set([...render.flatMap((r) => r.targets.map((x) => x.fixture)), ...(heads ?? [])]), [render, heads]);
  const rows = fixtures.filter((f) => listed.has(f.id) && frame?.fixtures[f.id]);
  return (
    <div className="look-visualizer" data-testid="look-visualizer" aria-busy={loading}>
      <div className="row visu-controls">
        <button type="button" className="visu-play" aria-pressed={playing} disabled={frozen} onClick={toggle} data-testid="visu-play">
          <span aria-hidden="true">{playing ? "⏸" : "▶"}</span> {playing ? v.pause : v.play}
        </button>
        <button type="button" className="visu-restart" onClick={restart} data-testid="visu-restart">
          <span aria-hidden="true">⏮</span> {v.restart}
        </button>
        <span className="visu-clock" data-testid="visu-clock">
          {(frame?.t ?? 0).toFixed(1).replace(".", t.decimalMark)} s
          {frame?.step !== undefined && steps > 1 && <> · {v.step.replace("{n}", String(frame.step + 1)).replace("{total}", String(steps))}</>}
        </span>
        {loading && <small className="hint">{v.loading}</small>}
      </div>
      <p className="hint">{v.note}</p>
      {error && <p className="error" role="status" data-testid="visu-error">{error}</p>}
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
