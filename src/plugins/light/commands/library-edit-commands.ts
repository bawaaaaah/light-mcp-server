/** Versioned definition drafts. Each write repeats the read-only plan before publishing an entire
 * private file. The proposal token binds that plan, its source bytes and the open show and venue. */
import { createHash, createHmac } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { MAX_DEFINITION_BYTES } from "../data/archive-fixtures.js";
import { FolderStore, stableStringify } from "../data/store.js";
import { showsOnVenue } from "../data/show-folders.js";
import { PatchedFixtureSchema } from "../venue/venue.js";
import { AliasSchema, aliasOf } from "../venue/aliases.js";
import { decodeDefinition, encodeDefinition, readDefinitionText } from "../venue/definition-files.js";
import { freeFileName, libraryId, parseLibraryId, writeWhole } from "../venue/library.js";
import { fixtureNameKey, isGenericDimmer } from "../venue/names.js";
import { modelKeyOrUndefined } from "../venue/overrides.js";
import { emptyQxfDraft, prepareQxfDraft, qxfDraftSchema, readQxfDraft, type QxfDraft } from "../venue/qxf-edit.js";
import { qxfFileName } from "../venue/qxf-export.js";
import { artworkBindingsChanged, parseQxf, qxfArtworkBindings } from "../venue/qxf-import.js";
import type { GoboImageStore } from "../venue/gobo-image-store.js";
import { managedGoboKey, type GoboReference } from "../venue/gobo-reference.js";
import { draftValues } from "../venue/qxf-roundtrip.js";
import type { LibraryServices } from "./library-commands.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { fixtureEditImpact } from "./library-edit-impact.js";
import { ANSWERING_ORIGINS, CommandError, type CommandContext, type CommandRegistry } from "./registry.js";

const sizeMessage = () => say("La définition dépasse la limite de 4 Mio des archives .lightshow.", "The definition exceeds the .lightshow archive limit of 4 MiB.");
function checkSize(bytes: number): void {
  if (bytes > MAX_DEFINITION_BYTES) throw new CommandError("invalid", sizeMessage(), { maxBytes: MAX_DEFINITION_BYTES });
}
const base64 = z.string().min(1).max(4 * Math.ceil(MAX_DEFINITION_BYTES / 3), { error: sizeMessage }).pipe(z.base64());
export const qxfSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("empty") }),
  z.object({ kind: z.literal("import"), base64 }),
  z.object({ kind: z.literal("library"), id: z.string().min(1), action: z.enum(["copy", "edit"]) }),
]);
export type QxfEditSource = z.infer<typeof qxfSourceSchema>;
type DefinitionText = ReturnType<typeof readDefinitionText>;
type SourceFile = { path: string; file: string; folder: "venue" | "shared" };
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const stale = () => new CommandError("failed", say("La source ou le plan a changé. Rouvrez la définition et vérifiez le plan.", "The source or plan changed. Reopen the definition and review the plan."), { stale: true });
const confirmation = { dryRun: z.boolean().default(false), token: z.string().optional() };
const historyFile = (name: string) => path.join("fixture-definitions", name);

