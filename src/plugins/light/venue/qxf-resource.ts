/** QLC+ primary capability resources and the optional application artwork attached to a slot. */
import { say } from "../../../core/lang.js";
import { managedGoboKey } from "./gobo-reference.js";

export const IMAGE_INSTRUCTION = "light-gobo-image";

/** A private instruction contains only the canonical ASCII marker. Never dereference PI data. */
export function readImageInstruction(instructions: readonly string[]): string | undefined {
  if (!instructions.length) return undefined;
  const match = /^<\?light-gobo-image\s+ref\s*=\s*(["'])([^"']+)\1\s*\?>$/.exec(instructions[0]);
  if (instructions.length !== 1 || !match || !managedGoboKey(match[2])) {
    throw new Error(say("Instruction d’image de gobo ambiguë ou invalide.", "Ambiguous or invalid gobo image instruction."));
  }
  return match[2];
}

export const isHexColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

export function capabilityHz(preset: unknown, first: unknown, last: unknown): [number, number] | undefined {
  if (preset !== "StrobeFrequency" && preset !== "StrobeFreqRange") return undefined;
  const frequency = (value: unknown) => value === undefined || value === "" ? Number.NaN : Number(value);
  const min = frequency(first);
  const max = preset === "StrobeFrequency" ? min : frequency(last);
  return Number.isFinite(min) && Number.isFinite(max) ? [min, max] : undefined;
}

// QLCCapability::presetType(), engine/src/qlccapability.cpp in QLC+.
const singleValues = new Set(["StrobeFrequency", "PulseFrequency", "RampUpFrequency", "RampDownFrequency", "PrismEffectOn"]);
const doubleValues = new Set(["StrobeFreqRange", "PulseFreqRange", "RampUpFreqRange", "RampDownFreqRange"]);
const pictures = new Set(["GoboMacro", "GoboShakeMacro", "GenericPicture"]);
export const isPicturePreset = (preset?: string): boolean => preset !== undefined && pictures.has(preset);
const scalar = (value: unknown): number | string | null => {
  if (typeof value !== "string") return null;
  const n = Number(value);
  return value.trim() && Number.isFinite(n) ? n : value;
};

export type CapabilityResource =
  | { kind: "color"; value: string }
  | { kind: "numeric"; value: (number | string | null)[] }
  | { kind: "reference"; value: string };

export function effectiveCapabilityResource(attr: (name: string) => unknown): CapabilityResource | undefined {
  const primary = attr("Res") ?? attr("Res1");
  // Older wheels write the colour in Color alone, equivalent to a hex primary resource.
  const legacyColor = attr("Color");
  const value = primary ?? (typeof legacyColor === "string" && isHexColor(legacyColor.trim()) ? legacyColor : undefined);
  if (typeof value !== "string" || value === "") return undefined;
  const spelling = attr("Preset");
  const preset = typeof spelling === "string" ? spelling.trim() : "";
  if (singleValues.has(preset)) return { kind: "numeric", value: [scalar(value)] };
  if (doubleValues.has(preset)) return { kind: "numeric", value: [scalar(value), scalar(attr("Res2"))] };
  if (!isPicturePreset(preset) && isHexColor(value.trim())) return { kind: "color", value: value.trim().toLowerCase() };
  if (preset === "ColorMacro" || preset === "ColorDoubleMacro") return { kind: "color", value };
  return { kind: "reference", value };
}
