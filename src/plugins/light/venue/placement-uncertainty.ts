/** One standard deviation; stage coordinates and width are in metres, headings in degrees. */
export interface PositionUncertainty {
  xy: number;
  z: number;
  /** Combined RMS heading and tilt-offset uncertainty, before sight repeatability (degrees). */
  angleDeg?: number;
}
export const EYE_PRIOR = { xy: 1, z: 0.5, yaw: 30 } as const;
export const DRAWN_MARK_SIGMA = 0.3;
export const SIGHT_SIGMA_DEG = 0.5;
export const APPROXIMATE_POSITION_METRES = 0.5;
export const widthSigma = (metres: number, typed: boolean): number => typed ? metres * 0.02 : Math.SQRT2 * DRAWN_MARK_SIGMA;

interface Point { x: number; y: number; z: number }

/** RMS displacement at the target, combining independent placement, sight and mark errors. */
export function expectedMiss(setup: { position: Point }, uncertainty: PositionUncertainty, target: Point, targetSigma = 0): number {
  const p = setup.position;
  const distance = Math.hypot(target.x - p.x, target.y - p.y, target.z - p.z);
  return expectedMissAtDistance(distance, uncertainty, targetSigma);
}

/** The patch warning uses the same estimate at a stated example distance. */
export function expectedMissAtDistance(distance: number, uncertainty: PositionUncertainty, targetSigma: number): number {
  const angular = Math.hypot(SIGHT_SIGMA_DEG, uncertainty.angleDeg ?? 0) * Math.PI / 180;
  return Math.hypot(uncertainty.xy, uncertainty.z, distance * angular, targetSigma);
}
