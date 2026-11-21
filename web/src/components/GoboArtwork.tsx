import { useEffect, useRef, useState, type ReactElement } from "react";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image";
import type { GoboReference, RangeArtwork } from "../../../src/plugins/light/venue/gobo-reference";
import { MAX_GOBO_IMAGE_BYTES, MAX_GOBO_IMAGE_DIMENSION } from "../../../src/plugins/light/venue/gobo-limits";
import { useMe } from "../app-context";
import { can, cmd, type Role } from "../api";
import { useT } from "../i18n-context";

export type GoboImages = ReadonlyMap<string, GoboReference>;
export type UploadGobo = (file: File, attach: (reference: string) => void, onError: (message: string) => void) => Promise<void>;

type GoboRead = { found: false } | { found: true; mime: "image/png" | "image/svg+xml"; base64: string };
type ImageResult = { status: "ready"; src: string } | { status: "missing" | "error" };
type Artwork = { key: string; owner: Role | null } & ImageResult;

/** One in-memory cache per authenticated role object, released on sign-out. Cache only successful
 * reads: a missing blob can be restored, and the editor can retry a transient failure. */
const sessions = new WeakMap<Role, { ready: Map<string, ImageResult>; pending: Map<string, Promise<ImageResult>> }>();
const maxCachedImages = 16; // Each image is bounded to 1 MiB by library.gobo.get.

function readArtwork(owner: Role, id: string, format: GoboImageKey["format"]): Promise<ImageResult> {
  let cache = sessions.get(owner);
  if (!cache) {
    cache = { ready: new Map(), pending: new Map() };
    sessions.set(owner, cache);
  }
  const { ready, pending } = cache;
  const key = id + "." + format;
  const cached = ready.get(key);
  if (cached) {
    ready.delete(key);
    ready.set(key, cached);
    return Promise.resolve(cached);
  }
  const loading = pending.get(key);
  if (loading) return loading;
  const request = cmd<GoboRead>("library.gobo.get", { id, format }).then((result): ImageResult => {
    if (!result.found) return { status: "missing" };
    const image = { status: "ready" as const, src: `data:${result.mime};base64,${result.base64}` };
    if (ready.size >= maxCachedImages) ready.delete(ready.keys().next().value!);
    ready.set(key, image);
    return image;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

function ArtworkImage({ reference, asset, name, compact = false }: {
  reference: string; asset?: GoboImageKey; name: string; compact?: boolean;
}): ReactElement {
  const texts = useT();
  const t = texts.definitionEditor;
  const owner = useMe();
  const allowed = owner && can(owner, "dashboards:view");
  const { id, format } = asset ?? {};
  const [attempt, setAttempt] = useState(0);
  const key = id && format ? `${id}.${format}:${attempt}` : "";
  const [artwork, setArtwork] = useState<Artwork>();
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!id || !format || !allowed) return;
    let disposed = false;
    const load = () => {
      void readArtwork(owner, id, format).then(
        (result) => { if (!disposed) setArtwork({ key, owner, ...result }); },
        () => { if (!disposed) setArtwork({ key, owner, status: "error" }); },
      );
    };
    // Menus and fixture definitions can list hundreds of pictures. Start with visible rows.
    let observer: IntersectionObserver | undefined;
    if (compact && slot.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (!disposed && entries.some((e) => e.isIntersecting)) {
          observer?.disconnect();
          load();
        }
      }, { rootMargin: "48px" });
      observer.observe(slot.current);
    } else load();
    return () => { disposed = true; observer?.disconnect(); };
  }, [id, format, key, owner, allowed, compact]);

  const current = allowed && artwork?.key === key && artwork.owner === owner ? artwork : undefined;
  const img = current?.status === "ready" && <img className={compact ? undefined : "qxf-gobo-thumbnail"} src={current.src}
    alt={compact ? "" : t.goboPreview.replace("{name}", () => name)} onError={() => {
      if (owner && id && format) sessions.get(owner)?.ready.delete(id + "." + format);
      setArtwork({ key, owner, status: "error" });
    }} />;
  if (compact) {
    const unavailable = !allowed || !asset || current?.status === "missing" || current?.status === "error";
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
  if (allowed && key && !current) return <span className="hint">{texts.loading}</span>;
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