export function registerLibraryEditCommands(reg: CommandRegistry, s: LibraryServices, libraryFile: (id: string) => SourceFile, artwork: GoboImageStore): void {
  const venue = s.runtime.venue;
  const place = () => [realpathSync(s.dataRoot), s.venue(), path.basename(s.runtime.store.root)];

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

  function open(source: QxfEditSource) {
    let file: SourceFile | undefined;
    let read: DefinitionText | undefined;
    if (source.kind === "library") {
      file = libraryFile(source.id);
      if (source.action === "edit" && file.folder !== "venue") {
        throw new CommandError("invalid", say("Le fichier partagé s’édite en copie privée.", "Edit a shared file as a private copy."));
      }
      checkSize(statSync(file.path).size);
      read = readDefinitionText(file.path);
    } else if (source.kind === "import") {
      // Padded strings at the maximum encoded length can represent one or two extra bytes.
      checkSize(Buffer.byteLength(source.base64, "base64"));
      read = decodeDefinition(Buffer.from(source.base64, "base64"));
    }
    const version = digest(stableStringify([place(), source.kind === "library" ? source : source.kind, read && digest(read.bytes)]));
    return { read, file: source.kind === "library" && source.action === "edit" ? file : undefined, version };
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

  function savePlan(file: SourceFile | undefined, current: DefinitionText | undefined, bytes: Buffer) {
    const read = decodeDefinition(bytes);
    const def = parseQxf(read.text);
    const dir = venue.libraryDirs[0];
    if (!dir || path.resolve(dir) !== path.resolve(venue.store.root, "fixture-definitions") || lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(say("Dossier privé du lieu indisponible.", "The private venue folder is unavailable."));
    }
    const name = file?.file ?? freeFileName(dir, qxfFileName(def.manufacturer, def.model));
    const target = path.join(dir, name);
    if (file && (file.folder !== "venue" || path.resolve(file.path) !== path.resolve(target) || !lstatSync(target).isFile())) {
      throw new Error(say("Fichier privé du lieu attendu.", "Expected a private file of this venue."));
    }
    const existing = file && current;
    const unchanged = Boolean(existing?.bytes.equals(bytes));
    const old = existing ? parseQxf(existing.text) : undefined;
    const changedName = !old || fixtureNameKey(old) !== fixtureNameKey(def);
    const { usedBy, references, blockers } = fixtureEditImpact(s.runtime, target, def, read.encoding);
    if (changedName) {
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
    const sharedShows = usedBy.length ? showsOnVenue(s.dataRoot, s.venue(), path.basename(s.runtime.store.root), (id) => {
      blockers.push(say(`Impossible de vérifier le lieu du show « ${id} ».`, `Cannot check the venue of show “${id}”.`));
    }).map(({ id, settings }) => ({ id, name: settings.name || id })) : [];
    return { target, review: { id: libraryId("venue", name), file: name, manufacturer: def.manufacturer, model: def.model, usedBy, references, blockers, sharedShows, unchanged } };
  }

  function finish(file: SourceFile | undefined, read: DefinitionText | undefined, bytes: Buffer, revision: string, check: { dryRun: boolean; token?: string }, ctx: CommandContext, key: string | undefined, assertSource: () => void, images?: GoboReference[]) {
    checkSize(bytes.length);
    venue.refreshDefinitions();
    const { target, review: fixture } = savePlan(file, read, bytes);
    const review = images?.length ? { ...fixture, images } : fixture;
    const payload = stableStringify(["library.edit/v1", place(), ctx.origin, ctx.role, ctx.who, revision, digest(bytes), review]);
    // The server and offline CLI sign with the installation credential. An embedded runtime without
    // authentication uses a content revision, like shared calibration; rights are checked on every invocation.
    const token = key ? createHmac("sha256", key).update(payload).digest("hex") : digest(payload);
    const plan = { ...review, token };
    if (check.dryRun) return plan;
    checkPatchOnDisk();
    if (review.blockers.length) throw new CommandError("failed", review.blockers.join("\n"), plan);
    if (check.token !== token) throw stale();
    if (review.unchanged) return plan;
    let previous: string | undefined;
    if (file && read) {
      if (!readDefinitionText(target).bytes.equals(read.bytes)) throw stale();
      previous = venue.store.backup(historyFile(file.file), target, new Date(s.now?.() ?? Date.now()), read.bytes);
      if (!previous) throw new Error(say("Historique du lieu indisponible.", "The venue history is unavailable."));
    }
    try {
      writeWhole(target, bytes, !file, () => {
        assertSource();
        if (file && read && !readDefinitionText(target).bytes.equals(read.bytes)) throw stale();
      });
    } catch (error) {
      if (file && previous) venue.store.discardBackup(previous, historyFile(file.file));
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
    return { ...plan, previous };
  }

  reg.register({
    name: "library.edit.open", title: "Ouvrir une définition dans l’éditeur", titleEn: "Open a fixture definition for editing",
    description: "Open an empty draft, the exact base64 bytes of a QXF, or a library file. Edit private files in place or copy any file. Returns the draft, the availability of its artwork references, its source version and the private file’s earlier versions.",
    right: "show:write", readOnly: true, profiles: ["setup"], schema: z.object({ source: qxfSourceSchema }),
    run: ({ source }, ctx) => {
      const { file, read, version } = open(source);
      const draft = read ? readQxfDraft(read.text) : emptyQxfDraft();
      return { draft, images: imagesInDraft(draft, ctx), version, versions: file ? venue.store.history(historyFile(file.file)) : [] };
    },
  });
  reg.register({
    name: "library.edit", title: "Enregistrer une définition privée", titleEn: "Save a private fixture definition",
    description: "Check the edited draft against its original bytes and patch. Set a capability image to an uploaded reference, or null to remove it. An omitted field keeps its source image. Use dryRun first, then submit the same draft, source, version and returned token. Used modes requiring remapping are blocked. A changed private file keeps its previous version for library.edit.restore.",
    right: "show:write", hints: "D", changes: ["definitions"], profiles: ["setup"],
    schema: z.object({ source: qxfSourceSchema, version: z.string(), draft: qxfDraftSchema, ...confirmation }),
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
    description: "Restore exact bytes from the private file’s own version history. Preview with dryRun and submit the returned token. The patch checks and the backup of the version being replaced are the same as for library.edit.",
    right: "show:write", hints: "D", changes: ["definitions"], profiles: ["setup"],
    schema: z.object({ id: z.string().min(1), previous: z.string().min(1), ...confirmation }), dry: (a) => a.dryRun,
    eventArgs: ({ id, previous }) => ({ id, previous }),
    run: async (a, ctx) => {
      const key = await s.definitionReviewKey?.();
      return withDefinitionLocks(venue.libraryDirs, a.dryRun, () => {
        if (parseLibraryId(a.id).folder !== "venue") throw new CommandError("invalid", say("Une version privée du lieu est requise.", "A private venue version is required."));
        const file = libraryFile(a.id);
        const read = readDefinitionText(file.path);
        const bytes = venue.store.readHistoryBytes(a.previous, historyFile(file.file));
        if (!bytes) throw new CommandError("invalid", say("Version inconnue pour cette définition.", "Unknown version of this definition."));
        const current = qxfArtworkBindings(read.text);
        const restored = qxfArtworkBindings(decodeDefinition(bytes).text);
        if (artworkBindingsChanged(current, restored)) requireArtworkAccess(ctx);
        const prior = new Set(current.values());
        const added = [...new Set(restored.values())].filter((ref) => !prior.has(ref) && managedGoboKey(ref)).sort();
        const imageStates = () => added.map((ref) => imageStatus(ref, ctx));
        const images = imageStates();
        const revision = stableStringify([a.id, a.previous, digest(read.bytes)]);
        return finish(file, read, bytes, revision, a, ctx, key, () => {
          if (!venue.store.readHistoryBytes(a.previous, historyFile(file.file))?.equals(bytes) ||
              stableStringify(imageStates()) !== stableStringify(images)) throw stale();
        }, images);
      });
    },
  });
}
