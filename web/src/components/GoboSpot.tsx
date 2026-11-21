import { useId, useState, type ReactElement, type ReactNode } from "react";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image";
import { useGoboArtwork } from "../hooks/useGoboArtwork";

/** Light passes through bright, opaque parts of the gobo. The ordinary spot stays until the SVG image decodes. */
export function GoboSpot({ asset, x, y, radius, front, fallback }: {
  asset: GoboImageKey; x: number; y: number; radius: number; front: boolean; fallback: ReactNode;
}): ReactElement {
  const mask = useId();
  const { current, decodeError } = useGoboArtwork(asset, { projection: true });
  const [decoded, setDecoded] = useState<string>();
  if (current?.status !== "ready") return <>{fallback}</>;
  const src = current.src;
  return (
    <g aria-hidden="true" pointerEvents="none">
      <defs>
        <mask id={mask} maskUnits="objectBoundingBox" maskContentUnits="objectBoundingBox" x="0" y="0" width="1" height="1">
          <image width="1" height="1" href={src} onLoad={() => setDecoded(src)} onError={decodeError} />
        </mask>
      </defs>
      {decoded === src
        ? <ellipse className="gobo-spot" cx={x} cy={y} rx={radius} ry={front ? radius * 0.35 : radius} mask={`url(#${mask})`} opacity={0.9} />
        : fallback}
    </g>
  );
}
