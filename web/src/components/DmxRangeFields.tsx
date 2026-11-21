import { useId, type ReactElement } from "react";
import { useT } from "../i18n-context";

function parseDmxByte(value: string): number | undefined {
  const byte = Number(value);
  if (!value.trim() || !Number.isInteger(byte) || byte < 0 || byte > 255) return undefined;
  return byte;
}

export function parseDmxRange(min: string, max: string): { min: number; max: number } | undefined {
  const low = parseDmxByte(min);
  const high = parseDmxByte(max);
  return low === undefined || high === undefined || low > high ? undefined : { min: low, max: high };
}

export function DmxRangeFields({ min, max, onChange }: {
  min: string;
  max: string;
  onChange: (update: { min: string } | { max: string }) => void;
}): ReactElement {
  const t = useT().dmxDependencies;
  const errorId = useId();
  const invalidMin = min !== "" && parseDmxByte(min) === undefined;
  const invalidMax = max !== "" && parseDmxByte(max) === undefined;
  const invalidOrder = !invalidMin && !invalidMax && min !== "" && max !== "" && Number(min) > Number(max);
  const error = invalidMin || invalidMax ? t.invalidByte : invalidOrder ? t.invalidRange : "";
  return (
    <>
      <div className="dmx-correction-range">
        <label className="field">
          <span>{t.min}</span>
          <input type="number" min={0} max={255} step={1} required value={min}
            aria-describedby={invalidOrder || invalidMin ? errorId : undefined} aria-invalid={invalidOrder || invalidMin || undefined}
            onChange={event => onChange({ min: event.target.value })} />
        </label>
        <label className="field">
          <span>{t.max}</span>
          <input type="number" min={0} max={255} step={1} required value={max}
            aria-describedby={invalidOrder || invalidMax ? errorId : undefined} aria-invalid={invalidOrder || invalidMax || undefined}
            onChange={event => onChange({ max: event.target.value })} />
        </label>
      </div>
      {error && <small id={errorId} className="error">{error}</small>}
    </>
  );
}
