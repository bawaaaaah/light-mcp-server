/**
 * Show files, as in a classic lighting console (docs/specs/data-cli-sdk.md, « Shows et sauvegardes »):
 * list, create (empty or as a copy), open, rename, delete (to the backups), reset, and `.lightshow`
 * backups kept on the server. A show is a folder under <dataRoot>/shows and plays on the venue its
 * show.json names; everything is saved as it changes, so « Enregistrer sous » is a copy.
 */
import { assertStandbyIfRequired } from "./standby-guard.js";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withArchivePacker, readArchive, type ArchiveManifest, type RestorePreview, type RestoreResult } from "../data/archive.js";
import { definitionDirsFor, FixturePolicySchema, type FixturePolicy } from "../data/archive-fixtures.js";
import { FolderStore, ID_RE, slugify } from "../data/store.js";
import { settingsOn, showsOnVenue, type ShowSettings } from "../data/show-folders.js";
import { moveToDeleted } from "../data/move-to-deleted.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { PatchedFixtureSchema, type PatchedFixture } from "../venue/venue.js";
import type { HeadFlips } from "../show/motion-lock.js";
import { pairFixtures, placementChange } from "../venue/positions-import.js";
import { autoBackupDue, autoBackupsOf, autoBackupsToPrune, autoBackupTime, historyToPrune } from "../data/retention.js";
import { realDirectory, realFile } from "../data/real-directory.js";
import { CommandError, type CommandRegistry } from "./registry.js";
import { say } from "../../../core/lang.js";

export interface FileServices {
  dataRoot: string;
  current(): { show: string; venue: string };
  /** Switches the running show (and its venue). */
  open(id: string, beforeStagedActivation?: () => void): Promise<void>;
  /** Whether the output is on standby (nothing goes out): read for `requireStandby` just before a copy is activated. */
  standby?: () => boolean;
  /** Throws, naming the file, when a venue's folder holds one that would stop it from opening. */
  checkVenue?(venue: string): void;
  /** Writes pending live values, so a copy or an archive has them. */
  flush(): void;
  /** Re-reads the current show and venue from disk (after a reset or a restore). */
  reload(): void;
  /** Replaces the current show (and venue) with an archive's content, after a backup copy, and merges its fixture definitions as `fixtures` says. */
  /** `keepMachine`: intentions of the archive (ids) whose twin of this machine is kept instead (T15b). */
  restore(bytes: Uint8Array, fixtures: FixturePolicy, keepMachine?: string[]): RestoreResult;
  /** What restore would change; nothing is written. */
  preview(bytes: Uint8Array, fixtures: FixturePolicy): RestorePreview;
  /** Imports a QLC+ workspace (.qxw text) into the open show. */
  importQxw(xml: string): Promise<unknown>;
  /** Files the open show uses from this machine, packed as its own (its personal intentions, T15). */
  showExtra?(): Record<string, string>;
  /** Whether new pan/tilt inversions or swap would move this hard-frozen moving head (T26, « Figer les lyres »). */
  flipsMoveFrozen?(fixture: string, before: HeadFlips, after: HeadFlips): boolean;
}

/** Local date and time for file names, as the user reads them: 2026-10-15_23-01-52. */
const stamp = (d = new Date()): string => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
};
const BACKUP_RE = /^[\w.-]+\.lightshow$/;

/**
 * The shows that play on a venue, but `except` (data/show-folders.ts): a show.json that cannot be
 * read is an error naming the show, where a write depends on it.
 */
export function showsOnVenueOrThrow(dataRoot: string, venueId: string, except?: string): { id: string; settings: ShowSettings }[] {
  return showsOnVenue(dataRoot, venueId, except, (id, why) => {
    throw new CommandError("invalid", say(`les réglages du show « ${id} » sont illisibles (show.json) : ${why}`, `the settings of show “${id}” cannot be read (show.json): ${why}`));
  });
}

/**
 * The other shows playing on the open show's venue, by name: they lose what is deleted from it. Given
 * to the show commands (venue.fixture.delete) as a function, rather than invoked by command name.
 */
export function sharedWith(s: Pick<FileServices, "dataRoot" | "current">): string[] {
  const { show, venue } = s.current();
  return showsOnVenueOrThrow(s.dataRoot, venue, show).map(({ id, settings }) => settings.name || id);
}

/** Packs the current show and venue into <backups>/<show>-<date>[-label].lightshow. */
export function writeBackup(s: FileServices, label?: string, now = new Date()): string {
  return withBackupWriter(s, now, save => save(label));
}

