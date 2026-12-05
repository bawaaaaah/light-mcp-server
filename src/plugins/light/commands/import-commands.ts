/**
 * Import commands: QLC+ workspace → venue + show. Dry run by default (returns the proposal
 * report); `apply: true` writes it. Files are read from <dataRoot>/imports only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { CommandRegistry } from "./registry.js";
import type { ShowRuntime } from "../show/runtime.js";
import type { Collection, FolderStore } from "../data/store.js";
import { mappingInputKey, type Mapping, type MidiMapper } from "../midi/mapping.js";
import { parseQxw } from "../presets/qxw-import.js";
import { addDefinition } from "./library-commands.js";
import { boundedBase64, boundedXml, checkSize, definitionConfirmation, type ReplaceDefinition } from "./library-edit-commands.js";
import { declaredEncoding, encodeDefinition } from "../venue/definition-files.js";
import { exportDefinition } from "../venue/definition-export.js";
import { mergeImport } from "../presets/merge-import.js";

/** Fingerprints of what the last import wrote, per collection and id (re-import « mode hybride »). */
const ImportStateSchema = z.record(z.string(), z.record(z.string(), z.string()));
import { qxwToShow } from "../presets/qxw-to-show.js";
import { NoteRegistry, NoteRegistrySchema } from "../midi/note-registry.js";
import type { TempoClock } from "../timing/tempo.js";
import { rebuild } from "../presets/rebuild.js";
import { say } from "../../../core/lang.js";

export interface ImportServices {
  runtime: ShowRuntime;
  show: FolderStore;
  mappings: Collection<Mapping>;
  mapper: MidiMapper;
  tempo: TempoClock;
  importsDir: string;
  /** Where .qxf fixture definitions are kept (data/fixtures). */
  fixturesDir: string;
  /** « Remplacer » through the definition editor's plan (the library's `replaceFile`). */
  replaceDefinition: ReplaceDefinition;
  /** The key that signs the editor's review tokens (the server's installation credential). */
  definitionReviewKey?: () => string | Promise<string>;
}

/** A definition given as text: in the encoding its prolog declares (ISO-8859-1, Windows-1252), else UTF-8. */
const textBytes = (xml: string): Buffer => {
  const declared = declaredEncoding(xml.slice(0, 200));
  return declared ? encodeDefinition(xml, declared) : Buffer.from(xml, "utf8");
};

