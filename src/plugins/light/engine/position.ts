import { z } from "zod";

/** Logical pan and tilt, each measured as a fraction of the fixture's travel. */
export const PositionSchema = z.object({ pan: z.number().min(0).max(1), tilt: z.number().min(0).max(1) });
export type Position = z.infer<typeof PositionSchema>;
