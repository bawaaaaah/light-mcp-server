import { ellipsePolygon, matchesEllipse } from "./zone-geometry.js";
import type { Zone } from "./stage.js";

/** Change the horizontal metric scale of a drawing about the stage centre. Heights are measured separately. */
export interface PlanScale { factor: number; centre: { x: number; y: number } }
export function scalePlanPoint<T extends { x: number; y: number }>(p: T, scale: PlanScale): T {
  return { ...p, x: scale.centre.x + (p.x - scale.centre.x) * scale.factor, y: scale.centre.y + (p.y - scale.centre.y) * scale.factor };
}
function pair(p: readonly [number, number], scale: PlanScale): [number, number] {
  const { x, y } = scalePlanPoint({ x: p[0], y: p[1] }, scale);
  return [x, y];
}
export function scalePlanZone<T extends Pick<Zone, "polygon" | "aim" | "outline">>(zone: T, scale: PlanScale): T {
  const result = { ...zone, polygon: zone.polygon.map(p => pair(p, scale)) };
  if (zone.aim?.point) result.aim = { ...zone.aim, point: pair(zone.aim.point, scale) };
  if (zone.outline?.kind === "ellipse") {
    const e = zone.outline;
    const c = scalePlanPoint({ x: e.cx, y: e.cy }, scale);
    if (matchesEllipse(zone.polygon, e)) result.polygon = ellipsePolygon(c.x, c.y, e.rx * scale.factor, e.ry * scale.factor, e.rotation);
    result.outline = { ...e, cx: c.x, cy: c.y, rx: e.rx * scale.factor, ry: e.ry * scale.factor };
  }
  return result;
}
