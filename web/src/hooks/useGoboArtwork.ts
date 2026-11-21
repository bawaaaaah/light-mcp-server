import { useCallback, useEffect, useState, type RefObject } from "react";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image";
import { useMe } from "../app-context";
import { can, cmd, type Role } from "../api";

type GoboRead = { found: false } | { found: true; mime: "image/png" | "image/svg+xml"; base64: string };
type ImageResult = { status: "ready"; src: string } | { status: "missing" | "error" };
type Artwork = { key: string; owner: Role | null } & ImageResult;

/** One in-memory cache per authenticated role object, released on sign-out. Passive readers share a short-lived failure cache.
 * The editor can immediately retry a transient read or repair a missing blob. */
const sessions = new WeakMap<Role, { ready: Map<string, ImageResult>; failed: Map<string, number>; pending: Map<string, Promise<ImageResult>> }>();
const maxCachedImages = 16; // Each image is bounded to 1 MiB by library.gobo.get.

function rememberFailure(failed: Map<string, number>, key: string): void {
  failed.delete(key);
  if (failed.size >= maxCachedImages) failed.delete(failed.keys().next().value!);
  failed.set(key, Date.now() + 30_000);
}

function readArtwork(owner: Role, id: string, format: GoboImageKey["format"], retryFailures: boolean): Promise<ImageResult> {
  let cache = sessions.get(owner);
  if (!cache) {
    cache = { ready: new Map(), failed: new Map(), pending: new Map() };
    sessions.set(owner, cache);
  }
  const { ready, failed, pending } = cache;
  const key = id + "." + format;
  const cached = ready.get(key);
  if (cached) {
    ready.delete(key);
    ready.set(key, cached);
    return Promise.resolve(cached);
  }
  const loading = pending.get(key);
  if (loading) return loading;
  // A fader crossing ranges or a strobe can remount passive readers many times a second.
  if (!retryFailures && (failed.get(key) ?? 0) > Date.now()) return Promise.resolve({ status: "missing" });
  const request = cmd<GoboRead>("library.gobo.get", { id, format }).then((result): ImageResult => {
    if (!result.found) return { status: "missing" };
    const image = { status: "ready" as const, src: `data:${result.mime};base64,${result.base64}` };
    if (ready.size >= maxCachedImages) ready.delete(ready.keys().next().value!);
    failed.delete(key);
    ready.set(key, image);
    return image;
  }).catch((): ImageResult => ({ status: "error" })).then((result) => {
    if (result.status !== "ready") rememberFailure(failed, key);
    return result;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

export function useGoboArtwork(asset: GoboImageKey | undefined, options: { visibleSlot?: RefObject<HTMLSpanElement | null>; attempt?: number; retryFailures?: boolean } = {}): { current: Artwork | undefined; loading: boolean; decodeError: () => void } {
  const { visibleSlot, attempt = 0, retryFailures = false } = options;
  const owner = useMe();
  const allowed = owner && can(owner, "dashboards:view");
  const { id, format } = asset ?? {};
  const key = id && format ? `${id}.${format}:${attempt}` : "";
  const [artwork, setArtwork] = useState<Artwork>();
  useEffect(() => {
    if (!id || !format || !allowed) return;
    let disposed = false;
    const load = () => {
      void readArtwork(owner, id, format, retryFailures).then(
        (result) => { if (!disposed) setArtwork({ key, owner, ...result }); },
        () => { if (!disposed) setArtwork({ key, owner, status: "error" }); },
      );
    };
    // Menus and fixture definitions can list hundreds of pictures. Start with visible rows.
    let observer: IntersectionObserver | undefined;
    if (visibleSlot?.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (!disposed && entries.some((e) => e.isIntersecting)) {
          observer?.disconnect();
          load();
        }
      }, { rootMargin: "48px" });
      observer.observe(visibleSlot.current);
    } else load();
    return () => { disposed = true; observer?.disconnect(); };
  }, [id, format, key, owner, allowed, visibleSlot, retryFailures]);

  const current = allowed && artwork?.key === key && artwork.owner === owner ? artwork : undefined;
  const decodeError = useCallback(() => {
    const cache = owner && sessions.get(owner);
    if (cache && id && format) {
      const assetKey = id + "." + format;
      cache.ready.delete(assetKey);
      rememberFailure(cache.failed, assetKey);
    }
    setArtwork({ key, owner, status: "error" });
  }, [owner, id, format, key]);
  return { current, loading: Boolean(allowed && key && !current), decodeError };
}
