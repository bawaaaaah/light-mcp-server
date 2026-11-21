import { createHash } from "node:crypto";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import type { ChangeEvent } from "../data/store.js";
import type { ResolvedFixture, Venue } from "./venue.js";

const offset = z.number().int().min(0).max(511);
const byte = z.number().int().min(0).max(255);
export const DependencyRules = z.array(z.object({
  selector: offset, min: byte, max: byte, blocked: z.array(offset).min(1).max(511),
}).refine(rule => rule.min <= rule.max && !rule.blocked.includes(rule.selector)
  && new Set(rule.blocked).size === rule.blocked.length, {
  message: "Expected an ordered range and distinct manual channels other than the selector",
})).max(128);
export const ModeDependenciesSchema = z.record(z.string(), z.object({ signature: z.string().length(64), rules: DependencyRules }));
export type DependencyRule = z.infer<typeof DependencyRules>[number];

export function isDependencyEdit(event: ChangeEvent): boolean {
  return event.collection === "models" && event.field === "dependencies";
}

export function modeSignature({ def, mode }: Pick<ResolvedFixture, "def" | "mode">): string {
  return createHash("sha256").update(JSON.stringify([
    mode.name, mode.capabilityAliases, mode.channels.map(name => [name, def.channels.get(name)]),
  ])).digest("hex");
}

/** One model correction for one exact personality. Prefix arbitrary QXF names to keep JSON keys safe. */
export class ModeDependencies {
  private readonly key: string;
  private readonly stored;

  readonly stale: boolean;
  readonly rules: DependencyRule[];

  constructor(private readonly venue: Venue, private readonly fixture: ResolvedFixture) {
    const { def, mode, patch } = fixture;
    this.key = "mode:" + mode.name;
    this.stored = venue.modelRecord(patch)?.overrides.dependencies;
    const previous = this.stored?.[this.key];
    this.stale = !!previous && (mode.capabilityAliases === true || previous.signature !== modeSignature(this.fixture) || def.modes.filter(other => other.name === mode.name).length !== 1);
    this.rules = this.stale ? [] : previous?.rules ?? [];
  }

  private checkAliases(): void {
    if (this.fixture.mode.capabilityAliases) throw new Error(say(
      "Ce mode comporte un alias de capacité QLC+ qui peut changer la fonction d’un canal. Les dépendances manuelles y sont indisponibles.",
      "This mode has a QLC+ capability alias that can change a channel’s function. Manual dependencies are unavailable here.",
    ));
  }

  view(): { mode: string; channels: string[]; rules: DependencyRule[]; stale: boolean } {
    this.checkAliases();
    const { name: mode, channels } = this.fixture.mode;
    return { mode, channels, rules: this.rules, stale: this.stale };
  }

  replace(rules: DependencyRule[]): void {
    this.checkAliases();
    const { mode, def, patch } = this.fixture;
    if (def.modes.filter(m => m.name === mode.name).length !== 1 || rules.some(rule =>
      [rule.selector, ...rule.blocked].some(index => !def.channels.has(mode.channels[index] ?? "")))) {
      throw new Error(say("Mode ambigu ou canal absent de ce mode.", "Ambiguous mode or channel missing from this mode."));
    }
    const next = { ...this.stored };
    if (rules.length) next[this.key] = { signature: modeSignature(this.fixture), rules };
    else delete next[this.key];
    this.venue.putOverridePart(patch.id, "model", "dependencies", Object.keys(next).length ? next : undefined, true);
  }

  blocking(manualOffset: number, frame: Uint8Array): { selector: number; channel: number; name: string; value: number; min: number; max: number }[] {
    const { mode, patch } = this.fixture;
    return this.rules.flatMap(({ selector, min, max, blocked }) => {
      const channel = patch.address + selector;
      const value = frame[channel - 1];
      const name = mode.channels[selector];
      return name !== undefined && value !== undefined && value >= min && value <= max && blocked.includes(manualOffset)
        ? [{ selector, channel, name, value, min, max }] : [];
    });
  }
}
