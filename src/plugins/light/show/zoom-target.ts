import { z } from "zod";
import type { ResolvedFixture } from "../venue/venue.js";

export const ZoomTargetSchema = z.object({
  fixture: z.string(),
  mode: z.string(),
  universe: z.number().int().min(1),
  address: z.number().int().min(1),
  offset: z.number().int().min(0),
  opens: z.boolean(),
});
export type ZoomTarget = z.infer<typeof ZoomTargetSchema>;

/** Snapshot of the resolved lens and its patch, for a delayed zoom gesture to compare before writing. */
export function zoomTargetOf({ patch, mode, zoom }: ResolvedFixture): ZoomTarget | undefined {
  if (!zoom) return undefined;
  return { fixture: patch.id, mode: mode.name, universe: patch.universe, address: patch.address, ...zoom };
}
