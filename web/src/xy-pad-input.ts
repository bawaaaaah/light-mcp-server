/** Pointer coordinates relative to the pad, with tilt increasing upwards. */
export function padPoint(rect: Pick<DOMRect, "top" | "left" | "width" | "height">, x: number, y: number): [number, number] {
  return [(x - rect.left) / rect.width, 1 - (y - rect.top) / rect.height];
}

/** Keep a position within the pad, rounded to a tenth of a percent. */
export function padCoordinate(value: number): number {
  return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000));
}