export function registerImportCommands(reg: CommandRegistry, s: ImportServices): void {
  reg.register({
    name: "fixture.definition.add",
    title: "Ajouter une définition de projecteur",
    titleEn: "Add a fixture definition",
    hints: "DI",
    changes: ["definitions", "patch", "looks", "faders", "canvases", "motion"],
    description:
      "Adds a QLC+ fixture definition (.qxf) to data/fixtures, the library every import and patch reads; checked before it is written. Give its text (xml) or, to keep it byte for byte (an ISO-8859-1 file), its bytes (base64): it is read as the library reads it and written as given. A file of the same name, or another file of the same model (manufacturer + model), with another content is refused (detail: exists, file, folder, sameModel) unless replace: true, which then targets the file the library uses for that model, where it lies (this venue's own folder or data/fixtures; sharedUnchanged: the shared file stays as it was for the other venues). A file holding another model that fixtures use — here or in another venue — is never overwritten. « Remplacer » is library.edit's save with these bytes (decision of 2026-12-02): the answer is its plan plus inUse. A definition in use (inUse: fixtures here, other venues, or venue settings tied to it) is previewed first with dryRun (fixtures and venues touched, DMX report, venue settings carried over or lost), a shared one needs everyone: true (« Modifier pour tous ») or copy: true (« Copie pour ce lieu »), and the confirmation sends back the same confirmations and the token. A definition nobody uses is replaced at once. Either way the replaced bytes become a version of the file's history (previous, for library.edit.restore; a shared file's is common to every venue). The same model already there, identical: nothing is written (unchanged).",
    right: "show:write",
    profiles: ["setup"],
    schema: z
      .object({
        name: z.string().min(1),
        xml: boundedXml.optional(),
        base64: boundedBase64.optional().describe("the file's bytes, for a file that is not UTF-8"),
        replace: z.boolean().default(false),
        ...definitionConfirmation,
      })
      .refine((a) => (a.xml === undefined) !== (a.base64 === undefined), { error: () => say("donner xml ou base64", "give xml or base64") }),
    dry: (a) => a.dryRun,
    eventArgs: ({ token: _token, ...args }) => args, // the review token is a confirmation, not something to journal
    // a file of that name, or another file of the same model, with another content: refused unless replace (T34, T40)
    // « Remplacer » is the definition editor's save (decision of 2026-12-02): one plan, one token, one history
    run: async ({ name, xml, base64, replace, ...check }, ctx) => {
      const bytes = base64 !== undefined ? Buffer.from(base64, "base64") : textBytes(xml!);
      checkSize(bytes.length);
      const key = replace || check.dryRun ? await s.definitionReviewKey?.() : undefined;
      const venue = s.runtime.venue;
      return addDefinition(venue, s.fixturesDir, name, bytes, {
        replace,
        dryRun: check.dryRun,
        bound: check.token !== undefined,
        elsewhere: { dataRoot: path.dirname(s.fixturesDir), venue: path.basename(venue.store.root) },
        replaceExisting: (target) => s.replaceDefinition(target, bytes, check, ctx, key),
      });
    },
  });
  reg.register({
    name: "fixture.definition.export",
    title: "Exporter une définition de projecteur",
    titleEn: "Export a fixture definition",
    description:
      "A fixture definition of the library as a QLC+ .qxf file, to use in QLC+ or on another machine: by its model (manufacturer + model, as venue.library lists them) or by a patched fixture's (fixture), not both. Returns file (the name QLC+ gives it, Manufacturer-Model.qxf), source (the library file), xml (the file's text; when its bytes are not valid UTF-8, read as Latin-1, and base64 holds the bytes to save). Without corrections, the library file byte for byte. corrections: true writes this venue's corrections where a .qxf has a place for them (a wheel slot's real colour, the heads deduced from the channel names as <Head>; applied lists only what the file, read again, really carries) — the model's, or with fixture its own over its model's — and lists in notExported what QLC+ cannot hold (fadeable tracks, a halo that follows or stays dark, slots never chosen or answering other colours, the wheel's change, a fixture's inversions).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({
      fixture: z.string().optional().describe("a patched fixture: its model's definition (and its own corrections)"),
      manufacturer: z.string().optional(),
      model: z.string().optional(),
      corrections: z.boolean().default(false).describe("write this venue's corrections into the file where QLC+ has a place for them"),
    })
      .refine((a) => a.fixture === undefined || (a.manufacturer === undefined && a.model === undefined), { error: () => say("donner fixture, ou manufacturer et model, pas les deux", "give fixture, or manufacturer and model, not both") }),
    run: (args) => exportDefinition(s.runtime.venue, args),
  });
  reg.register({
    name: "import.qxw",
    title: "Importer un workspace QLC+",
    titleEn: "Import a QLC+ workspace",
    hints: "DI",
    changes: ["show"],
    description:
      "Converts a QLC+ workspace (.qxw) into the venue (patch, canvas) and the show (looks with exact steps tagged with the recognised technique, exclusive groups, masters, MIDI mappings with the same notes). Dry run unless apply is true. Give `file` (name inside data/imports) or `xml`.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({
      file: z.string().optional(),
      xml: z.string().optional(),
      apply: z.boolean().default(false),
      replace: z.boolean().default(false),
      /** Apply even though the workspace is not the one this show was imported from. */
      force: z.boolean().default(false),
    }),
    run: ({ file, xml, apply, replace, force }) => {
      let text = xml;
      if (!text) {
        if (!file) throw new Error(say("donner file ou xml", "give file or xml"));
        const resolved = path.resolve(s.importsDir, file);
        if (!resolved.startsWith(path.resolve(s.importsDir) + path.sep)) throw new Error(say("fichier hors du dossier imports", "file outside the imports folder"));
        text = readFileSync(resolved, "utf8");
      }
      const ws = parseQxw(text);
      s.runtime.venue.refreshDefinitions();
      const p = qxwToShow(ws, s.runtime.venue.definitionsThroughAliases()); // a merged model the workspace cites finds its target (T20b)
      const state = s.show.readManifest("import-state.json", ImportStateSchema, {});
      // An imported mapping never takes a MIDI input that one of the user's own mappings answers:
      // theirs wins, the imported one is left out and reported (before and after applying).
      const importedIds = state.mappings ?? {};
      const taken = new Map(s.mappings.list().filter((m) => !(m.id in importedIds)).map((m) => [mappingInputKey(m), m.id]));
      const ownerOf = (m: { id: string; input: Mapping["input"] }) => {
        const owner = taken.get(mappingInputKey(m));
        return owner && owner !== m.id ? owner : undefined;
      };
      const conflicts = p.mappings.filter((m) => ownerOf(m)).map((m) => say(`mapping « ${m.label || m.id} » non importé : son entrée MIDI est déjà celle de ${ownerOf(m)}`, `mapping “${m.label || m.id}” not imported: its MIDI input is already ${ownerOf(m)}'s`));
      const freeMappings = p.mappings.filter((m) => !ownerOf(m));
      // Another workspace merged into this show would replace its canvases and looks of the same
      // name (a 101-cell canvas once became a 4-cell one): it belongs in a show of its own.
      const knownFixtures = Object.keys(state.fixtures ?? {});
      const shared = p.fixtures.filter((f) => knownFixtures.includes(f.id)).length;
      const otherWorkspace =
        knownFixtures.length > 0 && shared < Math.min(knownFixtures.length, p.fixtures.length) / 2
          ? say(`ce workspace n'est pas celui de ce show (${shared} projecteur(s) en commun sur ${p.fixtures.length}) : ses canevas et looks de même nom remplaceraient ceux du show. L'importer dans un autre show, ou forcer (force).`, `this workspace is not this show's (${shared} fixture(s) in common out of ${p.fixtures.length}): its canvases and looks of the same name would replace the show's. Import it into another show, or force it (force).`)
          : undefined;
      const leftOut = new Set(p.mappings.filter((m) => ownerOf(m)).map((m) => mappingInputKey(m)));
      const summary = {
        qlcVersion: ws.qlcVersion,
        report: p.report,
        otherWorkspace,
        conflicts,
        counts: { fixtures: p.fixtures.length, cells: p.canvas?.cells ?? 0, looks: p.looks.length, groups: p.groups.length, mappings: p.mappings.length },
        looks: p.looks.map((l) => ({ id: l.id, name: l.name, tags: l.tags, timing: l.timing })),
      };
      if (!apply) return { applied: false, ...summary };
      if (otherWorkspace && !force) throw new Error(otherWorkspace);
      const venue = s.runtime.venue;
      // « mode hybride »: untouched objects are updated, hand edits kept, live state always kept
      const merge = <T extends { id: string } & Record<string, unknown>>(name: string, raw: T[], col: { get(id: string): T | undefined; put(v: unknown): T; parse(v: unknown): T }) => {
        const incoming = raw.map((x) => col.parse(x)); // same defaults as what is stored, so fingerprints compare
        const m = mergeImport(name, incoming, (id) => col.get(id), state[name] ?? {}, replace);
        for (const item of m.write) col.put(item);
        state[name] = { ...(state[name] ?? {}), ...m.fingerprints };
        return { added: m.added.length, updated: m.updated.length, unchanged: m.unchanged.length, kept: m.kept, toCheck: m.toCheck };
      };
      const merged = {
        fixtures: merge("fixtures", p.fixtures, venue.fixtures),
        canvases: merge("canvases", [...(p.canvas ? [p.canvas] : []), ...p.matrixCanvases], venue.canvases),
        looks: merge("looks", p.looks, s.runtime.looks),
        groups: merge("groups", p.groups, s.runtime.groups),
        faders: merge("faders", p.faders, s.runtime.faders),
        mappings: merge("mappings", freeMappings, s.mappings),
      };
      s.show.writeManifest("import-state.json", state);
      s.mapper.setMappings(s.mappings.list());
      const registry = new NoteRegistry(s.show.readManifest("notes-registry.json", NoteRegistrySchema, NoteRegistrySchema.parse({})));
      if (!registry.data.bands.some((b) => b.id === "import")) registry.data.bands.push({ id: "import", from: 0, to: 127, channel: 1 });
      const collisions: string[] = [];
      for (const n of p.pinnedNotes.filter((x) => !leftOut.has(mappingInputKey({ input: { type: "note", channel: x.channel, number: x.note } })))) {
        try {
          if (n.channel === 1) registry.pin(n.action, "import", n.note);
        } catch (err) {
          collisions.push((err as Error).message);
        }
      }
      s.show.writeManifest("notes-registry.json", registry.data);
      if (p.tempoFromMidiClock) s.tempo.setSource("midi");
      return { applied: true, ...summary, merged, collisions };
    },
  });

  reg.register({
    name: "look.rebuild",
    title: "Reconstruire en technique",
    titleEn: "Rebuild as a technique",
    hints: "I",
    changes: ["looks"],
    description:
      "Rebuilds imported looks (exact steps) into editable parametric techniques (plat, damier, palette, creux, masques) when the recognised technique allows it and the re-rendered result matches the original (fidelity ≥ minFidelity). Looks with a path or raw channels synced to exact colour steps are skipped with a reason. Dry run unless save is true; the previous version is kept in the backups.",
    right: "show:write",
    profiles: ["design"],
    schema: z.object({ id: z.string().optional(), minFidelity: z.number().min(0).max(1).default(0.9), save: z.boolean().default(false) }),
    run: ({ id, minFidelity, save }) => {
      const looks = s.runtime.looks.list().filter((l) => l.technique.kind === "pas" && (!id || l.id === id));
      const results = looks.map((l) => {
        const recognised = (l.tags.find((t) => t.startsWith("technique:")) ?? "").slice("technique:".length);
        if (l.move?.at?.path?.syncColorSteps || l.channels?.syncColorSteps) return {
          id: l.id,
          name: l.name,
          recognised,
          fidelity: 0,
          mirror: false,
          accepted: false,
          reason: say(
            "le parcours ou les canaux bruts sont synchronisés sur les pas exacts de ce look",
            "the path or raw channels are synced to this look’s exact colour steps",
          ),
        };
        const steps = (l.technique as { steps: string[][] }).steps;
        const a = rebuild(steps, recognised, false);
        const b = rebuild(steps, recognised, true);
        const best = b.fidelity > a.fidelity ? { ...b, mirror: true } : { ...a, mirror: false };
        const accepted = Boolean(best.technique) && best.fidelity >= minFidelity;
        if (accepted && save) s.runtime.looks.put({ ...l, technique: best.technique!, mirror: best.mirror, tags: [...l.tags.filter((t) => t !== "reconstruit"), "reconstruit"] });
        return { id: l.id, name: l.name, recognised, fidelity: Math.round(best.fidelity * 100) / 100, mirror: best.mirror, accepted, reason: best.reason, technique: best.technique?.kind };
      });
      return { saved: save, rebuilt: results.filter((r) => r.accepted).length, total: results.length, results };
    },
  });
}
