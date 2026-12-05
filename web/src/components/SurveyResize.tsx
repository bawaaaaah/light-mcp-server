import type { ReactElement } from "react";
import { useT } from "../i18n-context";
import { metresText } from "../target-status";
import { Modal } from "./Modal";
import type { ResizePreview } from "../../../src/plugins/light/commands/survey-resize";

export type { ResizePreview } from "../../../src/plugins/light/commands/survey-resize";

export function ResizeMeasurements({ resize }: { resize: ResizePreview }): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const amount = (value: number) => metresText(value, texts.decimalMark);
  return (
    <dl className="survey-resize-metrics">
      <div><dt>{t.resizeBefore}</dt><dd>{amount(resize.drawnWidth)} m</dd></div>
      <div><dt>{t.resizeAfter}</dt><dd>{amount(resize.measuredWidth)} m</dd></div>
      <div><dt>{t.resizeFactor}</dt><dd>×{new Intl.NumberFormat(texts.decimalMark === "," ? "fr" : "en", { maximumFractionDigits: 4 }).format(resize.factor)}</dd></div>
    </dl>
  );
}

export function ResizeReview({ resize, zoneName, headName, sharedWith, busy, error, onConfirm, onClose }: {
  resize: ResizePreview;
  zoneName: (id: string) => string;
  headName: (id: string) => string;
  sharedWith: string[];
  busy: boolean;
  error: string;
  onConfirm: () => void;
  onClose: () => void;
}): ReactElement {
  const texts = useT();
  const t = texts.sharedSights;
  const groups = [
    { label: t.resizeZones, items: resize.zones.map(zoneName) },
    { label: t.resizeFixtures, items: resize.fixtures.map(headName) },
    { label: t.resizePositions, items: resize.positions },
    { label: t.resizeTargets, items: resize.targets },
    { label: t.resizeLooks, items: resize.looks },
    { label: t.resizeSnapshots, items: resize.snapshots },
  ].filter(({ items }) => items.length);
  return (
    <Modal label={t.resizeTitle} className="survey-modal narrow" onClose={() => { if (!busy) onClose(); }}>
      <h2>{t.resizeTitle}</h2>
      <ResizeMeasurements resize={resize} />
      <p>{t.resizeScope}</p>
      <dl className="survey-resize-scope">
        {groups.map(({ label, items }) => (
          <div key={label}>
            <dt>{label} ({items.length})</dt>
            <dd>{items.join(", ")}</dd>
          </div>
        ))}
      </dl>
      {sharedWith.length > 0 && <p className="warn">{t.shared.replace("{shows}", () => sharedWith.join(", "))}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row actions">
        <button type="button" className="ghost" onClick={onClose} disabled={busy}>{texts.close}</button>
        <button type="button" className="primary" onClick={onConfirm} disabled={busy}>{busy ? t.pending : t.resizeConfirm}</button>
      </div>
    </Modal>
  );
}
