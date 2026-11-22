import { useId, useRef, type PointerEvent, type ReactElement } from "react";
import type { Position } from "../hooks/useMotionHeads";
import { useT } from "../i18n-context";
import { padCoordinate, padPoint } from "../xy-pad-input";

/** The look editor's pad only changes the draft. It does not take live manual control. */
export function PathAxesPad({ label, point, onChange }: { label: string; point: Position; onChange: (point: Position) => void }): ReactElement {
  const t = useT();
  const hint = useId();
  const drag = useRef<{ pointer: number; rect: DOMRect } | null>(null);
  const update = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointer !== event.pointerId) return;
    const [rawPan, rawTilt] = padPoint(drag.current.rect, event.clientX, event.clientY);
    onChange({ pan: padCoordinate(rawPan), tilt: padCoordinate(rawTilt) });
  };
  const clear = (): void => { drag.current = null; };
  const pan = Math.round(point.pan * 1000) / 10;
  const tilt = Math.round(point.tilt * 1000) / 10;

  return (
    <div className="xy path-axes-pad">
      <div
        className="pad"
        tabIndex={0}
        role="slider"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pan}
        aria-valuetext={`Pan ${pan} %, Tilt ${tilt} %`}
        aria-describedby={hint}
        onPointerDown={(event) => {
          if (drag.current || event.button !== 0) return;
          event.preventDefault();
          const pad = event.currentTarget;
          pad.focus({ preventScroll: true });
          pad.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, rect: pad.getBoundingClientRect() };
          update(event);
        }}
        onPointerMove={update}
        onPointerUp={(event) => {
          if (drag.current?.pointer === event.pointerId) update(event);
        }}
        onLostPointerCapture={clear}
        onKeyDown={(event) => {
          const key = event.key;
          if (!["Home", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(key)) return;
          event.preventDefault();
          event.stopPropagation();
          const step = event.shiftKey ? 0.1 : 0.01;
          if (key === "Home") {
            onChange({ pan: 0.5, tilt: 0.5 });
          } else if (key === "ArrowLeft" || key === "ArrowRight") {
            onChange({ ...point, pan: padCoordinate(point.pan + (key === "ArrowLeft" ? -step : step)) });
          } else {
            onChange({ ...point, tilt: padCoordinate(point.tilt + (key === "ArrowDown" ? -step : step)) });
          }
        }}
      >
        <span className="cross" aria-hidden="true" />
        <span className="dot" aria-hidden="true" style={{ left: `${point.pan * 100}%`, top: `${(1 - point.tilt) * 100}%` }} />
      </div>
      <small aria-hidden="true">Pan {pan.toLocaleString(t.decimalMark === "," ? "fr" : "en")} % · Tilt {tilt.toLocaleString(t.decimalMark === "," ? "fr" : "en")} %</small>
      <small className="sr-only" id={hint}>{t.padKeysHelp}</small>
    </div>
  );
}
