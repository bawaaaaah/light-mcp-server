import { OS2L_PORT } from "./input-port.js";
import { isRelativeCc, type CcEncoding } from "./relative-cc.js";

export const POSITION_AXES = ["pan", "tilt"] as const;
export type PositionAxis = (typeof POSITION_AXES)[number];
export const isPositionAxis = (action: unknown): action is PositionAxis => action === "pan" || action === "tilt";

interface PositionAxisMapping {
  input: { type: string; port?: string; encoding?: CcEncoding };
  mode: string;
  threshold?: number;
  on: { command: string; args: Record<string, unknown> };
  off?: unknown;
  levelArg?: string;
  feedback: string;
  pickup?: boolean;
  ignoreRepeats?: boolean;
  scale?: { inMin?: number; inMax?: number; outMin?: number; outMax?: number; curve?: string; step?: number };
}

export const isPositionControl = (command: string | undefined): boolean => command === "position.set" || command === "position.nudge";

/** The CC shape supported by both the mapper and the axis editor. */
export function positionAxisOf(m: PositionAxisMapping): { action: PositionAxis; target: string } | undefined {
  const relative = isRelativeCc(m.input.encoding);
  if (m.on.command !== (relative ? "position.nudge" : "position.set") || !isPositionAxis(m.levelArg) || m.input.type !== "cc" ||
    m.input.port?.toLowerCase() === OS2L_PORT.toLowerCase() || m.mode !== "trigger" || (m.threshold ?? 0) !== 0 || m.off ||
    (m.feedback !== "none" && m.feedback !== "position-cc") || m.pickup || m.ignoreRepeats !== undefined) return;
  if (!relative && m.scale?.step !== undefined) return;
  const { inMin = 0, inMax = 127, outMin = 0, outMax = 1, curve = "linear" } = m.scale ?? {};
  if (inMin !== 0 || inMax !== 127 || outMin !== 0 || outMax !== 1 || curve !== "linear") return;
  const { fixtures } = m.on.args;
  if (Object.keys(m.on.args).length !== 1 || !Array.isArray(fixtures) || fixtures.length !== 1) return;
  const target: unknown = fixtures[0];
  if (typeof target === "string" && target) return { action: m.levelArg, target };
}
