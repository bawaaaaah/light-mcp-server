import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { MAX_DEFINITION_BYTES } from "../data/archive-fixtures.js";
import { ShowSettingsSchema } from "../show/model.js";
import type { ShowRuntime } from "../show/runtime.js";
import { stableStringify } from "../data/store.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import type { FixtureDefinition } from "../venue/qxf-import.js";
import type { PatchedFixture, Venue } from "../venue/venue.js";
import { checkFixtureCollections } from "./library-edit-inventory.js";
import { CommandError } from "./registry.js";

export const correctionTargetSchema = z.object({ fixture: z.string().min(1), version: z.string().length(64), settingsVersion: z.string().length(64).optional() });
export type CorrectionTarget = z.infer<typeof correctionTargetSchema>;

export interface DefinitionCorrectionTargets {
  version: string;
  fixtures: (Pick<PatchedFixture, "id" | "name" | "mode" | "universe" | "address"> & { absent?: true })[];
}

export function definitionCorrectionTargets(venue: Venue, file: { path: string; def: FixtureDefinition }, bytes: Buffer): DefinitionCorrectionTargets {
  // Use the patch resolver itself, including mode aliases, name precedence and legacy encodings.
  const fixtures = venue.fixtures.list().flatMap((fixture) => {
    const { def, mode } = venue.definitionModeFor(fixture);
    if (def !== file.def || !mode) return [];
    return [{ id: fixture.id, name: fixture.name, manufacturer: fixture.manufacturer, model: fixture.model,
      patchMode: fixture.mode, mode: mode.name, modelKey: venue.modelKeyOf(fixture),
      universe: fixture.universe, address: fixture.address }];
  }).sort((a, b) => a.id.localeCompare(b.id));
  const version = createHash("sha256").update(bytes).update(JSON.stringify([venue.store.root, file.path, fixtures])).digest("hex");
  return { version, fixtures: fixtures.map(({ id, name, mode, universe, address }) => ({ id, name, mode, universe, address, ...(venue.absent.has(id) ? { absent: true } : {}) })) };
}

export interface GuardedCorrectionResult<T> { value: T; settingsVersion: string }

type Part = "dependencies" | "wheel" | "heads" | "tracks" | "fadeRanges";
function settingsVersion(venue: Venue, id: string, part: Part): string {
  const fixture = venue.fixtures.get(id)!;
  const key = venue.modelKeyOf(fixture);
  const modePart = part === "dependencies" || part === "fadeRanges";
  const record = modePart ? venue.modelRecord(fixture) : key ? venue.models.get(key) : undefined;
  const model = modePart ? [record?.id ?? key, record?.overrides[part]] : record?.overrides[part];
  // The tracks panel can also flip the individual enable switches of all siblings together.
  const switches = part === "tracks" && key ? venue.fixtures.list().filter((item) => venue.modelKeyOf(item) === key)
    .map((item) => [item.id, item.overrides?.tracks?.enabled === true] as const).sort(([a], [b]) => a.localeCompare(b)) : undefined;
  return createHash("sha256").update(stableStringify([part, model, fixture.overrides?.[part], switches])).digest("hex");
}

const staleTarget = () => new CommandError("failed", say(
  "L’appareil, son mode ou sa définition a changé. Actualisez la liste et sélectionnez l’appareil à nouveau.",
  "The fixture, its mode or its definition changed. Refresh the list and select the fixture again.",
), { staleCorrection: true });

/** Reject manual or offline disk changes before using the running patch for a correction. */
export function checkCorrectionVenue(runtime: ShowRuntime): void {
  try {
    const { venue } = runtime.store.readManifest("show.json", ShowSettingsSchema, ShowSettingsSchema.parse({}));
    if (venue !== path.basename(runtime.venue.store.root)) throw new Error(say("Le show utilise un autre lieu sur disque.", "The show uses another venue on disk."));
    checkFixtureCollections(runtime.venue);
  } catch (error) {
    throw new CommandError("failed", say(
      "Le lieu du show, le patch, les alias ou les réglages de modèle diffèrent sur disque ou sont illisibles. Rechargez le lieu avant de poursuivre.",
      "The show’s venue, fixtures, aliases or model settings on disk have changed or cannot be read. Reload the venue before continuing.",
    ), { staleCorrection: true, reason: error instanceof Error ? error.message : String(error) });
  }
}

/** A correction opened from a definition must still address its exact file and patch, including a bulk tracks write. */
export function withCorrectionTarget<T>(runtime: ShowRuntime, target: CorrectionTarget | undefined, ids: readonly string[], part: Part, readOnly: boolean, run: () => T): T | GuardedCorrectionResult<T> {
  if (!target) return run();
  const { venue } = runtime;
  return withDefinitionLocks(venue.libraryDirs, readOnly, () => {
    if (!readOnly) checkCorrectionVenue(runtime);
    venue.refreshDefinitions();
    const fixture = venue.fixtures.get(target.fixture);
    const file = fixture && venue.definitionFileFor(fixture.manufacturer, fixture.model);
    if (!file || !ids.includes(target.fixture) || statSync(file.path).size > MAX_DEFINITION_BYTES) throw staleTarget();
    const snapshot = definitionCorrectionTargets(venue, file, readFileSync(file.path));
    const eligible = new Set(snapshot.fixtures.map((item) => item.id));
    if (target.version !== snapshot.version || !ids.every((id) => eligible.has(id))) throw staleTarget();
    const before = settingsVersion(venue, target.fixture, part);
    // An automatic read between two queued edits must not adopt an unseen concurrent write.
    if ((!readOnly || target.settingsVersion !== undefined) && target.settingsVersion !== before) throw new CommandError("failed", say(
      "Ces réglages ont changé. Sélectionnez l’appareil à nouveau pour relire ses corrections.",
      "These settings changed. Select the fixture again to reload its corrections.",
    ), { staleCorrection: true });
    const value = run();
    return { value, settingsVersion: readOnly ? before : settingsVersion(venue, target.fixture, part) };
  });
}
