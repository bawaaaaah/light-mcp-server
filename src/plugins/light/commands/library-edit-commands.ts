/** Versioned definition drafts. Each write repeats the read-only plan before publishing an entire
 * file: a private one, or a shared one in place for every venue using it. The proposal token binds that
 * plan, its source bytes and the open show and venue. */
import { createHash, createHmac } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { MAX_DEFINITION_BYTES, normalisedDefinition } from "../data/archive-fixtures.js";
import { type MigrationHistory, definitionMemberFile, isMigrationStamp, migrationHistoryFile, readMigrationHistory, sharedHistoryRoot } from "../data/definition-migration-journal.js";
import { FolderStore, stableStringify } from "../data/store.js";
import { realDirectory, realFile } from "../data/real-directory.js";
import { settingsOn, showsOnVenue, unreadableWhy } from "../data/show-folders.js";
import { PatchedFixtureSchema, type PatchedFixture } from "../venue/venue.js";
import { AliasSchema, aliasOf } from "../venue/aliases.js";
import { decodeDefinition, encodeDefinition, legacyNamesOf, readDefinitionText } from "../venue/definition-files.js";
import { folderOf, freeFileName, libraryId, otherVenuesUsing, writeWhole, type VenueUsers } from "../venue/library.js";
import type { FixtureCarried } from "../venue/mode-change.js";
import { fixtureNameKey, isGenericDimmer } from "../venue/names.js";
import { dmxSpan, UNIVERSE_SLOTS } from "../venue/patch-check.js";
import { ModelOverridesSchema, modelKeyOrUndefined, type ModelOverrides } from "../venue/overrides.js";
import { emptyQxfDraft, prepareQxfDraft, qxfDraftSchema, readQxfAuditionSource, readQxfDraft, type QxfAuditionSource, type QxfDraft } from "../venue/qxf-edit.js";
import { qxfFileName } from "../venue/qxf-export.js";
import { artworkBindingsChanged, parseQxf, qxfArtworkBindings, type FixtureDefinition } from "../venue/qxf-import.js";
import type { GoboImageStore } from "../venue/gobo-image-store.js";
import { managedGoboKey, type GoboReference } from "../venue/gobo-reference.js";
import { draftValues } from "../venue/qxf-roundtrip.js";
import { registerPhysicalAudition, type PhysicalAuditionServices } from "./library-audition-commands.js";
import { auditionSelection, previewAudition } from "./library-edit-audition.js";
import { dirsOf, type LibraryServices } from "./library-commands.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { checkMigrationVenue, readMigrationShow } from "./library-edit-inventory.js";
import { definitionReferenceChanges, type DefinitionReferenceChanges, type DefinitionShow, type Replacement } from "./library-edit-migration.js";
import { carryCorrections } from "./library-edit-corrections.js";
import { prepareDefinitionMigration, type CorrectionGroup, type MigrationRestoreReview } from "./library-edit-publication.js";
import { checkCorrectionVenue, definitionCorrectionTargets } from "./definition-corrections.js";
import { fixtureEditImpact, movedModes, touchedModes, type FixtureEditImpact } from "./library-edit-impact.js";
import { ANSWERING_ORIGINS, CommandError, type CommandContext, type CommandRegistry } from "./registry.js";

const sizeMessage = () => say("La définition dépasse la limite de 4 Mio des archives .lightshow.", "The definition exceeds the .lightshow archive limit of 4 MiB.");
export function checkSize(bytes: number): void {
  if (bytes > MAX_DEFINITION_BYTES) throw new CommandError("invalid", sizeMessage(), { maxBytes: MAX_DEFINITION_BYTES });
}
/** A definition's bytes as base64, or its text: neither longer than a definition may be (`checkSize` weighs a text's bytes). */
export const boundedBase64 = z.string().min(1).max(4 * Math.ceil(MAX_DEFINITION_BYTES / 3), { error: sizeMessage });
export const boundedXml = z.string().min(1).max(MAX_DEFINITION_BYTES, { error: sizeMessage });
const base64 = boundedBase64.pipe(z.base64());
const librarySourceSchema = z.object({ kind: z.literal("library"), id: z.string().min(1), action: z.enum(["copy", "edit"]) });
export const qxfSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("empty") }),
  z.object({ kind: z.literal("import"), base64 }),
  librarySourceSchema,
]);
export type QxfEditSource = z.infer<typeof qxfSourceSchema>;
type DefinitionText = ReturnType<typeof readDefinitionText>;
type SourceFile = { def: FixtureDefinition; path: string; file: string; folder: "venue" | "shared" };
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const stale = (): CommandError => new CommandError("failed", say("La source ou le plan a changé. Rouvrez la définition et vérifiez le plan.", "The source or plan changed. Reopen the definition and review the plan."), { stale: true });
export const definitionConfirmation = {
  dryRun: z.boolean().default(false), token: z.string().optional(),
  modeMap: z.record(z.string(), z.string().min(1)).default({}).describe("Exact old resolved mode name to new mode name for a renamed or removed mode."),
  force: z.boolean().default(false).describe("Confirm the listed new DMX overlaps."),
  confirmLosses: z.boolean().default(false).describe("Confirm the listed losses of stored DMX references."),
  confirmShared: z.boolean().default(false).describe("Confirm the migration for every show sharing the venue."),
  everyone: z.boolean().default(false).describe("« Modifier pour tous »: write a shared library file in place, for every venue and show using it."),
  copy: z.boolean().default(false).describe("« Copie pour ce lieu »: write the draft as this venue's same-name copy of the shared file, created at confirmation."),
  confirmCorrections: z.boolean().default(false).describe("Confirm the listed venue settings (mode dependencies, no-fade ranges, wheel slots) that cannot be carried over."),
};
type ReviewOptions = { modeMap: Record<string, string>; force: boolean; confirmLosses: boolean; confirmShared: boolean; everyone: boolean; copy: boolean; confirmCorrections: boolean };
export type DefinitionMigrationReport = Pick<FixtureEditImpact, "fixtures" | "mappingRequired" | "modes" | "overlaps" | "beyond" | "irreversiblePatches" | "aliasModes">
  & Omit<DefinitionReferenceChanges, "writes"> & {
    beyondReferences: (FixtureCarried & {
      show: string; universe: number; addressBefore: number; addressAfter: number; message: string;
    })[];
    hasLosses: boolean; canConfirm: boolean; requiresForce: boolean; requiresShared: boolean; requiresLossConfirmation: boolean;
    unreadable: { id: string; reason: string }[];
  };
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

