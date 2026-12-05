import { z } from "zod";
import type { ZoomTarget } from "../../src/plugins/light/show/zoom-target.js";

export interface GamepadFader {
  id: string;
  name: string;
  channels: { fixture: string; offset: number }[];
}

export const GAMEPAD_FACE_BUTTONS = [
  { index: 0, label: "A / ×" },
  { index: 1, label: "B / ○" },
  { index: 2, label: "X / □" },
  { index: 3, label: "Y / △" },
] as const;

const target = z.string();
const trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("zoom") }),
  z.object({ kind: z.literal("off") }),
  z.object({ kind: z.literal("fader"), id: target.min(1) }),
]);
const layout = {
  assignments: z.tuple([target, target]).refine(([left, right]) => !left || left !== right),
  triggers: z.tuple([trigger, trigger]).refine(([left, right]) => left.kind !== "fader" || right.kind !== "fader" || left.id !== right.id),
  looks: z.tuple([target, target, target, target]),
};
export const GamepadSceneSchema = z.object({
  id: target.min(1),
  name: z.string().trim().min(1).max(80),
  ...layout,
});
export type GamepadScene = z.infer<typeof GamepadSceneSchema>;
export type GamepadLayout = Pick<GamepadScene, keyof typeof layout>;
export type GamepadTrigger = z.infer<typeof trigger>;
export type Assignments = GamepadLayout["assignments"];

export const defaultGamepadLayout: GamepadLayout = {
  assignments: ["", ""],
  triggers: [{ kind: "zoom" }, { kind: "zoom" }],
  looks: ["", "", "", ""],
};

export function parseGamepadScenes(value: unknown): GamepadScene[] {
  if (!Array.isArray(value)) return [];
  const scenes = new Map<string, GamepadScene>();
  for (const raw of value) {
    const parsed = GamepadSceneSchema.safeParse(raw);
    if (parsed.success && !scenes.has(parsed.data.id)) scenes.set(parsed.data.id, parsed.data);
  }
  return [...scenes.values()];
}

/** A trigger may pass through a multi-channel fader that also owns the other trigger's zoom channel. */
export const overlapsZoom = (zoom: ZoomTarget | undefined, fader: GamepadFader | undefined): boolean =>
  Boolean(zoom && fader?.channels.some(({ fixture, offset }) => fixture === zoom.fixture && offset === zoom.offset));
