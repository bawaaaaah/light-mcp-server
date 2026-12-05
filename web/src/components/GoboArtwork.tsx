import { useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image";
import type { GoboReference, RangeArtwork } from "../../../src/plugins/light/venue/gobo-reference";
import { MAX_GOBO_IMAGE_BYTES, MAX_GOBO_IMAGE_DIMENSION } from "../../../src/plugins/light/venue/gobo-limits";
import { genericGobos } from "../generic-gobos";
import { useGoboArtwork } from "../hooks/useGoboArtwork";
import { useT } from "../i18n-context";

export type GoboImages = ReadonlyMap<string, GoboReference>;
export type UploadGobo = (file: File, attach: (reference: string) => void, onError: (message: string) => void) => Promise<void>;

function ArtworkImage({ reference, asset, name, compact = false }: {
  reference: string; asset?: GoboImageKey; name: string; compact?: boolean;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const slot = useRef<HTMLSpanElement>(null);
  const [attempt, setAttempt] = useState(0);
  const { current, loading, decodeError } = useGoboArtwork(asset, { attempt, retryFailures: !compact, visibleSlot: compact ? slot : undefined });
  const img = current?.status === "ready" && <img className={compact ? undefined : "qxf-gobo-thumbnail"} src={current.src}
    alt={compact ? "" : t.goboPreview.replace("{name}", () => name)} onError={decodeError} />;
  if (compact) {
    const unavailable = !loading && current?.status !== "ready";
    return <span ref={slot} className="range-artwork" aria-hidden="true" title={unavailable ? t.goboMissing : undefined}>{img || (unavailable ? "–" : "")}</span>;
  }
  if (img) return img;
  if (current?.status === "error") {
    return (
      <div className="qxf-gobo-fetch-error">
        <span className="error" role="alert">{t.goboLoadError}</span>
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>{t.goboRetry}</button>
      </div>
    );
  }
  if (loading) return <span className="hint">{texts.loading}</span>;
  return <span className="qxf-gobo-missing"><span className="warn">{t.goboMissing}</span><code>{reference}</code></span>;
}

export function GoboArtworkPreview({ reference, resource, name }: { reference: string; resource?: GoboReference; name: string }): ReactElement {
  return <ArtworkImage reference={reference} asset={resource?.status === "available" ? resource.asset : undefined} name={name} />;
}

export function RangeThumbnail({ artwork }: { artwork?: RangeArtwork }): ReactElement | null {
  return artwork ? <ArtworkImage reference={artwork.reference} asset={artwork.asset} name="" compact /> : null;
}

export function GoboArtworkFields({ name, reference, original, images, upload, onChange }: {
  name: string;
  reference?: string | null;
  original?: string | null;
  images: GoboImages;
  upload: UploadGobo;
  onChange: (reference: string | null | undefined) => void;
}): ReactElement {
  const t = useT().definitionEditor;
  const fileInput = useRef<HTMLInputElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const patternButton = useRef<HTMLButtonElement>(null);
  const focusAfterUpload = useRef<HTMLButtonElement | null>(null);
  const paletteId = useId();
  const [showPatterns, setShowPatterns] = useState(false);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  useLayoutEffect(() => {
    if (uploading) return;
    const button = focusAfterUpload.current;
    focusAfterUpload.current = null;
    // The editor fieldset is disabled during upload. Restore focus after it re-enables.
    if (document.activeElement === document.body) button?.focus({ preventScroll: true });
  }, [uploading]);
  const changed = (reference ?? null) !== (original ?? null);
  const instructions = t.goboLimits.replace("{max}", String(MAX_GOBO_IMAGE_DIMENSION));
  const changeReference = (next: string | null | undefined) => {
    setError("");
    onChange(next);
    chooseButton.current?.focus({ preventScroll: true });
  };
  const attachFile = (file: File, button: HTMLButtonElement | null) => {
    setError("");
    if (file.size > MAX_GOBO_IMAGE_BYTES) {
      setError(t.goboTooLarge);
      return;
    }
    setUploading(true);
    void upload(file, (next) => { onChange(next); setShowPatterns(false); }, setError).finally(() => {
      focusAfterUpload.current = button;
      setUploading(false);
    });
  };
  return (
    <div className="qxf-gobo" role="group" aria-label={t.goboArtwork}>
      {reference && <GoboArtworkPreview reference={reference} resource={images.get(reference)} name={name} />}
      {!reference && changed && <span className="hint">{t.goboRemoved}</span>}
      <div className={reference || changed ? "qxf-gobo-controls" : "qxf-gobo-controls qxf-gobo-controls-compact"}>
        <input ref={fileInput} type="file" hidden accept=".png,.svg,image/png,image/svg+xml" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) attachFile(file, chooseButton.current);
        }} />
        <div className="qxf-gobo-actions">
          <button ref={chooseButton} type="button" onClick={() => fileInput.current?.click()}>
            {reference ? t.goboReplace : t.goboAdd}
          </button>
          {reference && <button type="button" className="ghost" onClick={() => changeReference(original === undefined ? undefined : null)}>{t.goboRemove}</button>}
          {changed && <button type="button" className="ghost" onClick={() => changeReference(original)}>{t.goboUndo}</button>}
          <button type="button" className="ghost" ref={patternButton} aria-expanded={showPatterns} aria-controls={paletteId}
            onClick={() => setShowPatterns(!showPatterns)}>{t.goboChoosePattern}</button>
        </div>
        <div id={paletteId} className="qxf-gobo-patterns" role="group" aria-label={t.goboChoosePattern} hidden={!showPatterns}>
          {showPatterns && genericGobos.map(({ name: pattern, svg, preview }) => (
            <button type="button" key={pattern} onClick={() =>
              attachFile(new File([svg], `${pattern}.svg`, { type: "image/svg+xml" }), patternButton.current)}>
              <img src={preview} alt="" width="28" height="28" />
              {t.goboPatterns[pattern]}
            </button>
          ))}
        </div>
        <small className="hint">{instructions}</small>
        {uploading && <p className="hint qxf-field-error" role="status">{t.goboUploading}</p>}
        {error && <p className="error qxf-field-error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