const historyFile = (file: SourceFile) => path.join("fixture-definitions", file.file);
const migrationHistory = (file: SourceFile) => migrationHistoryFile(file.file);
/** Another venue using a shared file: its name (by its shows), its fixtures, the modes they use and those the edit touches. */
export interface OtherVenueUse { venue: string; name: string; fixtures: string[]; modes: string[]; touched: string[] }
type HistoryStore = Pick<FolderStore, "history" | "backup" | "readHistoryBytes" | "discardBackup" | "quarantined">;
const SHARED_HISTORY = ["backups", "shared-definitions"];

/** A definition history (the venue's own, or the shared library's common one) reached through real directories
 * only: a symbolic link planted in backups/ never takes a backup or a restore into another folder. */
class GuardedHistory implements HistoryStore {
  constructor(private readonly root: string, private readonly parts: readonly string[], private readonly store: FolderStore) {}
  private entry(stamp: string, relative: string): string | undefined {
    return realFile(this.root, [...this.parts, stamp, ...relative.split(path.sep).join("/").split("/")]);
  }
  get quarantined(): boolean { return this.store.quarantined; }
  history(relative: string): { stamp: string; at: string }[] {
    try {
      if (!realDirectory(this.root, this.parts)) return [];
    } catch {
      return [];
    }
    return this.store.history(relative).filter(({ stamp }) => this.entry(stamp, relative));
  }
  readHistoryBytes(stamp: string, relative: string): Buffer | undefined {
    return this.entry(stamp, relative) ? this.store.readHistoryBytes(stamp, relative) : undefined;
  }
  backup(relative: string, target: string, at?: Date, bytes?: Buffer): string | undefined {
    realDirectory(this.root, this.parts, true);
    return this.store.backup(relative, target, at, bytes);
  }
  discardBackup(stamp: string, relative: string): void {
    if (this.entry(stamp, relative)) this.store.discardBackup(stamp, relative);
  }
}

/** The venue settings carried over (`carried`) or no longer applying (`lost`) after an edit, per venue. */
export interface CorrectionReview { venue: string; name: string; carried: string[]; lost: string[] }

/** The reviewed confirmations of a definition write: the editor's, shared by « Remplacer » at import. */
export type DefinitionCheck = ReviewOptions & { dryRun: boolean; token?: string };
/** The plan library.edit, library.edit.restore and « Remplacer » at import answer: what is written where, who it touches
 * (fixtures, shows, other venues, venue settings), what blocks it, and the token that binds the confirmation to it. */
export interface DefinitionReviewPlan {
  id: string;
  file: string;
  folder: "venue" | "shared";
  requiresEveryone: boolean;
  copy: boolean;
  otherVenues: OtherVenueUse[];
  corrections: CorrectionReview[];
  /** The venues holding settings tied to the file (model or fixture corrections), even those the edit leaves as they are. */
  venueSettings: string[];
  requiresCorrections: boolean;
  manufacturer: string;
  model: string;
  usedBy: { id: string; name: string }[];
  references: { fixture: string; carried: FixtureCarried[] }[];
  blockers: string[];
  sharedShows: { id: string; name: string }[];
  unchanged: boolean;
  migration: DefinitionMigrationReport;
  images?: GoboReference[];
  receipt?: MigrationRestoreReview;
  sourceVersion: string;
  reviewVersion: string;
  token: string;
  /** The version the write kept in the file's history (library.edit.restore). */
  previous?: string;
  /** The receipt of « Copie pour ce lieu », which created this venue's copy. */
  created?: string;
}
/** The editor's plan for « Remplacer » at import, and `inUse`: a definition fixtures, other venues or venue settings
 * depend on (preview, choice, carry-over and token) rather than one replaced directly, with a version in its history. */
export type ReplacedDefinition = DefinitionReviewPlan & { inUse: boolean };
export type ReplaceDefinition = (target: string, bytes: Buffer, check: DefinitionCheck, ctx: CommandContext, key: string | undefined) => ReplacedDefinition;
export interface LibraryEditCommands {
  replaceFile: ReplaceDefinition;
}

