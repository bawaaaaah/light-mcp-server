/** Standard Gamepad layout: https://www.w3.org/TR/gamepad/#remapping. */
const STICK_DEADZONE = 0.18;
const TRIGGER_DEADZONE = 0.05;
/** Fraction of the logical travel per send interval at full stick deflection. */
const GAMEPAD_STEP = 0.015;
export const GAMEPAD_SIDES = [0, 1] as const;
export type GamepadSide = (typeof GAMEPAD_SIDES)[number];

export interface GamepadInput {
  pan: number;
  tilt: number;
  trigger: number;
  bumper: boolean;
}

export const neutralInput = (input: GamepadInput): boolean => !input.pan && !input.tilt && !input.trigger && !input.bumper;

export function standardGamepad(pad: Gamepad | null): pad is Gamepad {
  return Boolean(pad?.connected && pad.mapping === "standard" && pad.axes.length >= 4 && pad.buttons.length >= 8);
}

export function gamepadInput(pad: Gamepad, side: GamepadSide): GamepadInput {
  const axis = (index: number) => {
    const value = pad.axes[index] ?? 0;
    return Math.sign(value) * Math.max(0, (Math.min(1, Math.abs(value)) - STICK_DEADZONE) / (1 - STICK_DEADZONE));
  };
  const trigger = pad.buttons[6 + side]?.value ?? 0;
  return {
    pan: axis(2 * side),
    tilt: axis(2 * side + 1),
    trigger: Math.round(Math.max(0, (Math.min(1, trigger) - TRIGGER_DEADZONE) / (1 - TRIGGER_DEADZONE)) * 255),
    bumper: Boolean(pad.buttons[4 + side]?.pressed),
  };
}

/** The smallest step must survive an 8-bit round trip from the rendered frame. */
export function steppedAxis(sent: number, direction: number): number {
  const delta = Math.sign(direction) * Math.max(1 / 255, Math.abs(direction) * GAMEPAD_STEP);
  return Math.max(0, Math.min(1, sent + delta));
}