function withBackupWriter<T>(s: FileServices, now: Date, work: (save: (label: string | undefined) => string) => T): T {
  const { show, venue } = s.current();
  return withArchivePacker(definitionDirsFor(s.dataRoot, venue), pack => work(label => {
    s.flush();
    // backups/ itself is checked: a link there must not take an archive into another folder
    const backupsDir = realDirectory(s.dataRoot, ["backups"], true)!;
    const base = `${show}-${stamp(now)}${label ? `-${slugify(label)}` : ""}`;
    const bytes = pack({ dataRoot: s.dataRoot, show: { id: show, dir: path.join(s.dataRoot, "shows", show), extra: s.showExtra?.() }, venue: { id: venue, dir: path.join(s.dataRoot, "venues", venue) } });
    // never over another backup made in the same second: the next free number, the file created only if absent
    for (let i = 1; ; i++) {
      const name = `${base}${i > 1 ? `-${i}` : ""}.lightshow`;
      try {
        writeFileSync(path.join(backupsDir, name), bytes, { flag: "wx" });
        return name;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }));
}

/**
 * The day's automatic backup of the open show when it is due, then the pruning of old automatic
 * backups and of old object history (rules in data/retention.ts). Returns the file written, if any.
 */
export function runAutoBackup(s: FileServices, changedSince: boolean, now = new Date()): string | undefined {
  return withBackupWriter(s, now, save => {
    // backups/ itself is checked before it is listed or pruned: a link there leads nowhere this server owns
    const backupsDir = realDirectory(s.dataRoot, ["backups"], true)!;
    const { show } = s.current();
    const files = readdirSync(backupsDir);
    const last = autoBackupsOf(files, show)[0];
    const written = autoBackupDue(now, last ? autoBackupTime(last, show) : undefined, changedSince) ? save("auto") : undefined;
    for (const f of autoBackupsToPrune(written ? [...files, written] : files, show)) rmSync(path.join(backupsDir, f), { force: true });
    // A store reached through a symbolic link is never pruned: the link could lead to any folder.
    const real = (parts: string[]) => { try { return realDirectory(s.dataRoot, parts); } catch { return undefined; } };
    const prune = (dir: string) => {
      for (const entry of historyToPrune(readdirSync(dir), now)) {
        if (lstatSync(path.join(dir, entry)).isDirectory()) rmSync(path.join(dir, entry), { recursive: true, force: true });
      }
    };
    // the copies of shows, venues and the personal intentions library (backups/private/library)
    for (const kind of ["shows", "venues", "private"]) {
      const root = real(["backups", kind]);
      if (!root) continue;
      for (const store of readdirSync(root)) {
        const dir = real(["backups", kind, store]);
        if (dir) prune(dir);
      }
    }
    // the common history of shared definitions (one store for every venue), by the same rule
    const shared = real(["backups", "shared-definitions"]);
    if (shared) prune(shared);
    return written;
  });
}

export interface VenueDetachment {
  show: string;
  venue: string;
  from?: string;
  detached: boolean;
  sharedWith: string[];
}

export type CopyOpenVenue = (prepare: (root: string) => void, beforeActivation: () => void) => Promise<VenueDetachment>;

export function registerFileCommands(reg: CommandRegistry, s: FileServices): CopyOpenVenue {
  const showsDir = path.join(s.dataRoot, "shows");
  const sharedDefinitions = [path.join(s.dataRoot, "fixtures")];
  const venuesDir = path.join(s.dataRoot, "venues");
  const backupsDir = path.join(s.dataRoot, "backups");
  const showDir = (id: string) => path.join(showsDir, id);
  const copyVenue = (from: string, to: string) => {
    const source = path.join(venuesDir, from);
    const target = path.join(venuesDir, to);
    if (existsSync(source)) cpSync(source, target, { recursive: true, filter: file => !path.basename(file).startsWith(".definition-write-") });
    else mkdirSync(target, { recursive: true });
  };
  const settingsOf = (id: string) => settingsOn(s.dataRoot, id);
  const writeSettings = (id: string, patch: Record<string, unknown>) => {
    mkdirSync(showDir(id), { recursive: true });
    new FolderStore(showDir(id)).writeManifest("show.json", { ...settingsOf(id), ...patch });
  };
  /**
   * The object history of a show or venue that is gone moves away from its id (never destroyed): a new one of
   * that id starts with none. `entry`: the name it is kept under, in backups/<bin>.
   */
  const setAsideHistory = (kind: "shows" | "venues", id: string, entry: string) => {
    const history = path.join(backupsDir, kind, id);
    const bin = kind === "shows" ? "deleted-history" : "deleted-venue-history";
    if (lstatSync(history, { throwIfNoEntry: false })) moveToDeleted(history, path.join(backupsDir, bin), entry);
  };
  /**
   * The automatic backups of a show that is gone stop being automatic (`-auto-kept`): the rotation of a new show
   * of the same id, which finds them under its name, never removes them.
   */
  const keepAutoBackups = (id: string) => {
    if (!lstatSync(backupsDir, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const file of autoBackupsOf(readdirSync(backupsDir), id)) {
      const base = file.replace(/\.lightshow$/, "-kept");
      let name = `${base}.lightshow`;
      for (let i = 2; existsSync(path.join(backupsDir, name)); i++) name = `${base}-${i}.lightshow`;
      renameSync(path.join(backupsDir, file), path.join(backupsDir, name));
    }
  };
  /** What a show of this id left behind, moved out of the way of a new one (and of a deletion). */
  const setAsideShow = (id: string, entry: string) => {
    setAsideHistory("shows", id, entry);
    keepAutoBackups(id);
  };
  /** A free id for a new venue, clear of the history a venue of that id left. */
  const newVenueId = (base: string) => {
    const id = freeId(base, venuesDir);
    setAsideHistory("venues", id, `${stamp()}-${id}`);
    return id;
  };
  /** Removes a venue's JSON (patch, canvases, zones, rules); its other files, its own definitions (.qxf) first, stay: a backup holds JSON only. */
  const emptyVenue = (root: string) => {
    mkdirSync(root, { recursive: true });
    for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (name.endsWith(".json") && statSync(path.join(root, name)).isFile()) rmSync(path.join(root, name));
    }
  };
  const known = (id: string) => {
    if (!ID_RE.test(id) || !existsSync(showDir(id))) throw new Error(say(`show inconnu : ${id}`, `unknown show: ${id}`));
  };
  const freeId = (base: string, dir: string) => {
    let id = slugify(base);
    for (let i = 2; existsSync(path.join(dir, id)); i++) id = `${slugify(base).slice(0, 60)}-${i}`;
    return id;
  };
  const backup = (label?: string): string => writeBackup(s, label);
  const backupFile = (file: string) => {
    const full = backupPath(s.dataRoot, file);
    if (!full) throw new Error(say(`sauvegarde inconnue : ${file}`, `unknown backup: ${file}`));
    return full;
  };

  const preparingVenues = new Set<string>();
  const requirePublishedVenue = (id: string) => {
    if (preparingVenues.has(id)) throw new CommandError("failed", say(
      "Une copie de ce lieu est en cours. Réessayez.",
      "A copy of this venue is in progress. Try again.",
    ));
  };
  /** Venue folders, and the shows that play on each. */
  /** A venue is a folder (a link to one counts), as venue.list shows them; a plain file or a broken link is not one. */
  const isVenueDir = (id: string) => {
    try {
      return statSync(path.join(venuesDir, id)).isDirectory();
    } catch {
      return false;
    }
  };
  const venueIds = () => (existsSync(venuesDir) ? readdirSync(venuesDir)
    .filter((id) => ID_RE.test(id) && !preparingVenues.has(id) && isVenueDir(id)) : []);
  const showsOn = (venueId: string, except?: string) => showsOnVenueOrThrow(s.dataRoot, venueId, except).map((x) => x.id);
  const knownVenue = (id: string) => {
    requirePublishedVenue(id);
    if (!ID_RE.test(id) || !isVenueDir(id)) throw new Error(say(`lieu inconnu : ${id}`, `unknown venue: ${id}`));
  };
  /** The venue a show.json names, refused when it is not an id (a hand-edited or restored file must not reach outside data/venues). */
  const venueOf = (showId: string) => {
    const v = settingsOf(showId).venue;
    if (!ID_RE.test(v)) throw new Error(say(`lieu invalide dans le show ${showId} : ${v}`, `invalid venue in show ${showId}: ${v}`));
    return v;
  };
  /** A venue's patch as on disk; files that do not read as a fixture are skipped, and named in `unreadable` when given. */
  const fixturesOfVenue = (id: string, unreadable?: string[]): PatchedFixture[] => {
    const dir = path.join(venuesDir, id, "fixtures");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        let parsed;
        try {
          parsed = PatchedFixtureSchema.safeParse(JSON.parse(readFileSync(path.join(dir, f), "utf8")));
        } catch {
          parsed = undefined;
        }
        if (parsed?.success) return [parsed.data];
        unreadable?.push(f);
        return [];
      });
  };
  /** Points a show at a venue; the open show is reopened on it. */
  const attach = async (showId: string, venueId: string, beforeStagedActivation?: () => void) => {
    s.flush();
    writeSettings(showId, { venue: venueId });
    if (showId === s.current().show) await s.open(showId, beforeStagedActivation);
  };

  reg.register({
    name: "show.list",
    title: "Shows",
    titleEn: "Shows",
    description: "The shows on this machine (folders under data/shows): id, name, venue, last change, and which one is open.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => {
      if (!existsSync(showsDir)) return [];
      return readdirSync(showsDir)
        .filter((id) => ID_RE.test(id) && statSync(showDir(id)).isDirectory())
        .map((id) => {
          const settings = settingsOf(id);
          const changed = Math.max(...[showDir(id), ...readdirSync(showDir(id)).map((f) => path.join(showDir(id), f))].map((f) => statSync(f).mtimeMs));
          return { id, name: settings.name, venue: settings.venue, active: id === s.current().show, changedAt: new Date(changed).toISOString() };
        })
        .sort((a, b) => a.name.localeCompare(b.name, "fr"));
    },
  });

  reg.register({
    name: "show.create",
    title: "Nouveau show",
    titleEn: "New show",
    hints: "",
    changes: ["show", "shows"],
    description:
      "Creates a show, empty, as a copy of another (`from`, « Enregistrer sous » / « Dupliquer »), or from a QLC+ workspace (`qxw`, its text: imported into the new show), and opens it unless open is false. Venue: `current` plays on the open show's venue (same patch), `copy` copies that venue for this show, `new` starts an empty one (the right choice for another QLC+ workspace).",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({
      name: z.string().min(1),
      from: z.string().optional(),
      venue: z.enum(["current", "copy", "new"]).default("current"),
      open: z.boolean().default(true),
      qxw: z.string().optional(),
    }),
    run: ({ name, from, venue, open, qxw }) => withDefinitionLocks(sharedDefinitions, !from && venue !== "copy", async () => {
      if (qxw && (from || !open)) throw new Error(say("un workspace QLC+ s'importe dans un show neuf, ouvert aussitôt", "a QLC+ workspace is imported into a new show, opened at once"));
      if (from) known(from);
      const baseVenue = from ? venueOf(from) : s.current().venue;
      if (venue !== "new") requirePublishedVenue(baseVenue);
      s.flush();
      const id = freeId(name, showsDir);
      setAsideShow(id, `${stamp()}-${id}`); // left by a show of this id deleted before
      if (from) cpSync(showDir(from), showDir(id), { recursive: true });
      else mkdirSync(showDir(id), { recursive: true });
      let venueId = baseVenue;
      if (venue !== "current") {
        venueId = newVenueId(id);
        if (venue === "copy") copyVenue(baseVenue, venueId);
        else mkdirSync(path.join(venuesDir, venueId), { recursive: true });
      }
      // an empty venue has none of the copied show's fixtures: its absent list would darken fixtures patched later under the same ids, and its rest positions would apply to them
      writeSettings(id, { name, venue: venueId, ...(venue === "new" ? { absentFixtures: [], restPositions: {} } : {}) });
      if (open) await s.open(id);
      const imported = qxw ? await s.importQxw(qxw) : undefined;
      return { id, name, venue: venueId, opened: open, imported };
    }),
  });

  reg.register({
    name: "show.open",
    title: "Ouvrir un show",
    titleEn: "Open a show",
    hints: "I",
    changes: ["show"],
    description: "Opens another show (and its venue): what plays stops, its looks, songs, dashboards and mappings replace the current ones on every screen.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ id: z.string() }),
    run: async ({ id }) => {
      known(id);
      requirePublishedVenue(venueOf(id));
      await s.open(id);
      return { id, name: settingsOf(id).name, venue: settingsOf(id).venue };
    },
  });

  reg.register({
    name: "venue.list",
    title: "Lieux",
    titleEn: "Venues",
    description:
      "The venues on this machine (folders under data/venues): id, how many fixtures, the shows that play on it (a venue shared by several shows changes for all of them), and which one is open. A show whose show.json cannot be read is left out of every venue and named in each row's `warning` (it may play on any of them).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => {
      const unreadable = new Map<string, string>();
      const rows = venueIds()
        .map((id) => {
          const shows = showsOnVenue(s.dataRoot, id, undefined, (show, why) => unreadable.set(show, why)).map((x) => x.id);
          return { id, fixtures: fixturesOfVenue(id).length, shows, shared: shows.length > 1, active: id === s.current().venue };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
      if (!unreadable.size) return rows;
      const list = [...unreadable].map(([show, why]) => `${show} (${why})`).join(", ");
      const warning = say(
        `réglages illisibles (show.json), show laissé hors des lieux : ${list} ; il joue peut-être sur l'un d'eux`,
        `unreadable settings (show.json), show left out of the venues: ${list}; it may play on one of them`,
      );
      return rows.map((r) => ({ ...r, warning }));
    },
  });

  reg.register({
    name: "venue.delete",
    title: "Supprimer un lieu",
    titleEn: "Delete a venue",
    hints: "D",
    changes: [],
    description:
      "Moves a venue that no show plays on to data/backups/deleted-venues/ (recoverable by hand: move the folder back under data/venues), with its patch, canvases, zones and own fixture definitions; its earlier versions go to data/backups/deleted-venue-history/ under the same name. Refused while a show still plays on it: the error names those shows (point them at another venue with show.venue.set, or give them a copy with show.venue.detach, or delete them). A show whose settings cannot be read refuses it too, named. The open show's venue is always in use.",
    right: "show:admin",
    profiles: ["setup"],
    schema: z.object({ id: z.string() }),
    run: ({ id }) => {
      knownVenue(id); // before the lock: a venue still being copied says so, rather than « another write is in progress »
      if (id === s.current().venue) throw new CommandError("failed", say("impossible de supprimer le lieu du show ouvert : ouvrir un autre show d'abord", "the open show's venue cannot be deleted: open another show first"));
      return withDefinitionLocks(sharedDefinitions, false, () => {
        const label = ({ id: show, settings }: { id: string; settings: ShowSettings }) => (settings.name && settings.name !== show ? `${settings.name} (${show})` : show);
      const users = showsOnVenueOrThrow(s.dataRoot, id).map(label);
      // a venue reached under another id by a link (data/venues/tour -> salle) is used through that id: moving the folder would break those shows.
      // A link itself is moved alone (rename and the copy fallback both keep it a link), so it has no such alias.
      if (!lstatSync(path.join(venuesDir, id)).isSymbolicLink()) {
        const real = realpathSync(path.join(venuesDir, id));
        for (const other of readdirSync(venuesDir)) {
          if (other === id || !ID_RE.test(other) || !isVenueDir(other) || realpathSync(path.join(venuesDir, other)) !== real) continue;
          users.push(...showsOnVenueOrThrow(s.dataRoot, other).map((x) => `${label(x)} via ${other}`));
        }
      }
        if (users.length) {
          throw new CommandError("failed", say(
            `le lieu « ${id} » sert encore à ${users.length > 1 ? "des shows" : "un show"} : ${users.join(", ")}. Les rattacher à un autre lieu (show.venue.set) ou les supprimer d'abord.`,
            `venue “${id}” is still used by ${users.length > 1 ? "shows" : "a show"}: ${users.join(", ")}. Point them at another venue (show.venue.set) or delete them first.`,
          ));
        }
        const target = moveToDeleted(path.join(venuesDir, id), path.join(backupsDir, "deleted-venues"), `${stamp()}-${id}`);
        setAsideHistory("venues", id, path.basename(target));
        return { id, movedTo: path.relative(s.dataRoot, target) };
      });
    },
  });

  reg.register({
    name: "show.venue.set",
    title: "Changer le lieu d'un show",
    titleEn: "Change a show's venue",
    hints: "I",
    changes: ["show"],
    description: "Makes a show play on another existing venue (default: the open show, which is reopened on it). Nothing is copied: the show now shares that venue with the others that use it. Its absent fixtures are kept by id: `absent` lists those the new venue has, dark for this show.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ venue: z.string(), show: z.string().optional() }),
    run: async ({ venue, show }) => {
      const target = show ?? s.current().show;
      known(target);
      knownVenue(venue);
      const was = settingsOf(target).venue;
      requirePublishedVenue(was);
      s.checkVenue?.(venue); // before show.json is written: a venue that does not read changes nothing
      await attach(target, venue);
      const here = new Set(fixturesOfVenue(venue).map((f) => f.id));
      // the absent ids it keeps: those this venue has are dark for this show from now on
      return { show: target, venue, was, sharedWith: showsOn(venue, target), absent: settingsOf(target).absentFixtures.filter((i) => here.has(i)) };
    },
  });

  const detach = async (target: string, prepare?: (root: string) => void, beforeActivation?: () => void): Promise<VenueDetachment> => {
    known(target);
    const from = venueOf(target);
    const others = showsOn(from, target);
    if (!others.length) return { show: target, venue: from, detached: false, sharedWith: [] };
    return withDefinitionLocks(sharedDefinitions, false, async () => {
      s.flush();
      const copy = newVenueId(target);
      const root = path.join(venuesDir, copy);
      preparingVenues.add(copy);
      try {
        copyVenue(from, copy);
        prepare?.(root);
        await attach(target, copy, beforeActivation);
        return { show: target, venue: copy, from, detached: true, sharedWith: others };
      } catch (error) {
        // The source patch remains untouched. Reattach only if the show still names this copy.
        let thrown: unknown = error;
        if (venueOf(target) === copy) {
          const activated = s.current().show === target && s.current().venue === copy;
          if (!activated || !beforeActivation) {
            await attach(target, from); // never activated: only the file moves back
          } else {
            // The configuration names the copy: moving the show back resets the live state and recalls the startup
            // snapshot, as activating did. The standby is checked again first and just before the move; a live output
            // keeps the show on its copy.
            try {
              beforeActivation();
              await attach(target, from, beforeActivation);
            } catch (back) {
              const detail = back instanceof CommandError ? (back.detail as { reason?: string } | undefined) : undefined;
              if (!(back instanceof CommandError) || detail?.reason !== "output-live") throw back;
              writeSettings(target, { venue: copy });
              thrown = new CommandError(back.code, `${back.message} ${say("(ce show reste rattaché à sa copie du lieu)", "(this show stays attached to its copy of the venue)")}`, { ...detail, detached: true });
            }
          }
        }
        if (!showsOn(copy).length) rmSync(root, { recursive: true, force: true });
        throw thrown;
      } finally {
        preparingVenues.delete(copy);
      }
    });
  };

  reg.register({
    name: "show.venue.detach",
    title: "Dissocier le lieu d'un show",
    titleEn: "Detach a show from its venue",
    hints: "I",
    changes: ["show"],
    description: "Gives a show its own copy of the venue it shares (patch, positions, canvases, zones, rules), so changing one no longer changes the other. Default: the open show, which is reopened on its copy. The other shows keep the original. With `requireStandby: true` the copy is saved first, then the standby is checked just before the show is moved onto it: live then, nothing is activated (detail { reason: output-live }), as activating resets the live state and recalls the startup snapshot.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ show: z.string().optional(), requireStandby: z.boolean().optional() }),
    // with requireStandby the copy is saved first and the standby is checked just before it is activated (activating resets
    // the live state and recalls the startup snapshot, which would move a head): live then, nothing is activated
    run: ({ show, requireStandby }) => detach(show ?? s.current().show, undefined, requireStandby ? () => assertStandbyIfRequired(s.standby ?? (() => false), true) : undefined),
  });

  reg.register({
    name: "venue.positions.import",
    title: "Reprendre les positions d'un autre lieu",
    titleEn: "Take positions from another venue",
    hints: "DI",
    changes: ["patch"],
    description:
      "Moves the open venue's fixtures to where another venue (`from`) has them: position, mount, orientation and target only; addresses, modes and names stay. Fixtures are paired by id, then by name, then by make/model/mode in address order (`ambiguous`: several candidates shared that name or model, paired by address: check them). A target zone this venue lacks is not copied (`skipped`). Without apply (the default) nothing is written: it lists what would move (changed fields per fixture), what is paired how, what has no equivalent on either side, the source files that did not read (`unreadable`), and the hard-frozen moving heads whose pan/tilt inversions or swap would change (`frozen`: apply is then refused as a whole until they are unfrozen). With apply true every move is checked first, then written, one venue.fixture.put each; a write refused midway stops and says how many were moved.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ from: z.string(), apply: z.boolean().default(false) }),
    dry: ({ apply }) => !apply,
    run: async ({ from, apply }, ctx) => {
      knownVenue(from);
      if (from === s.current().venue) throw new Error(say("c'est le lieu ouvert", "that is the open venue"));
      const mine = PatchedFixtureSchema.array().parse(await reg.invoke("venue.fixture.list", {}, ctx));
      // a target is a zone of the source: kept only where this venue has a zone of that id
      const zones = new Set((z.array(z.object({ id: z.string() }).passthrough()).parse(await reg.invoke("stage.zone.list", {}, ctx))).map((x) => x.id));
      const unreadable: string[] = [];
      const { pairs, unmatchedSource, unmatchedTarget } = pairFixtures(fixturesOfVenue(from, unreadable), mine);
      const moves = pairs.map((p) => ({ ...p, ...placementChange(p.from, p.to, zones) }));
      const toMove = moves.filter((m) => m.changed.length);
      // every fixture checked before the first write: a refused one would leave the venue half moved
      const next = toMove.map((m) => PatchedFixtureSchema.parse({ ...m.to, ...m.fields }));
      // « Figer les lyres » (T26): new inversions or swap would move a hard-frozen head — refused as a whole, never midway
      const frozen = toMove.filter((m, i) => s.flipsMoveFrozen?.(m.to.id, m.to.orientation, next[i]!.orientation)).map((m) => ({ id: m.to.id, name: m.to.name }));
      if (apply && frozen.length)
        throw new CommandError(
          "failed",
          say(
            `lyres figées (tout, pad compris) : ${frozen.map((f) => f.name).join(", ")} ; inverser ou permuter leur pan/tilt les déplacerait, rien n'est déplacé ; les défiger d'abord (« Figer les lyres », en haut de l'écran)`,
            `moving heads frozen (everything, pad included): ${frozen.map((f) => f.name).join(", ")}; inverting or swapping their pan/tilt would move them, nothing is moved; unfreeze them first (“Freeze the heads”, at the top of the screen)`,
          ),
          { refused: frozen.map((f) => f.id) },
        );
      let written = 0;
      if (apply) {
        for (const fixture of next) {
          try {
            await reg.invoke("venue.fixture.put", { fixture }, ctx);
          } catch (err) {
            throw new Error(say(`${written} projecteur(s) déplacé(s) sur ${next.length}, arrêt sur ${fixture.id} : ${(err as Error).message}`, `${written} of ${next.length} fixture(s) moved, stopped at ${fixture.id}: ${(err as Error).message}`));
          }
          written++;
        }
      }
      return {
        applied: apply,
        moves: toMove.map((m) => ({ id: m.to.id, name: m.to.name, from: m.from.id, by: m.by, ...(m.ambiguous ? { ambiguous: true } : {}), changed: m.changed, ...(m.skipped.length ? { skipped: m.skipped } : {}) })),
        unchanged: moves.length - toMove.length,
        noEquivalentHere: unmatchedSource.map((f) => ({ id: f.id, name: f.name })),
        notInSource: unmatchedTarget.map((f) => ({ id: f.id, name: f.name })),
        ...(unreadable.length ? { unreadable } : {}),
        ...(frozen.length ? { frozen } : {}),
      };
    },
  });

  reg.register({
    name: "show.rename",
    title: "Renommer un show",
    titleEn: "Rename a show",
    hints: "I",
    changes: ["show", "shows"],
    description: "Changes a show's displayed name (its folder keeps its id). Default: the open show.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ id: z.string().optional(), name: z.string().min(1) }),
    run: ({ id, name }) => {
      const target = id ?? s.current().show;
      known(target);
      if (target === s.current().show) s.flush(); // the pad's last move under a soft lock, before the reload re-reads it
      writeSettings(target, { name });
      if (target === s.current().show) s.reload();
      return { id: target, name };
    },
  });

  reg.register({
    name: "show.delete",
    title: "Supprimer un show",
    titleEn: "Delete a show",
    hints: "D",
    changes: ["shows"],
    description: "Moves a show that is not open to data/backups/deleted/, and its earlier versions to data/backups/deleted-history/ under the same name (both recoverable by hand). Its venue stays.",
    right: "show:admin",
    profiles: ["setup"],
    schema: z.object({ id: z.string() }),
    run: ({ id }) => {
      known(id);
      if (id === s.current().show) throw new Error(say("impossible de supprimer le show ouvert : en ouvrir un autre d'abord", "the open show cannot be deleted: open another one first"));
      const target = moveToDeleted(showDir(id), path.join(backupsDir, "deleted"), `${stamp()}-${id}`);
      setAsideShow(id, path.basename(target));
      return { id, movedTo: path.relative(s.dataRoot, target) };
    },
  });

  reg.register({
    name: "show.reset",
    title: "Réinitialiser le show",
    titleEn: "Reset the show",
    hints: "DI",
    changes: ["show", "backups"],
    description:
      "Empties the open show (looks, groups, faders, songs, mappings, dashboards, rules, settings) and, with venue true, its venue too (patch, canvases, zones). A venue other shows play on is left untouched: the reset show gets an empty venue of its own (`sharedWith` names the others). The venue's own fixture definitions (.qxf) are kept. A .lightshow backup is written first; its name is returned.",
    right: "show:admin",
    profiles: ["setup"],
    schema: z.object({ venue: z.boolean().default(false) }),
    run: async ({ venue }) => {
      const { show, venue: venueId } = s.current();
      const others = venue ? showsOn(venueId, show) : [];
      const empty = (on: string) => {
        const { name, absentFixtures } = settingsOf(show);
        rmSync(showDir(show), { recursive: true, force: true });
        // the venue kept, what is not installed stays so (its fixtures often share addresses with installed ones)
        writeSettings(show, { name, venue: on, ...(venue ? {} : { absentFixtures }) });
        if (venue && !others.length) emptyVenue(path.join(venuesDir, on));
        s.reload();
      };
      if (!others.length) {
        const backupName = withBackupWriter(s, new Date(), save => {
          const file = save("avant-reinitialisation");
          empty(venueId);
          return file;
        });
        return { show, venue: venue ? venueId : undefined, backup: backupName };
      }
      // the copy first (it can be refused: a busy library), so that a refusal leaves the show as it was
      const saved = backup("avant-reinitialisation");
      const own = await detach(show, emptyVenue);
      withDefinitionLocks(sharedDefinitions, false, () => empty(own.venue));
      return { show, venue: own.venue, sharedWith: others, backup: saved };
    },
  });

  reg.register({
    name: "backup.list",
    title: "Sauvegardes",
    titleEn: "Backups",
    description: "The .lightshow backups kept on the server (data/backups): file, size, date, show and venue inside.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => {
      let listed: string | undefined;
      try { listed = realDirectory(s.dataRoot, ["backups"]); } catch { listed = undefined; }
      if (!listed) return [];
      return readdirSync(listed)
        .filter((f) => BACKUP_RE.test(f) && realFile(s.dataRoot, ["backups", f]))
        .map((file) => {
          const full = path.join(backupsDir, file);
          let manifest: Partial<ArchiveManifest> = {};
          try {
            manifest = readArchive(new Uint8Array(readFileSync(full))).manifest;
          } catch {
            /* unreadable: listed without its content */
          }
          return { file, size: statSync(full).size, createdAt: manifest.createdAt ?? new Date(statSync(full).mtimeMs).toISOString(), show: manifest.show, venue: manifest.venue };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
  });

  reg.register({
    name: "backup.create",
    title: "Enregistrer une sauvegarde",
    titleEn: "Save a backup",
    hints: "",
    changes: ["backups"],
    description: "Writes a .lightshow backup of the open show and its venue into data/backups (optional label in its name).",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ label: z.string().optional() }),
    // « auto » names the automatic backups, which rotate: a backup made by hand never does
    run: ({ label }) => ({ file: backup(label && slugify(label) === "auto" ? "auto-manuel" : label) }),
  });

  reg.register({
    name: "backup.restore",
    title: "Restaurer une sauvegarde",
    titleEn: "Restore a backup",
    hints: "DI",
    changes: ["show", "backups", "definitions"],
    description:
      "Replaces the open show (and its venue, when the backup has one) with a backup from data/backups. The current folders are copied to data/backups first. The backup's fixture definitions (.qxf) are merged into the library: fixtures \"missing\" (default) adds the ones the library lacks, \"replace\" also overwrites the ones that differ (the old file is kept in the restore's backup folder), \"none\" leaves the library alone. dryRun: true only reports what would change (show, venue, definitions missing/differing/invalid), and intentionTwins: intentions the backup brings whose label one of this machine's has under another id (made apart on two machines); restored, they are a second intention of that label, unless their id is in keepMachine: then this machine's is kept, and what named the backup's names it.",
    right: "show:write",
    profiles: ["setup"],
    schema: z.object({ file: z.string(), fixtures: FixturePolicySchema.default("missing"), dryRun: z.boolean().default(false), keepMachine: z.array(z.string()).default([]) }),
    dry: ({ dryRun }) => dryRun,
    run: ({ file, fixtures, dryRun, keepMachine }) => {
      const bytes = new Uint8Array(readFileSync(backupFile(file)));
      return dryRun ? s.preview(bytes, fixtures) : s.restore(bytes, fixtures, keepMachine);
    },
  });
  return (prepare, beforeActivation) => detach(s.current().show, prepare, beforeActivation);
}

/** The path of a kept backup (a plain file, reached through real directories only: no symbolic link), or undefined. */
export function backupPath(dataRoot: string, file: string): string | undefined {
  return BACKUP_RE.test(file) ? realFile(dataRoot, ["backups", file]) : undefined;
}