export function registerLibraryEditCommands(reg: CommandRegistry, s: LibraryServices, libraryFile: (id: string, refresh?: boolean) => SourceFile, artwork: GoboImageStore, physicalAudition?: PhysicalAuditionServices): LibraryEditCommands {
  const venue = s.runtime.venue;
  // Keep one analysed source (bounded by MAX_DEFINITION_BYTES); neither drafts nor patch/rule results are cached.
  let auditionSource: (QxfAuditionSource & { version: string; definition: FixtureDefinition }) | undefined;
  const place = () => [realpathSync(s.dataRoot), s.venue(), path.basename(s.runtime.store.root)];
  // A shared file's versions and receipts are common to every venue (decision of 2026-12-01).
  let shared: GuardedHistory | undefined;
  // The venue's own history is the venue store's (backups/venues/<venue>), checked the same way.
  const historyOf = (file: SourceFile): HistoryStore => file.folder === "venue"
    ? new GuardedHistory(s.dataRoot, ["backups", "venues", path.basename(venue.store.root)], venue.store)
    : shared ??= new GuardedHistory(s.dataRoot, SHARED_HISTORY, new FolderStore(path.join(s.dataRoot, "fixtures"), sharedHistoryRoot(s.dataRoot)));
  /**
   * The receipt that created a venue's copy (« Copie pour ce lieu », the definition absent before it). Undoing it
   * would delete the venue's file and send its fixtures back to the shared one: a removal with its own checks and
   * preview (library.delete), not a restore. So it is never offered as a version, and library.edit.restore refuses it.
   */
  const creationReceipt = (file: SourceFile, stamp: string): boolean => {
    const definition = definitionMemberFile(file.folder, s.venue(), file.file);
    try {
      return readMigrationHistory(s.dataRoot, stamp, definition)?.files.get(definition)?.before === null;
    } catch {
      return false;
    }
  };
  type Plan = DefinitionReviewPlan;

  function requireArtworkAccess(ctx: CommandContext): void {
    if (!ANSWERING_ORIGINS.includes(ctx.origin)) throw new CommandError("forbidden", say(
      "Les images privées sont accessibles depuis l’interface, MCP ou la CLI.", "Private artwork is accessible through the UI, MCP or CLI.",
    ));
  }

  function imagesInDraft(draft: QxfDraft, ctx: CommandContext): GoboReference[] {
    const refs = new Set<string>();
    for (const channel of draft.channels) for (const cap of channel.capabilities) if (cap.image) refs.add(cap.image);
    return Array.from(refs, (reference) => imageStatus(reference, ctx, true));
  }

  function imageStatus(reference: string, ctx: CommandContext, allowDamaged = false): GoboReference {
    const asset = managedGoboKey(reference);
    if (!asset) return { reference, status: "missing" };
    requireArtworkAccess(ctx);
    try {
      if (artwork.get(asset)) return { reference, status: "available", asset };
    } catch (error) {
      if (!allowDamaged) throw error; // The open editor still permits a damaged image to be replaced.
    }
    return { reference, status: "missing", asset };
  }

  function checkLinkedImages(refs: ReadonlySet<string>): void {
    for (const reference of refs) {
      const asset = managedGoboKey(reference);
      if (!asset) throw new CommandError("invalid", say("Sélectionnez une image téléversée.", "Select an uploaded image."));
      if (!artwork.get(asset)) throw new CommandError("invalid", say(
        `Image de gobo absente : ${reference}.`, `Missing gobo artwork: ${reference}.`,
      ));
    }
  }

  /** The artwork a whole new file brings (a restore, an import): its bindings need artwork access when they change,
   * and the managed images it adds are named in the plan, bound by the token. */
  function incomingArtwork(currentText: string, bytes: Buffer, ctx: CommandContext) {
    const current = qxfArtworkBindings(currentText);
    const incoming = qxfArtworkBindings(decodeDefinition(bytes).text);
    if (artworkBindingsChanged(current, incoming)) requireArtworkAccess(ctx);
    const prior = new Set(current.values());
    const added = [...new Set(incoming.values())].filter((ref) => !prior.has(ref) && managedGoboKey(ref)).sort();
    const imageStates = () => added.map((ref) => imageStatus(ref, ctx));
    return { images: imageStates(), imageStates };
  }

  function openedVersion(source: QxfEditSource, read: DefinitionText | undefined): string {
    return digest(stableStringify([place(), source.kind === "library" ? source : source.kind, read && digest(read.bytes)]));
  }

  function open(source: QxfEditSource, refresh = true) {
    let file: SourceFile | undefined;
    let read: DefinitionText | undefined;
    if (source.kind === "library") {
      file = libraryFile(source.id, refresh);
      checkSize(statSync(file.path).size);
      read = readDefinitionText(file.path);
    } else if (source.kind === "import") {
      // Padded strings at the maximum encoded length can represent one or two extra bytes.
      checkSize(Buffer.byteLength(source.base64, "base64"));
      read = decodeDefinition(Buffer.from(source.base64, "base64"));
    }
    const version = openedVersion(source, read);
    return { read, origin: file, file: source.kind === "library" && source.action === "edit" ? file : undefined, version };
  }

  function auditionDefinition(source: QxfEditSource, version: string) {
    const opened = open(source, false);
    if (opened.version !== version) throw stale();
    const { read, origin } = opened;
    if (!origin || !read) return undefined;
    if (auditionSource?.version !== version || auditionSource.definition !== origin.def) {
      if (normalisedDefinition(parseQxf(read.text)) !== normalisedDefinition(origin.def)) throw stale();
      auditionSource = { version, definition: origin.def, ...readQxfAuditionSource(read.text) };
    }
    return auditionSource;
  }

  function checkPatchOnDisk(): void {
    const disk = new FolderStore(venue.store.root);
    const ordered = <T extends { id: string }>(items: T[]) => stableStringify(items.sort((a, b) => a.id.localeCompare(b.id)));
    if (ordered(disk.collection("fixtures", PatchedFixtureSchema).list()) !== ordered(venue.fixtures.list()) ||
        ordered(disk.collection("aliases", AliasSchema).list()) !== ordered(venue.aliases.list()) || disk.loadErrors.length) {
      throw new CommandError("failed", say("Le patch ou les alias sur disque diffèrent de ceux du serveur. Rechargez le lieu avant de modifier la définition.",
        "The patch or aliases on disk differ from the running venue. Reload it before editing the definition."), { stale: true });
    }
  }

  function checkShowVenue(show: string): void {
    const { venue: persisted } = settingsOn(s.dataRoot, show);
    const opened = s.venue();
    if (persisted !== opened) throw new Error(say(
      `Le show sur disque utilise le lieu « ${persisted} ». Le lieu ouvert est « ${opened} ».`,
      `The show on disk uses venue “${persisted}”. The open venue is “${opened}”.`,
    ));
  }

  /** The corrections tied to this definition, here and in the other venues using a shared file, carried over
   * when it is mechanical and named otherwise (decision of 2026-12-01). */
  function correctionsPlan(old: FixtureDefinition, def: FixtureDefinition, impactTarget: string, migrated: ReadonlyMap<string, Replacement<PatchedFixture>>,
    otherVenues: readonly (OtherVenueUse & VenueUsers)[], blockers: string[], legacy: { manufacturer: string; model: string } | undefined) {
    const reviews: CorrectionReview[] = [];
    const groups: CorrectionGroup[] = [];
    /** Venues holding settings tied to the file, whether the edit carries them, loses them or leaves them as they are. */
    const tied: string[] = [];
    const key = modelKeyOrUndefined(old.manufacturer, old.model);
    const legacyKey = legacy && modelKeyOrUndefined(legacy.manufacturer, legacy.model);
    const records = (found: (ModelOverrides | undefined)[]) => [...new Map(found.flatMap((m) => m ? [[m.id, m] as const] : [])).values()];
    const usesTarget = (manufacturer: string, model: string) => path.resolve(venue.definitionFileFor(manufacturer, model)?.path ?? "") === path.resolve(impactTarget);
    const visit = (where: { venue: string; name: string }, root: string, live: boolean,
      found: readonly ModelOverrides[], fixtures: readonly PatchedFixture[]) => {
      const review: CorrectionReview = { ...where, carried: [], lost: [] };
      const models: Replacement<ModelOverrides>[] = [];
      const patched: Replacement<PatchedFixture>[] = [];
      for (const model of found) {
        const { overrides, carried, lost } = carryCorrections(old, def, model.overrides);
        review.lost.push(...lost);
        // A carried setting, or a wheel key dropped so it cannot land on another slot, rewrites the record.
        if (stableStringify(overrides) !== stableStringify(model.overrides)) {
          models.push({ before: model, after: { ...model, overrides } });
          review.carried.push(...carried);
        }
      }
      for (const fixture of fixtures) {
        if (!fixture.overrides) continue;
        const { overrides, carried, lost } = carryCorrections(old, def, fixture.overrides);
        const named = (rows: string[]) => rows.map((row) => `${fixture.name} : ${row}`);
        review.lost.push(...named(lost));
        const changed = stableStringify(overrides) !== stableStringify(fixture.overrides);
        // A fixture of the open venue whose mode the report changes gets its settings in that same write.
        const migration = live ? migrated.get(fixture.id) : undefined;
        if (changed && migration) {
          migration.after = { ...migration.after, overrides };
          review.carried.push(...named(carried));
        } else if (changed) {
          patched.push({ before: fixture, after: { ...fixture, overrides } });
          review.carried.push(...named(carried));
        }
      }
      if (review.carried.length || review.lost.length) reviews.push(review);
      if (found.length || fixtures.some((fixture) => fixture.overrides)) tied.push(where.venue);
      if (models.length) groups.push({ dir: root + "/models", kind: "models", live, changes: models });
      if (patched.length) groups.push({ dir: root + "/fixtures", kind: "fixtures", live, changes: patched });
    };
    // The model records are found as the venue finds them: through aliases, then the legacy Latin-1 spelling.
    const users = venue.fixtures.list().filter((fixture) => usesTarget(fixture.manufacturer, fixture.model)).sort(byId);
    visit({ venue: s.venue(), name: say("ce lieu", "this venue") }, "venues/" + path.basename(venue.store.root), true,
      records([...users.map((fixture) => venue.modelRecord(fixture)), usesTarget(old.manufacturer, old.model) ? venue.modelRecord(old) : undefined]), users);
    for (const use of otherVenues) {
      const root = "venues/" + use.venue;
      const read = <T>(file: string, schema: z.ZodType<T>): T | undefined => {
        const full = path.join(s.dataRoot, root, file);
        if (!lstatSync(full, { throwIfNoEntry: false })) return undefined;
        try {
          return schema.parse(JSON.parse(readFileSync(full, "utf8")));
        } catch (error) {
          blockers.push(say(`Impossible de vérifier ${use.name} (${file} : ${unreadableWhy(error)}).`, `Cannot check ${use.name} (${file}: ${unreadableWhy(error)}).`));
          return undefined;
        }
      };
      const fixtures = use.ids.flatMap((id) => read(`fixtures/${id}.json`, PatchedFixtureSchema) ?? []);
      const model = (k: string | undefined) => k ? read(`models/${k}.json`, ModelOverridesSchema) : undefined;
      // As venue.modelRecord: the model the patched names resolve through that venue's aliases, then the
      // definition's names, then its legacy spelling.
      const resolve = (names: { manufacturer: string; model: string }) => model(modelKeyOrUndefined(names.manufacturer, names.model)) ?? model(key) ?? model(legacyKey);
      visit(use, root, false, records([...fixtures.map((fixture) => resolve(use.targets[fixture.id] ?? fixture)), resolve(use.definition ?? old)]), fixtures);
    }
    return { reviews, groups, tied };
  }

  function savePlan(file: SourceFile | undefined, current: DefinitionText | undefined, bytes: Buffer, options: ReviewOptions) {
    const read = decodeDefinition(bytes);
    const def = parseQxf(read.text);
    // « Copie pour ce lieu »: the shared file stays as it is; this venue's same-name copy receives the draft.
    const copyOf = options.copy && file?.folder === "shared" ? file : undefined;
    const copy = copyOf !== undefined;
    // A new draft, a private file or a copy lives in the venue folder; a shared file is written in place.
    const folder = copy ? "venue" : file?.folder ?? "venue";
    const dirs = dirsOf(venue);
    const dir = dirs[folder];
    const expected = folder === "shared" ? path.join(s.dataRoot, "fixtures") : path.join(venue.store.root, "fixture-definitions");
    if (!dir || path.resolve(dir) !== path.resolve(expected) || lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(folder === "shared" ? say("Dossier partagé de la bibliothèque indisponible.", "The shared library folder is unavailable.")
        : say("Dossier privé du lieu indisponible.", "The private venue folder is unavailable."));
    }
    const name = file?.file ?? freeFileName(dir, qxfFileName(def.manufacturer, def.model));
    const target = path.join(dir, name);
    if (file && !copy && (folderOf(dirs, file.path) !== folder || path.resolve(file.path) !== path.resolve(target) || !lstatSync(target).isFile())) {
      throw new Error(say("Fichier de la bibliothèque attendu.", "Expected a library file."));
    }
    // The fixtures that read the shared file now read the copy afterwards: the plan follows them.
    // A copy left by an interrupted confirmation, still identical to the shared bytes, is taken up again.
    const leftover = Boolean(copyOf && current && existsSync(target) && readFileSync(target).equals(current.bytes));
    const impactTarget = copyOf ? (leftover ? target : copyOf.path) : target;
    const existing = file && current;
    const unchanged = Boolean(existing?.bytes.equals(bytes)) && !copy;
    const old = existing ? parseQxf(existing.text) : undefined;
    const changedName = !old || fixtureNameKey(old) !== fixtureNameKey(def);
    const impact = fixtureEditImpact(s.runtime, impactTarget, old, def, read.encoding, options.modeMap);
    const { usedBy, blockers } = impact;
    if (options.copy && !copy) blockers.push(say("« Copie pour ce lieu » s’applique à une définition partagée.", "“Copy for this venue” applies to a shared definition."));
    if (copyOf) {
      if (options.everyone) blockers.push(say("Choisissez « Modifier pour tous » ou « Copie pour ce lieu », pas les deux.", "Choose “Edit for everyone” or “Copy for this venue”, not both."));
      if (changedName) blockers.push(say("La copie pour ce lieu garde le fabricant et le modèle.", "The copy for this venue keeps the manufacturer and model."));
      if (old && path.resolve(venue.definitionFileFor(old.manufacturer, old.model)?.path ?? "") !== path.resolve(impactTarget)) {
        blockers.push(say("Ce fichier partagé n’est plus la définition utilisée par ce lieu.", "This shared file is no longer the definition this venue uses."));
      }
      // Another file of that name is never overwritten.
      if (existsSync(target) && !leftover) {
        blockers.push(say(`Ce lieu a déjà un fichier ${name}.`, `This venue already has a file ${name}.`));
      }
    } else if (changedName) {
      if (isGenericDimmer(def.manufacturer, def.model) || aliasOf(venue.aliases, def.manufacturer, def.model) || venue.definitionFileFor(def.manufacturer, def.model)) {
        blockers.push(say("Ce modèle existe dans la bibliothèque. Choisissez un autre fabricant ou modèle pour la copie.", "This model already exists in the library. Choose another manufacturer or model for the copy."));
      }
      if (old) {
        const key = modelKeyOrUndefined(old.manufacturer, old.model);
        if ((key && venue.models.get(key)) || venue.aliases.list().some((a) => fixtureNameKey(a.to) === fixtureNameKey(old))) {
          blockers.push(say("Des corrections ou des alias du lieu utilisent encore l’ancien nom du modèle.", "Venue overrides or aliases still use the previous model name."));
        }
      }
    }
    const openShow = path.basename(s.runtime.store.root);
    const unreadable: { id: string; reason: string }[] = [];
    const failedShow = (id: string, reason: string) => {
      unreadable.push({ id, reason });
      blockers.push(say(`Impossible de vérifier le show « ${id} » (${reason}).`, `Cannot check show “${id}” (${reason}).`));
    };
    try {
      checkShowVenue(openShow);
    } catch (error) {
      failedShow(openShow, unreadableWhy(error));
    }
    const sharedShows = usedBy.length ? showsOnVenue(s.dataRoot, s.venue(), openShow, failedShow)
      .map(({ id, settings }) => ({ id, name: settings.name || id })).sort(byId) : [];
    // The report migrates the open venue only. Elsewhere a used mode must keep its channels; a patch that cannot be read blocks.
    const recordKeys = old ? [modelKeyOrUndefined(old.manufacturer, old.model), ...(() => { const names = current && legacyNamesOf(old, current.encoding); return names ? [modelKeyOrUndefined(names.manufacturer, names.model)] : []; })()].filter((k): k is string => k !== undefined) : [];
    const otherVenues = folder === "shared" ? otherVenuesUsing(s.dataRoot, s.venue(), target, { withIds: true, ...(old && { records: { keys: recordKeys, names: old } }), unreadable: (other, entry, reason) => {
      blockers.push(say(`Impossible de vérifier le patch du lieu « ${other} » (${entry} : ${reason}).`, `Cannot check the patch of venue “${other}” (${entry}: ${reason}).`));
    } }).map((use) => ({ ...use, touched: touchedModes(old, def, use.modes) })) : [];
    for (const use of otherVenues) {
      if (changedName) blockers.push(say(`${use.name} utilise ce modèle (${use.fixtures.join(", ")}). Conservez son fabricant et son modèle.`,
        `${use.name} uses this model (${use.fixtures.join(", ")}). Keep its manufacturer and model.`));
      const modes = movedModes(old, def, use.modes);
      if (modes.length) blockers.push(say(
        `${use.name} utilise ${modes.map((mode) => `« ${mode} »`).join(", ")}, dont les canaux changeraient. Le report DMX ne s’applique qu’au lieu ouvert : faites une copie pour ce lieu.`,
        `${use.name} uses ${modes.map((mode) => `“${mode}”`).join(", ")}, whose channels would change. The DMX report applies to the open venue only: make a copy for this venue.`,
      ));
    }
    const shows: DefinitionShow[] = [];
    if (impact.remaps.size) {
      for (const show of [{ id: openShow, name: s.runtime.settings.name || openShow }, ...sharedShows]) {
        try {
          const live = show.id === openShow ? s.runtime : undefined;
          if (live) checkMigrationVenue(live);
          shows.push(readMigrationShow(path.join(s.dataRoot, "shows", show.id), show, live));
        } catch (error) {
          failedShow(show.id, unreadableWhy(error));
        }
      }
    }
    const { writes, ...records } = definitionReferenceChanges(impact.remaps, impact.inverse, impact.writes, venue.canvases.list().sort(byId), shows);
    const corrections = old && !changedName ? correctionsPlan(old, def, impactTarget, new Map(writes.fixtures.map((row) => [row.before.id, row])), otherVenues, blockers,
      current && legacyNamesOf(old, current.encoding))
      : { reviews: [], groups: [], tied: [] };
    const here = records.shows.find((show) => show.id === openShow);
    const local = [...(here?.carried ?? []), ...records.canvases];
    const references = impact.fixtures.map(({ id }) => ({ fixture: id, carried: local.filter((row) => row.fixture === id) }));
    const addresses = new Map(impact.fixtures.map((f) => [f.id, f.address]));
    const beyondReferences = records.shows.flatMap((show) => show.carried.flatMap((row) => {
      const address = addresses.get(row.fixture);
      if (!address || row.to === undefined) return [];
      const from = address.from + row.from;
      const to = address.from + row.to;
      if (from > UNIVERSE_SLOTS || to <= UNIVERSE_SLOTS) return [];
      const fixtureName = venue.fixtures.get(row.fixture)?.name ?? row.fixture;
      const where = dmxSpan(address.universe, to, to);
      const message = say(
        `${show.name} — ${row.name}, ${fixtureName} : le canal « ${row.channel} » passerait de ${from} à ${where}, au-delà de 512.`,
        `${show.name} — ${row.name}, ${fixtureName}: channel “${row.channel}” would move from ${from} to ${where}, beyond 512.`,
      );
      return [{ show: show.id, ...row, universe: address.universe, addressBefore: from, addressAfter: to, message }];
    }));
    const lostChannels = records.shows.flatMap(show => show.carried.filter(row => row.fate === "lost"));
    const lostHeads = records.canvases.filter(row => row.fate === "lost");
    const unsupported = impact.irreversiblePatches.length > 0 || impact.aliasModes.length > 0 || records.irreversibleMoves.length > 0 ||
      lostHeads.some(row => !impact.remaps.get(row.fixture)?.canDropHead?.(row.from)) || lostChannels.some(row => row.why !== "absent");
    const hasLosses = unsupported || lostChannels.length > 0 || lostHeads.length > 0;
    const requiresLossConfirmation = !unsupported && hasLosses;
    const requiresForce = !unsupported && impact.overlaps.length > 0;
    const requiresShared = impact.fixtures.length > 0 && sharedShows.length > 0;
    for (const beyond of [...impact.beyond, ...beyondReferences]) blockers.push(beyond.message);
    for (const row of impact.irreversiblePatches) blockers.push(say(
      `${venue.fixtures.get(row.fixture)?.name ?? row.fixture} — un retour au QXF ne peut pas rétablir le patch original du mode « ${row.from} » après son passage à « ${row.to} ».`,
      `${venue.fixtures.get(row.fixture)?.name ?? row.fixture} — restoring the QXF cannot recover the original patch for mode “${row.from}” after changing to “${row.to}”.`,
    ));
    if (unsupported) blockers.push(say("L’historique ne peut pas garantir le retour de ce report ambigu ou de cette référence initiale inconnue.", "History cannot safely restore this ambiguous mapping or unknown original reference."));
    if (impact.remaps.size && !unsupported) {
      try {
        s.runtime.prepareDefinitionPlayback(impact.remaps, impact.inverse);
      } catch (error) {
        blockers.push(unreadableWhy(error));
      }
    }
    const canConfirm = blockers.length === 0;
    const migration: DefinitionMigrationReport = {
      fixtures: impact.fixtures, mappingRequired: impact.mappingRequired, modes: impact.modes, ...records,
      overlaps: impact.overlaps, beyond: impact.beyond, beyondReferences, irreversiblePatches: impact.irreversiblePatches, aliasModes: impact.aliasModes, hasLosses, canConfirm, requiresForce, requiresShared, requiresLossConfirmation, unreadable,
    };
    return { target, copy, writes, corrections: corrections.groups, remaps: impact.remaps, inverse: impact.inverse, relabelled: impact.relabelled, review: {
      id: libraryId(folder, name), file: name, folder, requiresEveryone: folder === "shared", copy,
      otherVenues: otherVenues.map(({ ids: _ids, targets: _targets, definition: _definition, ...use }) => use),
      corrections: corrections.reviews, venueSettings: corrections.tied, requiresCorrections: corrections.reviews.some(({ lost }) => lost.length > 0),
      manufacturer: def.manufacturer, model: def.model, usedBy, references, blockers, sharedShows, unchanged, migration,
    } };
  }

  type Check = DefinitionCheck;
  function finish(file: SourceFile | undefined, read: DefinitionText | undefined, bytes: Buffer, revision: string, check: Check, ctx: CommandContext, key: string | undefined, assertSource: () => void, images?: GoboReference[], receipt?: MigrationHistory): Plan {
    checkSize(bytes.length);
    venue.refreshDefinitions();
    const { target, copy, review: fixture, writes, corrections, remaps, inverse, relabelled } = savePlan(file, read, bytes, check);
    // A report, or corrections to carry over, publish the definition with them in one recoverable journal.
    // « Copie pour ce lieu » creates its file in the journal too: a crash leaves either no copy or the final one.
    // A receipt that carried venue corrections restores them in the journal too.
    const receiptCorrections = Boolean(receipt && [...receipt.files.keys()].some((member) => /^venues\/[^/]+\/(models|fixtures)\//.test(member)));
    const journal = remaps.size > 0 || corrections.length > 0 || copy || receiptCorrections;
    const verify = () => {
      assertSource();
      checkShowVenue(path.basename(s.runtime.store.root));
      if (file && read && !readDefinitionText(copy ? file.path : target).bytes.equals(read.bytes)) throw stale();
    };
    const prepare = () => {
      if (!file || !read) throw new Error(say("La migration exige une définition enregistrée.", "Migration requires a saved definition."));
      if (copy) mkdirSync(path.dirname(target), { recursive: true }); // the venue folder may hold no definition yet
      return prepareDefinitionMigration({ dataRoot: s.dataRoot, runtime: s.runtime, writes, corrections, remaps, inverse, allowLosses: fixture.migration.requiresLossConfirmation,
        at: new Date(s.now?.() ?? Date.now()), restore: receipt?.files,
        qxf: copy ? { target, before: existsSync(target) ? readFileSync(target) : null, after: bytes, replaces: file.path } : { target, before: read.bytes, after: bytes }, assertSource: () => {
          verify();
          for (const other of fixture.sharedShows) checkShowVenue(other.id);
        } });
    };
    let prepared: ReturnType<typeof prepare> | undefined;
    const exactHistory = receipt && [...receipt.files.values()].some(member => member.exact);
    // A receipt carrying only corrections is prepared from the preview too: the token binds the members it restores.
    if ((exactHistory || (receipt && remaps.size) || receiptCorrections || fixture.migration.requiresLossConfirmation) && fixture.migration.canConfirm) {
      try { prepared = prepare(); }
      catch (error) {
        fixture.blockers.push(unreadableWhy(error));
        fixture.migration.canConfirm = false;
      }
    }
    if (fixture.migration.canConfirm) {
      if (fixture.migration.requiresLossConfirmation && !check.confirmLosses) fixture.blockers.push(say("Confirmez les pertes de références DMX affichées.", "Confirm the listed DMX reference losses."));
      if (fixture.migration.requiresForce && !check.force) fixture.blockers.push(say("Confirmez le chevauchement DMX.", "Confirm the DMX overlap."));
      if (fixture.migration.requiresShared && !check.confirmShared) fixture.blockers.push(say("Confirmez la modification du lieu pour les shows qui le partagent.", "Confirm the venue edit for the shows sharing it."));
    }
    if (fixture.requiresEveryone && !check.everyone) fixture.blockers.push(say(
      "Cette définition est partagée. Choisissez « Modifier pour tous » ou « Copie pour ce lieu ».", "This definition is shared. Choose “Edit for everyone” or “Copy for this venue”.",
    ));
    if (fixture.requiresCorrections && !check.confirmCorrections) fixture.blockers.push(say(
      "Confirmez les réglages des lieux qui ne s’appliqueront plus.", "Confirm the venue settings that will no longer apply.",
    ));
    const receiptReview = prepared?.receiptReview ?? (receipt && { members: receipt.files.size, restored: [], remapped: [], kept: [] });
    const review = { ...fixture, ...(images?.length && { images }), ...(receiptReview && { receipt: receiptReview }) };
    const sourceVersion = digest(stableStringify([place(), target, read && digest(read.bytes)]));
    const reviewVersion = digest(stableStringify([sourceVersion, revision, digest(bytes), writes, corrections, review.migration, review.sharedShows, images, prepared?.sourceRevision]));
    const options = { modeMap: check.modeMap, force: review.migration.requiresForce && check.force, confirmLosses: review.migration.requiresLossConfirmation && check.confirmLosses,
      confirmShared: review.migration.requiresShared && check.confirmShared, everyone: review.requiresEveryone && check.everyone, copy,
      confirmCorrections: review.requiresCorrections && check.confirmCorrections };
    const payload = stableStringify(["library.edit/v2", ctx.origin, ctx.role, ctx.who, reviewVersion, options, review]);
    // The server and offline CLI sign with the installation credential. An embedded runtime without
    // authentication uses a content revision, like shared calibration; rights are checked on every invocation.
    const token = key ? createHmac("sha256", key).update(payload).digest("hex") : digest(payload);
    const plan: Plan = { ...review, sourceVersion, reviewVersion, token };
    if (check.dryRun) return plan;
    checkPatchOnDisk();
    if (review.blockers.length) throw new CommandError("failed", review.blockers.join("\n"), plan);
    if (check.token !== token) throw stale();
    if (review.unchanged) return plan;
    let previous: string | undefined;
    const history = file && historyOf(file);
    if (file && read && history && !journal) {
      if (!readDefinitionText(target).bytes.equals(read.bytes)) throw stale();
      previous = history.backup(historyFile(file), target, new Date(s.now?.() ?? Date.now()), read.bytes);
      if (!previous) throw new Error(say("Historique de la définition indisponible.", "The definition history is unavailable."));
    }
    try {
      if (journal) {
        previous = (prepared ?? prepare()).publish();
        // The receipt of a copy's creation is not a version to go back to (see creationReceipt): no undo is offered.
        return copy ? { ...plan, created: previous } : { ...plan, previous };
      }
      writeWhole(target, bytes, !file, verify);
    } catch (error) {
      if (file && previous && history && !history.quarantined) history.discardBackup(previous, historyFile(file));
      throw error;
    }
    try {
      venue.refreshDefinitions(true);
    } catch (error) {
      // No await separates publication, reloading the library and rollback.
      if (existsSync(target) && readFileSync(target).equals(bytes)) {
        if (file && read) writeWhole(target, read.bytes);
        else rmSync(target);
      }
      venue.refreshDefinitions(true);
      throw error;
    }
    // A renamed capability keeps every reference: only the values held at rest are read again.
    if (relabelled.length) s.runtime.prepareDefinitionPlayback(new Map(), new Map())();
    return { ...plan, previous };
  }

  reg.register({
    name: "library.edit.open", title: "Ouvrir une définition dans l’éditeur", titleEn: "Open a fixture definition for editing",
    description: "Open an empty draft, the exact base64 bytes of a QXF, or a library file, without writing anything. action edit opens a private or shared file in place; copy starts a new model from any file. Returns the draft, the file’s folder, how many other venues use a shared file (elsewhere), the availability of its artwork references, its source version and the file’s earlier versions (a shared file’s are common to every venue). Reading needs dashboards:view only; saving needs show:write.",
    right: "dashboards:view", readOnly: true, profiles: ["setup"], schema: z.object({ source: qxfSourceSchema }),
    run: ({ source }, ctx) => {
      const { file, read, version } = open(source);
      const draft = read ? readQxfDraft(read.text) : emptyQxfDraft();
      const elsewhere = file?.folder === "shared" ? otherVenuesUsing(s.dataRoot, s.venue(), file.path).length : undefined;
      return { draft, images: imagesInDraft(draft, ctx), version, ...(file && { folder: file.folder }), ...(elsewhere !== undefined && { elsewhere }), versions: file ? [
        ...historyOf(file).history(historyFile(file)),
        ...historyOf(file).history(migrationHistory(file)).filter(({ stamp }) => !creationReceipt(file, stamp)).map(entry => ({ ...entry, migration: true })),
      ].sort((a, b) => b.at.localeCompare(a.at) || b.stamp.localeCompare(a.stamp)) : [] };
    },
  });
  reg.register({
    name: "library.edit.fixtures", title: "Appareils du lieu utilisant cette définition", titleEn: "Venue fixtures using this definition",
    description: "List patched fixtures resolving this exact saved library file and their effective modes. Pass the returned version and selected fixture as correctionTarget to the venue wheel, heads and tracks commands.",
    right: "dashboards:view", readOnly: true, profiles: ["setup"], schema: z.object({ source: librarySourceSchema, version: z.string() }),
    run: ({ source, version }) => {
      const opened = open(source);
      if (!opened.origin || !opened.read || opened.version !== version) throw stale();
      checkCorrectionVenue(s.runtime);
      return { file: opened.origin.file, ...definitionCorrectionTargets(venue, opened.origin, opened.read.bytes) };
    },
  });
  reg.register({
    name: "library.edit.audition.preview", title: "Simuler un canal du brouillon", titleEn: "Simulate a draft channel",
    description: "Simulate one draft slot or range by its row IDs. Optionally compare with the currently patched fixture, the last rendered byte and its static rule limits. No live state is changed.",
    right: "show:write", readOnly: true, origins: ANSWERING_ORIGINS, profiles: ["setup"],
    schema: z.object({ source: qxfSourceSchema, version: z.string(), draft: qxfDraftSchema, ...auditionSelection.shape }),
    run: (a, ctx) => {
      if (a.fixture && !ctx.can("dashboards:view")) throw new CommandError("forbidden", say("Droit requis pour lire la sortie : dashboards:view.", "Reading output requires dashboards:view."));
      // The simulation must not adopt definitions changed on disk into the running show.
      return previewAudition(s, a, auditionDefinition(a.source, a.version));
    },
  });
  if (physicalAudition) registerPhysicalAudition(reg, s, physicalAudition, a => {
    checkPatchOnDisk();
    checkShowVenue(path.basename(s.runtime.store.root));
    // A newly dropped private model could shadow the reviewed file. Do not adopt it while testing.
    if (venue.prepareDefinitionRefresh(false)) throw stale();
    const definition = auditionDefinition(a.source, a.version);
    if (!definition) throw stale();
    return definition;
  });
  reg.register({
    name: "library.edit", title: "Enregistrer une définition", titleEn: "Save a fixture definition",
    description: "Preview the edited draft against its original bytes and patch. A shared file opened with action edit is written in place with everyone: true (« Modifier pour tous »): the preview names the other venues and their shows and fixtures, the modes the edit touches there, and blocks a used mode whose channels move elsewhere. With copy: true (« Copie pour ce lieu ») the draft goes to this venue's same-name copy, created only at confirmation. Venue settings tied to the definition are carried over when only labels change or a wheel range moves unambiguously; the others are listed and need confirmCorrections. Set a capability image to an uploaded reference, omit it to keep the original, or use null to remove it. Submit the reviewed draft, source, modeMap, confirmations and token to migrate mode and channel references, including reviewed stored losses, in all affected shows. A changed file keeps its previous version for library.edit.restore; a shared file's history is common to every venue.",
    right: "show:write", hints: "D", changes: ["definitions", "patch", "looks", "faders", "canvases", "motion"], profiles: ["setup"],
    schema: z.object({ source: qxfSourceSchema, version: z.string(), draft: qxfDraftSchema, ...definitionConfirmation }),
    dry: (a) => a.dryRun, eventArgs: ({ draft }) => ({ manufacturer: draft.manufacturer, model: draft.model }),
    run: async (a, ctx) => {
      const key = await s.definitionReviewKey?.();
      return withDefinitionLocks(venue.libraryDirs, a.dryRun, () => {
        const { file, read, version } = open(a.source);
        if (a.version !== version) throw stale();
        const { xml, linkedImages, associationsChanged } = prepareQxfDraft(read?.text, a.draft);
        if (associationsChanged || linkedImages.size || (!file && qxfArtworkBindings(xml).size)) requireArtworkAccess(ctx);
        checkLinkedImages(linkedImages);
        const bytes = encodeDefinition(xml, read?.encoding ?? "utf8");
        checkSize(bytes.length);
        if (draftValues(readQxfDraft(decodeDefinition(bytes).text)) !== draftValues(readQxfDraft(xml))) {
          throw new CommandError("invalid", say("La relecture du QXF ne retrouve pas tous les champs du brouillon.", "Reading the saved QXF did not recover every draft field."));
        }
        return finish(file, read, bytes, version, a, ctx, key, () => {
          if (open(a.source).version !== version) throw stale();
          checkLinkedImages(linkedImages);
        });
      });
    },
  });
  reg.register({
    name: "library.edit.restore", title: "Revenir à une version de la définition", titleEn: "Restore a fixture definition version",
    description: "Restore exact bytes from the file’s own version history (a shared file’s is common to every venue and needs everyone: true). A receipt written from another venue restores the definition bytes only, through the same plan and blocks. Pass the version from library.edit.open to keep the preview and restore bound to the version you saw. Preview with dryRun and submit the returned token. The patch checks and the backup of the version being replaced are the same as for library.edit.",
    right: "show:write", hints: "D", changes: ["definitions", "patch", "looks", "faders", "canvases", "motion"], profiles: ["setup"],
    schema: z.object({ id: z.string().min(1), previous: z.string().min(1), version: z.string().optional(), ...definitionConfirmation }), dry: (a) => a.dryRun,
    eventArgs: ({ id, previous }) => ({ id, previous }),
    run: async (a, ctx) => {
      const key = await s.definitionReviewKey?.();
      return withDefinitionLocks(venue.libraryDirs, a.dryRun, () => {
        const file = libraryFile(a.id);
        const read = readDefinitionText(file.path);
        if (a.version !== undefined && a.version !== openedVersion({ kind: "library", action: "edit", id: a.id }, read)) throw stale();
        if (a.copy) throw new CommandError("invalid", say("Une restauration se fait sur le fichier lui-même.", "A restore applies to the file itself."));
        const definition = definitionMemberFile(file.folder, s.venue(), file.file);
        const history = isMigrationStamp(a.previous) ? readMigrationHistory(s.dataRoot, a.previous, definition) : undefined;
        // A receipt of another venue migrated that venue's shows: only its definition bytes apply here.
        const receipt = history && (history.venue === undefined || history.venue === s.venue()) ? history : undefined;
        const store = historyOf(file);
        const bytes = isMigrationStamp(a.previous) ? history?.files.get(definition)?.before : store.readHistoryBytes(a.previous, historyFile(file));
        if (!bytes) throw new CommandError("invalid", say("Version inconnue pour cette définition.", "Unknown version of this definition."));
        const { images, imageStates } = incomingArtwork(read.text, bytes, ctx);
        const revision = stableStringify([a.id, a.previous, digest(read.bytes), history?.revision]);
        return finish(file, read, bytes, revision, a, ctx, key, () => {
          if ((history ? !history.isCurrent() : !store.readHistoryBytes(a.previous, historyFile(file))?.equals(bytes)) ||
              stableStringify(imageStates()) !== stableStringify(images)) throw stale();
        }, images, receipt);
      });
    },
  });

  /** « Remplacer » at import (decision of 2026-12-02): the library file the import targets, written through the same
   * plan, confirmations, carry-over, common history and token as an editor save. A definition nothing depends on is
   * replaced directly, its previous bytes kept as a version of its history. The caller holds the definition locks. */
  function replaceFile(target: string, bytes: Buffer, check: Check, ctx: CommandContext, key: string | undefined) {
    const folder = folderOf(dirsOf(venue), target);
    if (!folder) throw new Error(say("Fichier de la bibliothèque attendu.", "Expected a library file."));
    const id = libraryId(folder, path.basename(target));
    const file = libraryFile(id);
    checkSize(statSync(file.path).size);
    const read = readDefinitionText(file.path);
    const { images, imageStates } = incomingArtwork(read.text, bytes, ctx);
    const revision = stableStringify(["import", id, digest(read.bytes), digest(bytes)]);
    const assertSource = () => {
      if (path.resolve(libraryFile(id, false).path) !== path.resolve(file.path) || stableStringify(imageStates()) !== stableStringify(images)) throw stale();
    };
    const review = (chosen: Check) => finish(file, read, bytes, revision, chosen, ctx, key, assertSource, images);
    let plan = review({ ...check, dryRun: true });
    // in use: fixtures here or elsewhere, venue settings tied to the file (kept as they are too), or a copy asked for
    const inUse = check.copy || plan.usedBy.length > 0 || plan.otherVenues.length > 0 || plan.corrections.length > 0 || plan.venueSettings.length > 0;
    if (inUse && !check.dryRun && !check.token) {
      // a one-shot call (CLI, MCP) on a definition in use: the plan to review comes back, never a bare refusal
      throw new CommandError("failed", [say("Cette définition est utilisée : vérifiez l’aperçu (dryRun), puis confirmez avec son jeton.",
        "This definition is in use: review the preview (dryRun), then confirm with its token."), ...plan.blockers].join("\n"), { ...plan, inUse, previewRequired: true });
    }
    // Nothing reads it: no choice to make. The plan is still the editor's, for everyone when the file is shared.
    const options = inUse ? check : { ...check, everyone: plan.requiresEveryone };
    if (!inUse) plan = review({ ...options, dryRun: true });
    if (check.dryRun) return { ...plan, inUse };
    // A token always answers the plan of now: a fixture unpatched since, other bytes or another file make it stale.
    if (check.token !== undefined) return { ...review(options), inUse };
    // Only a direct replacement sent without a preview is bound here, in the same call.
    return { ...review({ ...options, token: plan.token }), inUse };
  }

  return { replaceFile };
}
