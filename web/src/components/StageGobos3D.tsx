import { useLayoutEffect, useMemo, type ReactNode } from "react";
import * as THREE from "three";
import type { LiveBeam } from "../../../src/plugins/light/venue/venue";
import type { GoboImageKey } from "../../../src/plugins/light/venue/gobo-image";
import { beamRadius, litBeamColor } from "../stage-frame";
import { useMe } from "../app-context";
import { useGoboArtwork } from "../hooks/useGoboArtwork";
import type { PlanFixture } from "./StagePlan";

const MASK_SIZE = 256;
const RETAINED_TEXTURES = 8;

/** As in the SVG mask, both luminance and alpha determine the light passing through the image. */
async function makeMask(src: string): Promise<THREE.CanvasTexture> {
  const image = new Image();
  image.src = src;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = MASK_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx || !image.naturalWidth || !image.naturalHeight) throw new Error("Cannot rasterize gobo");
  const scale = MASK_SIZE / Math.max(image.naturalWidth, image.naturalHeight);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  ctx.drawImage(image, (MASK_SIZE - width) / 2, (MASK_SIZE - height) / 2, width, height);
  const pixels = ctx.getImageData(0, 0, MASK_SIZE, MASK_SIZE);
  const data = pixels.data;
  for (let i = 0; i < data.length; i += 4) {
    const light = (0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!) / 255;
    data[i + 3] = data[i + 3]! * light;
    data[i] = data[i + 1] = data[i + 2] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
  return new THREE.CanvasTexture(canvas);
}

interface MaskEntry {
  users: number;
  ready: Promise<THREE.Texture>;
  texture?: THREE.Texture;
}

/** One texture per distinct visible pattern. Keep a small working set for wheels switching back and forth. */
class StageMasks {
  private readonly entries = new Map<string, MaskEntry>();

  acquire(key: string, src: string) {
    let entry = this.entries.get(key);
    if (entry) this.entries.delete(key);
    else {
      const created: MaskEntry = { users: 0, ready: makeMask(src).then(texture => {
        if (this.entries.get(key) === created) created.texture = texture;
        else texture.dispose(); // The view or authenticated session closed during the decode.
        return texture;
      }, (error: unknown) => {
        if (this.entries.get(key) === created) this.entries.delete(key);
        throw error;
      }) };
      entry = created;
    }
    const current = entry;
    this.entries.set(key, current);
    current.users++;
    this.trim();
    return { ready: current.ready, release: () => { current.users--; this.trim(); } };
  }

  private trim(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= RETAINED_TEXTURES) break;
      if (!entry.users) {
        this.entries.delete(key);
        entry.texture?.dispose();
      }
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) entry.texture?.dispose();
    this.entries.clear();
  }
}

interface SpotProps {
  group: THREE.Group;
  geometry: THREE.CircleGeometry;
  masks: StageMasks;
  asset: GoboImageKey;
  color: string;
  radius: number;
  impact: LiveBeam["to"];
}

/** Only the transform and tint change as DMX frames arrive. Decoding and uploading follow the artwork key. */
function GoboProjection({ group, geometry, masks, asset, color, radius, impact }: SpotProps): null {
  const { current, decodeError } = useGoboArtwork(asset);
  const src = current?.status === "ready" ? current.src : undefined;
  const key = asset.id + "." + asset.format;
  const mesh = useMemo(() => {
    const material = new THREE.MeshBasicMaterial({
      transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.AdditiveBlending,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const spot = new THREE.Mesh(geometry, material);
    spot.rotation.x = -Math.PI / 2;
    return spot;
  }, [geometry]);
  useLayoutEffect(() => {
    mesh.position.set(impact.x, impact.z, -impact.y);
    mesh.scale.setScalar(radius);
    mesh.material.color.set(color);
  }, [mesh, impact.x, impact.y, impact.z, radius, color]);
  useLayoutEffect(() => {
    if (!src) return;
    let active = true;
    const lease = masks.acquire(key, src);
    void lease.ready.then(texture => {
      if (!active) return;
      mesh.material.map = texture;
      mesh.material.needsUpdate = true;
      group.add(mesh);
    }, () => { if (active) decodeError(); });
    return () => {
      active = false;
      group.remove(mesh);
      lease.release();
    };
  }, [group, mesh, masks, key, src, decodeError]);
  useLayoutEffect(() => () => mesh.material.dispose(), [mesh]);
  return null;
}

export function StageGobos3D({ group, fixtures, colors, beams }: {
  group: THREE.Group; fixtures: PlanFixture[]; colors: Record<string, string[]>; beams: Record<string, LiveBeam>;
}): ReactNode {
  const owner = useMe();
  const masks = useMemo(() => owner && new StageMasks(), [owner]);
  const geometry = useMemo(() => new THREE.CircleGeometry(1, 48), []);
  // Stage3D disposes its renderer in a passive effect; release GPU resources while that renderer still owns them.
  useLayoutEffect(() => () => masks?.dispose(), [masks]);
  useLayoutEffect(() => () => geometry.dispose(), [geometry]);
  if (!masks) return null;
  return fixtures.map(fixture => {
    const p = fixture.position;
    const beam = beams[fixture.id];
    if (!p || fixture.absent || !beam?.gobo || !beam.goboOnFloor) return null;
    const color = litBeamColor(colors[fixture.id]);
    if (!color) return null;
    const distance = Math.hypot(beam.to.x - p.x, beam.to.y - p.y, beam.to.z - p.z);
    if (distance < 0.05) return null;
    return <GoboProjection key={fixture.id} group={group} geometry={geometry} masks={masks}
      asset={beam.gobo} color={color} impact={beam.to} radius={beamRadius(distance, beam.angle)} />;
  });
}
