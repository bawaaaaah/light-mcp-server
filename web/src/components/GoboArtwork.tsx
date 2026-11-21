import { useEffect, useRef, useState, type ReactElement } from "react";
import type { GoboReference } from "../../../src/plugins/light/venue/gobo-reference";
import { MAX_GOBO_IMAGE_BYTES, MAX_GOBO_IMAGE_DIMENSION } from "../../../src/plugins/light/venue/gobo-limits";
import { cmd } from "../api";
import { useT } from "../i18n-context";

export type GoboImages = ReadonlyMap<string, GoboReference>;
export type UploadGobo = (file: File, attach: (reference: string) => void, onError: (message: string) => void) => Promise<void>;

type GoboRead = { found: false } | { found: true; mime: "image/png" | "image/svg+xml"; base64: string };
type Artwork = { key: string } & ({ status: "ready"; src: string } | { status: "missing" | "error" });

export function GoboArtworkPreview({ reference, resource, name }: {
  reference: string;
  resource?: GoboReference;
  name: string;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const asset = resource?.status === "available" ? resource.asset : undefined;
  const id = asset?.id;
  const format = asset?.format;
  const [attempt, setAttempt] = useState(0);
  const key = id && format ? `${id}.${format}:${attempt}` : "";
  const [artwork, setArtwork] = useState<Artwork>();
  useEffect(() => {
    if (!id || !format) return;
    let disposed = false;
    void cmd<GoboRead>("library.gobo.get", { id, format }).then(
      (result) => {
        if (disposed) return;
        if (result.found) setArtwork({ key, status: "ready", src: `data:${result.mime};base64,${result.base64}` });
        else setArtwork({ key, status: "missing" });
      },
      () => { if (!disposed) setArtwork({ key, status: "error" }); },
    );
    return () => { disposed = true; };
  }, [id, format, key]);

  const current = artwork?.key === key ? artwork : undefined;
  if (current?.status === "ready") {
    return <img className="qxf-gobo-thumbnail" src={current.src} alt={t.goboPreview.replace("{name}", () => name)}
      onError={() => setArtwork({ key, status: "error" })} />;
  }
  if (current?.status === "error") {
    return (
      <div className="qxf-gobo-fetch-error">
        <span className="error" role="alert">{t.goboLoadError}</span>
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>{t.goboRetry}</button>
      </div>
    );
  }
  if (key && !current) return <span className="hint">{texts.loading}</span>;
  return (
    <span className="qxf-gobo-missing">
      <span className="warn">{t.goboMissing}</span>
      <code>{reference}</code>
    </span>
  );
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
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const changed = (reference ?? null) !== (original ?? null);
  const instructions = t.goboLimits.replace("{max}", String(MAX_GOBO_IMAGE_DIMENSION));
  const changeReference = (next: string | null | undefined) => {
    setError("");
    onChange(next);
    chooseButton.current?.focus({ preventScroll: true });
  };
  return (
    <div className="qxf-gobo" role="group" aria-label={t.goboArtwork}>
      {reference && <GoboArtworkPreview reference={reference} resource={images.get(reference)} name={name} />}
      {!reference && changed && <span className="hint">{t.goboRemoved}</span>}
      <div className={reference || changed ? "qxf-gobo-controls" : "qxf-gobo-controls qxf-gobo-controls-compact"}>
        <input ref={fileInput} type="file" hidden accept=".png,.svg,image/png,image/svg+xml" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          setError("");
          if (file.size > MAX_GOBO_IMAGE_BYTES) {
            setError(t.goboTooLarge);
            return;
          }
          setUploading(true);
          void upload(file, onChange, setError).finally(() => {
            setUploading(false);
            window.requestAnimationFrame(() => {
              if (document.activeElement === document.body) chooseButton.current?.focus();
            });
          });
        }} />
        <div className="qxf-gobo-actions">
          <button ref={chooseButton} type="button" onClick={() => fileInput.current?.click()}>
            {reference ? t.goboReplace : t.goboAdd}
          </button>
          {reference && <button type="button" className="ghost" onClick={() => changeReference(original === undefined ? undefined : null)}>{t.goboRemove}</button>}
          {changed && <button type="button" className="ghost" onClick={() => changeReference(original)}>{t.goboUndo}</button>}
        </div>
        <small className="hint">{instructions}</small>
        {uploading && <p className="hint qxf-field-error" role="status">{t.goboUploading}</p>}
        {error && <p className="error qxf-field-error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
