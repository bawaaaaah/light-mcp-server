import { assertDefinitionMigrationSettled } from "./data/definition-migration-journal.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { InstallationLightEffect, InstallMachine } from "./data/install-machine.js";
/**
 * The light plugin: engine + output + command layer, exposed as MCP tools, HTTP routes and live
 * WebSocket topics — all generated from the command registry (docs/architecture.md, principle 2).
 * The constructor wires the pieces in a fixed order (wiring/: MIDI, the knowledge stores, the activity log,
 * the external sync, the live publications, the automatic backup). The order that is part of the behaviour is
 * that of the subscriptions (commands.onCommand: who hears a command first; hub.on; engine.onFrame) and of the
 * collections opened; the command list is sorted by name (registry.ts), whatever the registration order.
 */
import { wsConnectionOf, wsLifetimeOf } from "../../core/ws-rest.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import express, { type Request, type Response, type Router } from "express";
import { WriterBusyError } from "./venue/definition-lock.js";
import { applyRestore, withArchivePacker, previewRestore, readArchive, restoreBackupDir, type RestorePreview, type RestoreResult, type RestoreTargets } from "./data/archive.js";
import { definitionDirsFor, FixturePolicySchema, type FixturePolicy } from "./data/archive-fixtures.js";
import { z } from "zod";
import type { AuthMiddleware } from "../../core/auth.js";
import type { EventBus } from "../../core/event-bus.js";
import { HttpError } from "../../core/http-errors.js";
import type { LiveTopic, McpPlugin, PluginHealth } from "../../core/plugin.js";
import { summarizeDescription, type PluginToolCatalogue } from "../../core/tool-catalogue.js";
import type { ScopedConfigStore } from "../../core/config-store.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { registerCoreCommands } from "./commands/core-commands.js";
import { recallStartupSnapshot, registerShowCommands } from "./commands/show-commands.js";
import { registerTracksCommands } from "./commands/tracks-commands.js";
import { registerMoveCommands } from "./commands/move-commands.js";
import { registerTargetCommands } from "./commands/target-commands.js";
import { registerInstallCommands } from "./commands/install-commands.js";
import { registerInstallRoutes } from "./commands/install-routes.js";
import { attachmentFileName, OWN_EXTENSION_TYPE, registerDownloadCommands, registerDownloadRoute, type PreparedDownload } from "./commands/download-commands.js";
import { ONE_TIME_TOKEN_TTL_MS, OneTimeTokens } from "../../core/one-time-tokens.js";
import { settingsOn, unreadableWhy } from "./data/show-folders.js";
import { registerFixturePatchMove } from "./commands/fixture-patch-move.js";
import { registerFileCommands, sharedWith, showsOnVenueOrThrow, type FileServices } from "./commands/file-commands.js";
import { registerFixtureModeCommands, showFolder } from "./commands/fixture-mode-commands.js";
import { ActivityLog, commandNotice } from "./activity.js";
import { PROMPTS, promptArgs } from "./mcp-prompts.js";
import { registerImportCommands } from "./commands/import-commands.js";
import { registerLibraryCommands } from "./commands/library-commands.js";
import { registerSelftestCommands } from "./commands/selftest-commands.js";
import { registerExportCommands } from "./commands/export-commands.js";
import { registerSongCommands, type SongServices } from "./commands/song-commands.js";
import { SetlistSchema, SongSchema } from "./songs/songs.js";
import { registerDesignCommands, type IntentionStores } from "./commands/design-commands.js";
import { registerColourPresetCommands, type ColourStores } from "./commands/colour-preset-commands.js";
import { ShowRuntime } from "./show/runtime.js";
import { groupsOfOtherShows } from "./show/shared-venue.js";
import { ShowSettingsSchema } from "./show/model.js";
import { Venue } from "./venue/venue.js";
import { FolderStore, ID_RE } from "./data/store.js";
import type { MidiHub } from "./midi/hub.js";
import { MidiMapper } from "./midi/mapping.js";
import { OscServer } from "./osc/server.js";
import { registerOscCommands } from "./commands/osc-commands.js";
import type { Os2lServer } from "./os2l/server.js";
import type { AbleSetClient } from "./ableset/ableset.js";
import { LinkListener } from "./link/link.js";
import { TempoClock } from "./timing/tempo.js";
import { dataRoot as defaultDataRoot } from "../../core/paths.js";
import { LiveSnapshotFile } from "./data/live-snapshot.js";
import { openApiDocument } from "./commands/openapi.js";
import { getPackageVersion } from "../../core/version.js";
import { argsShape, CommandError, CommandRegistry, commandTitle, type CommandContext, systemContext, type CommandDef, type Origin } from "./commands/registry.js";
import { invalidatesGamepad } from "./commands/domains.js";
import { toolHints } from "./commands/tool-hints.js";
import { realClock, type TickerClock } from "./engine/ticker.js";
import { DmxAudition } from "./engine/dmx-audition.js";
import type { AuditionAuthorization } from "./commands/library-audition-commands.js";
import { DmxEngine } from "./engine/dmx-engine.js";
import { OutputRouter, type OutputConfig, type OutputFailure } from "./output/output-router.js";
import { DmxUsbOutputs, type SerialBinding } from "./output/dmx-usb.js";
import { LoopDelay } from "../../core/loop-delay.js";
import { say } from "../../core/lang.js";
import { ConfigCell, LightConfigSchema, type LightConfig } from "./light-config.js";
import { MidiWiring } from "./wiring/midi-wiring.js";
import { attachSongIntentions, intentionLineLabel, machineRestoreHooks, migrateIntentionWords, openColours, openIntentions, showExtraFiles, showIntentionHooks } from "./wiring/knowledge-wiring.js";
import { activityFile, restoreActivity, wireActivity, writeActivity } from "./wiring/activity-wiring.js";
import { ExternalSync } from "./wiring/external-sync.js";
import { wireLivePublications } from "./wiring/live-publications.js";
import { AutoBackup } from "./wiring/auto-backup.js";
import { motionLockSummary, movingHeadsSummary, type MotionLockSummary } from "./show/motion-summary.js";
import { LIGHT_INSTRUCTIONS, registerMcpResources } from "./mcp-resources.js";

export { LightConfigSchema, type LightConfig } from "./light-config.js";
export type { MidiJournalEntry } from "./wiring/midi-wiring.js";

export const PLUGIN_ID = "light";
/** Downloads prepared and not yet taken, at most (the oldest goes first): each holds a whole file in memory. */
const MAX_PENDING_DOWNLOADS = 8;
/** Downloads one account (all its sessions, or the master token) may have waiting: past it, its own oldest goes. */
const PENDING_DOWNLOADS_PER_CALLER = 2;

const outputFailureMessage = (failure: OutputFailure | undefined, error: string): string => say(
  `Sortie coupée : impossible de la lier à l’adresse ${failure?.bindAddress ?? "demandée"} (${error}). Rien n’est envoyé.`,
  `Output cut: cannot bind it to the address ${failure?.bindAddress ?? "asked"} (${error}). Nothing is sent.`,
);

/** MCP tool name for a command: "dmx.set" → "light_dmx_set". */
export const toolName = (command: string): string => `light_${command.replace(/\./g, "_")}`;

export interface LightPluginOptions {
  eventBus: EventBus;
  config?: ScopedConfigStore;
  auth?: AuthMiddleware;
  /** Persistent installation key used to sign definition previews across separate CLI invocations. */
  definitionReviewKey?: () => string | Promise<string>;
  installMachine?: (light: LightPlugin) => InstallMachine;
  /** Root of the data folders (machine/venues/shows). Default: <repo>/data. */
  dataRoot?: string;
  /** Start on standby (true) or sending (false), overriding and saving the config (`light serve --standby | --live`). */
  standby?: boolean;
  /** Test seams. */
  tickerRateHz?: number;
  tickerClock?: TickerClock;
  outputRouter?: OutputRouter;
  midiNative?: null;
  /** The show runtime's clock (ms): fades, holds and voluntary resets follow it. */
  now?: () => number;
  /** The serial ports for DMX USB: null, none; a fake one in tests. */
  serial?: SerialBinding | null;
}

export class LightPlugin implements McpPlugin {
  private readonly guardedOutput?: ReturnType<OutputRouter["auditionOutput"]>;
  private readonly auditionReaders = new WeakMap<CommandContext, (required: readonly string[]) => AuditionAuthorization | undefined>();
  private installationMachine?: InstallMachine;
  private installationOutputReserved = false;
  readonly id = PLUGIN_ID;
  readonly name = "Lumière";
  readonly commands = new CommandRegistry();
  /** Exports prepared by `export.download`, each behind a single-use 30 s token; a few at once, each holds a file. */
  private readonly downloads: OneTimeTokens<PreparedDownload>;
  readonly engine: DmxEngine;
  readonly router: OutputRouter;
  readonly show: FolderStore;
  /** The layers of the colour knowledge base and the intentions of this machine and of the show (T15). */
  readonly intentions: IntentionStores;
  /** The colour presets of the show and of the personal library (T41). */
  readonly colours: ColourStores;
  readonly venue: Venue;
  readonly runtime: ShowRuntime;
  readonly hub: MidiHub;
  readonly mapper = new MidiMapper();
  readonly tempo = new TempoClock(undefined, () => this.configCell.get().tempo.unboundedTap);
  readonly osc: OscServer;
  readonly os2l: Os2lServer;
  readonly ableset: AbleSetClient;
  /** How long Node keeps a message waiting (midi.status → node). */
  readonly loopDelay = new LoopDelay();
  /** Ableton Link, listened to only while it is the tempo source: its tempo, and its beats once measured. */
  readonly link = new LinkListener((bpm, beatAgoMs) => this.tempo.state().source === "link" && this.tempo.follow(bpm, beatAgoMs, "link"));
  /** The config, changed only through it (put, then save). */
  private readonly configCell: ConfigCell;
  private get config(): LightConfig {
    return this.configCell.get();
  }
  private started = false;
  private tempoTimer: NodeJS.Timeout | undefined;
  private readonly files: FileServices;
  readonly activity = new ActivityLog();
  private songs: SongServices | undefined;
  private readonly liveFile: LiveSnapshotFile;
  private readonly dataRoot: string;
  /** MIDI in: the mappings, the journal and the controllers' feedback. */
  private readonly midi: MidiWiring;
  /** The DJ (OS2L), AbleSet and Ableton Link. */
  private readonly sync: ExternalSync;
  private readonly backups: AutoBackup;
  /** What was resumed at start-up after a restart, if anything. */
  resumed: { looks: string[]; blackout: boolean; song?: string; section?: string } | undefined;

  constructor(private readonly opts: LightPluginOptions) {
    const dataRoot = opts.dataRoot ?? defaultDataRoot();
    assertDefinitionMigrationSettled(dataRoot);
    this.downloads = new OneTimeTokens<PreparedDownload>(ONE_TIME_TOKEN_TTL_MS, opts.now ?? Date.now, { max: MAX_PENDING_DOWNLOADS, perOwner: PENDING_DOWNLOADS_PER_CALLER });
    const parsed = LightConfigSchema.parse(opts.config?.get() ?? {});
    this.configCell = new ConfigCell(opts.standby === undefined ? parsed : { ...parsed, output: { ...parsed.output, standby: opts.standby } }, () => this.opts.config);
    const config = this.configCell;
    const publish = (type: string, payload: unknown) => this.publish(type, payload);

    // output and engine; every command's outcome first goes to the screens and the MIDI feedback
    const clock = opts.tickerClock ?? realClock;
    const trial = opts.auth ? new DmxAudition(clock, () => this.engine.requestFrame()) : undefined;
    this.engine = new DmxEngine(this.config.universes, { rateHz: opts.tickerRateHz, clock }, trial);
    this.router = opts.outputRouter ?? new OutputRouter(this.config.output as OutputConfig, new DmxUsbOutputs(opts.serial));
    if (trial) this.guardedOutput = this.router.auditionOutput(this.engine);
    this.commands.onStateChange = () => {
      this.engine.requestFrame();
      this.publish("state", this.state());
    };
    this.commands.onCommand((e) => {
      if (invalidatesGamepad(e.name, e.changes) && --this.gamepadTargetChanges === 0) {
        // Publish a fresh generation even after a refusal. Any generation observed during an async change is stale.
        this.showGeneration = randomUUID();
        this.publish("state", this.state());
      }
      this.publish("command", commandNotice(e));
      // a lock command refused (a MIDI press on a hard lock, decision V1) flipped its mapping all the same: put it back
      if (e.ok || e.name.startsWith("motion.")) this.syncMidiFeedback();
    });
    registerCoreCommands(
      this.commands,
      this.engine,
      this.router,
      async (standby) => {
        const change = (): undefined => {
          this.router.setStandby(standby);
          config.put({ ...this.config, output: { ...this.config.output, standby } });
        };
        if (standby) change();
        else await this.changeOutput(change, "resume");
        await config.save();
        if (!standby) this.syncMidiFeedback(true); // take the controllers' LEDs back too
      },
      async (routes) => {
        await this.changeOutput(() => {
          this.router.setRoutes(routes);
          config.put({ ...this.config, output: { ...this.config.output, routes } });
        });
        await config.save();
      },
      { get: () => ({ running: this.router.getConfig(), saved: config.persisted().output }), set: (patch) => config.configureOutputNetwork(patch) },
    );

    // show and venue
    this.dataRoot = dataRoot;
    this.show = new FolderStore(path.join(dataRoot, "shows", this.config.show), path.join(dataRoot, "backups", "shows", this.config.show));
    this.liveFile = new LiveSnapshotFile(path.join(dataRoot, "machine", "live.json"));
    this.venue = new Venue(
      new FolderStore(path.join(dataRoot, "venues", this.config.venue), path.join(dataRoot, "backups", "venues", this.config.venue)),
      this.definitionDirs(this.config.venue),
    );
    this.runtime = new ShowRuntime(this.show, this.venue, this.tempo, opts.now);
    this.runtime.resetRoutingIdentity = () => this.router.resetRoutingIdentity;
    this.runtime.otherShowsGroups = () => groupsOfOtherShows(dataRoot, this.config.show, this.config.venue);
    this.engine.setRenderer((buffers, beforeRules) => this.runtime.render(buffers, beforeRules));
    this.engine.setGuard((buffers) => this.runtime.guard(buffers));
    // the hard motion lock freezes pan/tilt bytes in the guard, but leaves the DMX console's (T26, Q4)
    this.runtime.consoleSlots = () => this.engine.parkedSlots();
    this.engine.setBlackoutKeep(() => this.venue.positionSlots());
    // the other shows on the open venue, read from disk at the time of a delete (file-commands.ts)
    const otherShowsSharing = () => sharedWith({ dataRoot, current: () => ({ show: this.config.show, venue: this.config.venue }) });
    const showApi = registerShowCommands(this.commands, this.engine, this.runtime, {
      sharedWith: otherShowsSharing,
      standby: () => this.router.isStandby(),
      outputCut: () => this.router.failure !== undefined,
      outputSafetyRevision: () => this.router.safetyRevision,
      ...showIntentionHooks(() => this.intentions, () => ({ songs: this.songs?.songs.list() ?? [], looks: this.runtime.looks.list() })),
    });
    // a fixture's DMX mode, and a channel's working mode (T6); a mode changed « for every show » rewrites their folders
    registerFixtureModeCommands(this.commands, this.engine, this.runtime, showApi, {
      standby: () => this.router.isStandby(),
      sharedWith: otherShowsSharing,
      otherShows: () => showsOnVenueOrThrow(dataRoot, this.config.venue, this.config.show).map(({ id, settings }) => showFolder(dataRoot, id, settings.name || id)),
      place: () => ({ show: this.config.show, venue: this.config.venue }),
    });
    registerMoveCommands(this.commands, this.runtime, this.engine, () => this.nextFrame(), {
      dataRoot, place: () => ({ venue: this.config.venue, show: this.config.show }), sharedWith: otherShowsSharing, proposals: showApi,
    }, () => this.router.isStandby());
    registerTargetCommands(this.commands, this.runtime);
    registerTracksCommands(this.commands, this.runtime, dataRoot);

    // MIDI: the show's mappings, the hub, the midi.* commands
    this.midi = new MidiWiring({ commands: this.commands, engine: this.engine, router: this.router, runtime: this.runtime, show: this.show, mapper: this.mapper, tempo: this.tempo, loopDelay: this.loopDelay, config: config.section("midi"), tempoConfig: config.section("tempo"), configureWebMidi: (patch) => config.configureWebMidi(patch), ...(opts.midiNative === null ? { midiNative: null } : {}), publish, state: () => this.state(), showSession: () => this.midiShowSession });
    this.hub = this.midi.hub;
    const mappings = this.midi.mappings;
    registerSelftestCommands(this.commands, this.engine, this.runtime, () => mappings.list(), () => this.tempo.state().bpm);
    registerExportCommands(this.commands, this.runtime, () => mappings.list(), dataRoot);

    // songs and setlists
    const songs: SongServices = {
      runtime: this.runtime,
      songs: this.show.collection("songs", SongSchema),
      setlists: this.show.collection("setlists", SetlistSchema),
      tempo: this.tempo,
      mappings: () => mappings.list(),
      dataRoot,
      state: { follow: true },
      publish: (state) => this.publish("song", state),
      persist: () => this.saveLive(),
      run: (command, args) => this.commands.invoke(command, args, { origin: "timeline", can: () => true }),
    };
    this.songs = songs;
    registerSongCommands(this.commands, songs);

    // the knowledge: intentions (T15), then the colour presets (T41), the imports and the fixture library (T20b)
    const knowledge = { dataRoot, show: this.show, currentShow: () => this.config.show, ...(opts.now ? { now: opts.now } : {}) };
    const { personal, intentions, reload: reloadLibrary } = openIntentions(knowledge);
    this.intentions = intentions;
    attachSongIntentions(songs, intentions);
    registerDesignCommands(this.commands, this.runtime, songs.songs, () => mappings.list(), this.intentions, (id) => this.colours.show.has(id) || this.colours.personal.has(id));
    this.colours = openColours({ ...knowledge, personal, mappings, songs: songs.songs });
    registerColourPresetCommands(this.commands, this.runtime, this.colours);
    // « Remplacer » at import is the definition editor's save, registered with the library just below
    registerImportCommands(this.commands, { runtime: this.runtime, show: this.show, mappings, mapper: this.mapper, tempo: this.tempo, importsDir: path.join(dataRoot, "imports"), fixturesDir: path.join(dataRoot, "fixtures"),
      replaceDefinition: (...args) => library.replaceDefinition(...args), definitionReviewKey: opts.definitionReviewKey });
    // the fixture library (T20b): list, duplicates, duplicate, delete to a trash, merge (pick or alias)
    const library = registerLibraryCommands(this.commands, { runtime: this.runtime, engine: this.engine, dataRoot, venue: () => this.config.venue, definitionReviewKey: opts.definitionReviewKey, ...(opts.now ? { now: opts.now } : {}) },
      trial && this.guardedOutput ? { trial, engine: this.engine, routeFor: universe => this.guardedOutput?.routeFor(universe),
        sessionFor: (ctx, required) => this.auditionReaders.get(ctx)?.(required) } : undefined);

    // files: open, copy, archive, restore, backups
    this.files = {
      dataRoot,
      current: () => ({ show: this.config.show, venue: this.config.venue }),
      open: (id, beforeStagedActivation) => this.openShow(id, beforeStagedActivation),
      standby: () => this.router.isStandby(),
      checkVenue: (venue) => this.venue.store.assertReadable(path.join(dataRoot, "venues", venue)),
      flush: () => {
        this.runtime.flushHeld(); // where a locked head is held, before a copy, an archive or a rename re-reads the show
        this.show.flushLive();
        this.venue.store.flushLive();
      },
      flipsMoveFrozen: (fixture, before, after) => this.runtime.flipsMoveFrozen(fixture, before, after),
      reload: () => {
        this.runtime.resetLive();
        this.reloadFromDisk();
      },
      restore: (bytes, fixtures, keepMachine) => this.restoreArchive(bytes, fixtures, keepMachine),
      preview: (bytes, fixtures) => this.previewArchive(bytes, fixtures),
      importQxw: (xml) => this.commands.invoke("import.qxw", { xml, apply: true, force: true }, { origin: "ui", can: () => true }),
      showExtra: () => this.showExtra(),
    };
    const copyOpenVenue = registerFileCommands(this.commands, this.files);
    registerFixturePatchMove(this.commands, this.engine, this.runtime, {
      current: () => this.files.current(), sharedWith: otherShowsSharing, copyOpenVenue,
    });
    registerDownloadCommands(this.commands, {
      tokens: this.downloads, validForMs: ONE_TIME_TOKEN_TTL_MS, basePath: `/api/plugins/${PLUGIN_ID}/public/download/`, dataRoot,
      archive: (withVenue) => ({ bytes: this.exportArchive(withVenue), name: `${this.config.show}.lightshow` }),
    });
    registerInstallCommands(this.commands, {
      dataRoot, current: () => this.files.current(), flush: () => this.files.flush(), machine: () => this.getInstallMachine(),
      reload: async (affected) => {
        if (affected.some((key) => key.startsWith("private/"))) reloadLibrary();
        const { show, venue } = this.config;
        const changedShow = affected.includes("shows/" + show);
        if (changedShow) {
          const nextVenue = settingsOn(dataRoot, show).venue;
          if (!ID_RE.test(nextVenue)) throw new Error(say("Lieu invalide", "Invalid venue"));
          const nextRoot = path.join(dataRoot, "venues", nextVenue);
          // A failed retarget can already have moved the store while the saved venue still names the old folder.
          if (this.venue.store.root !== nextRoot || nextVenue !== venue) {
            this.venue.retarget(nextRoot, path.join(dataRoot, "backups", "venues", nextVenue), this.definitionDirs(nextVenue));
          }
          if (nextVenue !== venue) {
            this.configCell.put({ ...this.config, venue: nextVenue });
            await this.configCell.save();
          }
        }
        if (changedShow || affected.includes("venues/" + venue)) this.files.reload();
        else if (affected.some((key) => key.startsWith("fixtures/") || key.startsWith("venues/" + venue + "/fixture-definitions/"))) this.venue.reload();
      },
    });

    // Invalidate delayed hands-on requests before a target changes or Panic releases claims.
    const beforeChange = this.commands.onBeforeChange;
    this.commands.onBeforeChange = (name, changes) => {
      if (invalidatesGamepad(name, changes)) {
        this.gamepadTargetChanges++;
        this.showGeneration = randomUUID();
      }
      if (name === "panic") this.midiShowSession = randomUUID();
      beforeChange?.(name, changes);
    };

    // the activity log, read back from the last run, then recording every command
    restoreActivity(this.activity, activityFile(dataRoot));
    wireActivity(this.commands, this.activity, (args) => intentionLineLabel(this.intentions, args));
    // the personal intentions a show uses go into its backups (T15): a change there is a change of the backup
    this.backups = new AutoBackup(this.files);
    this.runtime.assertExclusiveDefinitionPublication = () => this.commands.assertExclusiveCommand();
    // a hand-over between looks (T59) runs no command: say it as a command of the system, so the screens read what plays again
    this.runtime.onHandOver = (_from, to, skipped) => {
      this.publish("command", { name: "look.handover", origin: "system", ok: true, at: Date.now(), target: to, changes: ["playback"], ...(skipped.length ? { skipped } : {}) });
      // the controllers' LEDs and the DJ software follow what plays, as after any command
      this.syncMidiFeedback();
      this.sync.syncOs2lFeedback();
    };
    this.runtime.onDefinitionRecoveryRequired = reason => {
      this.commands.suspend(reason);
      personal.quarantine(reason);
      void this.engine.stop().then(result => {
        if (result === "restoration-failed") console.error("DMX audition: guarded output could not be restored before quarantine.");
      });
      this.backups.stop();
      if (this.tempoTimer) clearInterval(this.tempoTimer);
    };
    this.backups.watch([this.show, personal, this.venue.store]);

    // OSC, then the DJ (OS2L), AbleSet and Link
    this.osc = new OscServer(this.config.osc, this.commands, (command, args, can) => this.commands.invoke(command, args, { origin: "osc", can }));
    registerOscCommands(this.commands, config.section("osc"), (next) => this.osc.setAccess(next));
    this.sync = new ExternalSync({ commands: this.commands, runtime: this.runtime, songs, tempo: this.tempo, link: this.link, hub: this.hub, os2l: config.section("os2l"), ableset: config.section("ableset") });
    this.os2l = this.sync.os2l;
    this.ableset = this.sync.ableset;

    // every frame to the nodes and the dashboards
    wireLivePublications({ engine: this.engine, router: this.router, output: this.guardedOutput, runtime: this.runtime, songs, publish });
  }

  private definitionDirs(venue: string): string[] {
    return definitionDirsFor(this.dataRoot, venue);
  }

  /** Set by start(): the show's loads migrate its intention references from then on (never offline, T15b). */
  private serving = false;

  /**
   * The words of the show's songs (mood) and looks (ambiance: tags) written by name become the id of
   * the intention they name, where one intention only answers to the name (T15b): at the show's load
   * by the server (start, open, restore, reset; never the offline CLI), once (an id stays an id: loading
   * again writes nothing), each change kept in the history as any put. An ambiguous name, a masked one
   * or a free word stay as they are (show.lint says the ambiguous ones). Nothing while the private
   * intentions file is unreadable. Public for the tests: start() calls it.
   */
  migrateIntentionRefs(): void {
    this.serving = true;
    this.migrateLoaded();
  }

  private migrateLoaded(): void {
    if (!this.serving) return;
    migrateIntentionWords(this.intentions, this.songs?.songs, this.runtime.looks);
  }

  private showGeneration = randomUUID();
  private showSession = randomUUID();
  private midiShowSession = randomUUID();
  private gamepadTargetChanges = 0;

  /** Re-reads the show and venue folders (archive restored, show reset or opened) and tells every screen. */
  private reloadFromDisk(): void {
    this.showSession = randomUUID();
    this.showGeneration = randomUUID();
    this.midiShowSession = randomUUID();
    this.show.reloadAll();
    this.migrateLoaded();
    this.venue.reload(); // an archive restored may hold model overrides under an old key
    this.runtime.reloadSettings();
    this.mapper.setMappings(this.midi.mappings.list()); // the guarded collection, re-read by reloadAll
    this.engine.requestFrame();
    this.publish("state", this.state());
  }

  /** Opens another show and its venue, in place: everything live stops, every screen follows. */
  async openShow(id: string, beforeStagedActivation?: () => void): Promise<void> {
    this.show.assertAvailable();
    const showRoot = path.join(this.dataRoot, "shows", id);
    const settingsFile = path.join(showRoot, "show.json");
    const venue = ShowSettingsSchema.parse(existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : {}).venue;
    // a folder name: a hand-edited show.json must not open a venue outside data/venues
    if (!ID_RE.test(venue)) throw new Error(say(`lieu invalide dans le show ${id} : ${venue}`, `invalid venue in show ${id}: ${venue}`));
    // the open show again is a no-op, unless its venue changed (show.venue.set / detach): then it follows
    if (id === this.config.show && venue === this.config.venue) return;
    const activate = () => {
      // all or nothing: both folders are read through before anything live is stopped or retargeted
      this.show.assertReadable(showRoot);
      this.venue.store.assertReadable(path.join(this.dataRoot, "venues", venue)); // re-read even when unchanged
      // where the locked heads are frozen goes to the show they were frozen in, before it is left (T26)
      this.runtime.flushHeld();
      this.saveLive();
      this.runtime.resetLive();
      this.engine.setBlackout(false);
      this.show.retarget(showRoot, path.join(this.dataRoot, "backups", "shows", id));
      if (venue !== this.config.venue) this.venue.retarget(path.join(this.dataRoot, "venues", venue), path.join(this.dataRoot, "backups", "venues", venue), this.definitionDirs(venue));
      this.configCell.put({ ...this.config, show: id, venue });
      if (this.songs) Object.assign(this.songs.state, { setlist: undefined, song: undefined, section: undefined });
      // from the retarget to here, nothing awaits: no frame can write the old show's settings into the new folder
      this.reloadFromDisk();
      this.recallStartup(); // the opened show's own startup snapshot
    };
    if (beforeStagedActivation) {
      const source = this.files.current();
      await this.configCell.saveShowTarget({ show: id, venue }, () => {
        const current = this.files.current();
        const attached = ShowSettingsSchema.parse(JSON.parse(readFileSync(settingsFile, "utf8"))).venue;
        if (current.show !== source.show || current.venue !== source.venue || attached !== venue) throw new CommandError("invalid", say(
          "Le show ou le lieu ouvert a changé. Demandez un nouveau plan.",
          "The open show or venue changed. Request a new plan.",
        ));
        beforeStagedActivation();
        activate();
      });
      return;
    }
    activate();
    await this.configCell.save();
  }

  /**
   * The intentions of this machine (personal library, private file) the open show names, as files of
   * its own: its archives carry them, so that a restore anywhere brings them back as the show's (T15).
   */
  showExtra(): Record<string, string> {
    return showExtraFiles(this.intentions, this.colours, { songs: this.songs?.songs.list() ?? [], looks: this.runtime.looks.list() });
  }

  restoreTargets(): RestoreTargets {
    this.show.assertAvailable();
    return {
      dataRoot: this.dataRoot,
      showDir: this.show.root,
      venueDir: this.venue.store.root,
      venueId: this.config.venue,
      definitionDirs: this.definitionDirs(this.config.venue),
      fixturesDir: path.join(this.dataRoot, "fixtures"),
      ...machineRestoreHooks(this.intentions, this.colours),
      fileIssue: (part, file, value) => {
        if (part === "venue") return this.venue.store.fileIssue(file, value);
        if (file !== "show.json") return this.show.fileIssue(file, value);
        const settings = ShowSettingsSchema.safeParse(value);
        // a show.json that does not read stops the show from opening
        return settings.success ? undefined : { why: unreadableWhy(settings.error), fatal: true };
      },
    };
  }

  /** Read one committed view of the show, including its buffered live levels. */
  exportArchive(withVenue: boolean): Uint8Array {
    this.show.assertAvailable();
    return withArchivePacker(this.definitionDirs(this.config.venue), pack => {
      this.show.flushLive();
      return pack({
        dataRoot: this.dataRoot,
        show: { id: this.config.show, dir: this.show.root, extra: this.showExtra() },
        venue: withVenue ? { id: this.config.venue, dir: this.venue.store.root } : undefined,
      });
    });
  }

  /** What restoring an archive would change (show, venue, definitions); nothing is written. */
  previewArchive(bytes: Uint8Array, fixtures: FixturePolicy = "missing"): RestorePreview {
    return previewRestore(readArchive(bytes), this.restoreTargets(), fixtures);
  }

  /**
   * Replaces the current show (and venue, when the archive has one), after copying them to the
   * backups, and merges the archive's fixture definitions into the library as the policy says.
   * `keepMachine`: intentions of the archive (ids) whose twin of this machine is kept instead (T15b).
   */
  private restoreArchive(bytes: Uint8Array, fixtures: FixturePolicy = "missing", keepMachine: readonly string[] = []): RestoreResult & { manifest: ReturnType<typeof readArchive>["manifest"] } {
    this.show.assertAvailable();
    const content = readArchive(bytes);
    const restored = applyRestore(content, this.restoreTargets(), fixtures, restoreBackupDir(this.dataRoot), keepMachine, {
      beforeWrite: () => {
        this.runtime.flushHeld(); // back up held heads in their current positions (T26)
        this.runtime.stopAll();
      },
      reload: () => this.reloadFromDisk(),
    });
    return { manifest: content.manifest, ...restored };
  }

  /** Sends MIDI feedback for state changes (all of it with `full`); silent on standby, where QLC+ holds the controllers. */
  syncMidiFeedback(full = false): void {
    if (this.show.quarantined) return;
    this.midi.syncFeedback(full);
  }

  /** Give the calibration gesture up to 100 ms to reach a newly rendered and published frame. */
  private nextFrame(): Promise<boolean> {
    return this.engine.waitForNextFrame();
  }

  private publish(type: string, payload: unknown): void {
    this.opts.eventBus.publish({ pluginId: this.id, type, payload, timestamp: Date.now() });
  }

  state(): { show: { id: string; name: string }; showGeneration: string; showSession: string; midiShowSession: string; blackout: boolean; universes: number; discovery: string; standby: boolean; outputUnavailable: boolean; foreignSources: string[]; foreignLocal: string[]; program: string | null; parked: number; panicUndo: boolean; liveAi: boolean; grandMaster: number; grandMasterSmoothed: boolean; motionLock: MotionLockSummary; movingHeads: { total: number; frozen: number; hard: number } } {
    this.show.assertAvailable();
    return {
      show: { id: this.config.show, name: this.runtime?.settings.name ?? this.config.show },
      showGeneration: this.showGeneration,
      showSession: this.showSession,
      midiShowSession: this.midiShowSession,
      program: this.runtime?.activeProgram ?? null,
      blackout: this.engine.isBlackout(),
      universes: this.config.universes,
      discovery: this.router.stats.discovery,
      standby: this.router.isStandby(),
      // the output could not bind its address at start: nothing is sent, whatever the standby says
      outputUnavailable: this.router.failure !== undefined,
      foreignSources: this.router.foreignSources().map((f) => f.ip),
      // another instance or QLC+ on this very computer: said as such, it is not a stranger on the network
      foreignLocal: this.router.foreignSources().filter((f) => f.local).map((f) => f.ip),
      // channels forced from the DMX console: over the show until released, so said on every page
      parked: this.engine.parkedCount(),
      // a Panic pressed by mistake can be undone for a minute: the Live shows « ↶ Revenir » meanwhile
      panicUndo: this.runtime?.panicUndoUntil() !== undefined,
      // AI clients may touch up the service live: said on every page while it is so
      liveAi: Boolean(this.runtime?.settings.liveAi),
      grandMaster: this.runtime?.settings.grandMaster ?? 1,
      grandMasterSmoothed: Boolean(this.runtime?.settings.grandMasterSmoothing),
      // « Figer les lyres » (T26): said on every page; `effective` is the strictest level a moving head is under (the
      // badge: a head frozen hard under a soft global lock is « everything frozen » for it)
      motionLock: motionLockSummary(this.runtime),
      // the installed moving heads and how many of them are frozen (effective level not off): the top bar shows its
      // « Figer les lyres » button only where the venue has heads, and says when only some are frozen
      movingHeads: movingHeadsSummary(this.runtime),
    };
  }

  /**
   * The account a credential belongs to, for per-account quotas: all of a user's sessions are one account, the master
   * token another. Without the account service, an opaque hash of the credential (never the credential itself).
   */
  private callerOf(credential: string): string {
    return this.opts.auth?.accountOf?.(credential) ?? `key:${createHash("sha256").update(credential, "utf8").digest("base64url").slice(0, 16)}`;
  }

  /** Invokes a command for a caller identified by its credential (HTTP, WS, OSC…). */
  invoke(name: string, args: unknown, origin: Origin, credential?: string, connection?: string, binary?: CommandContext["binary"]): Promise<unknown> {
    return this.invokeForCaller(name, args, origin, credential, connection, binary);
  }

  private invokeForCaller(name: string, args: unknown, origin: Origin, credential?: string, connection?: string, binary?: CommandContext["binary"], lifetime?: AbortSignal): Promise<unknown> {
    const who = this.opts.auth?.nameOf(credential);
    const role = this.opts.auth?.roleOf(credential)?.id;
    const ctx: CommandContext = { origin, binary, can: (right) => (this.opts.auth ? this.opts.auth.can(credential, right) : true), ...(who ? { who } : {}), ...(role ? { role } : {}), ...(connection ? { connection } : {}), ...(credential ? { caller: this.callerOf(credential) } : {}) };
    const auth = this.opts.auth;
    if (auth && (origin === "ui" || origin === "cli") && name.startsWith("library.edit.audition.")) {
      this.auditionReaders.set(ctx, required => {
        if (connection && (!lifetime || lifetime.aborted)) return;
        return auth.auditionSession(credential, connection, required);
      });
    }
    return this.commands.invoke(name, args, ctx);
  }

  /** Saves what is playing, for a resume after a restart. */
  saveLive(): void {
    if (this.show.quarantined) return;
    const s = this.songs?.state;
    try {
      this.liveFile.save({ show: this.config.show, ...this.runtime.captureRoots(), blackout: this.engine.isBlackout(), setlist: s?.setlist, song: s?.song, section: s?.section, program: this.runtime.activeProgram });
    } catch (err) {
      console.warn("sauvegarde de l'état en direct :", (err as Error).message);
    }
  }

  /** Restores a recent live state (crash or quick restart during a service). */
  private resumeLive(): boolean {
    const snap = this.liveFile.load(this.config.show);
    if (!snap) return false;
    // A clean stop with nothing playing saves an empty state: it must not win over the startup snapshot.
    if (!snap.looks.length && !snap.blackout && !snap.song && !snap.section) return false;
    if (snap.program && this.runtime.programs.get(snap.program)) this.runtime.selectProgram(snap.program);
    this.runtime.restoreRoots(snap, { origin: "system" });
    const looks = this.runtime.activeLooks();
    this.engine.setBlackout(snap.blackout);
    // a setlist deleted since (by hand on the disk, or before a stop that did not save) is not put back on the stage
    if (this.songs) Object.assign(this.songs.state, { setlist: snap.setlist && this.songs.setlists.get(snap.setlist) ? snap.setlist : undefined, song: snap.song, section: snap.section });
    this.resumed = { looks, blackout: snap.blackout, song: snap.song, section: snap.section };
    console.warn(`Reprise après redémarrage : ${looks.length} look(s)${snap.blackout ? ", Blackout actif" : ""}${snap.song ? `, chant ${snap.song}` : ""}.`);
    return true;
  }

  /** Recalls the open show's startup snapshot (output standby is not touched: the state is applied, nothing is sent on standby). */
  private recallStartup(): void {
    try {
      const done = recallStartupSnapshot(this.engine, this.runtime);
      if (!done) return;
      console.warn("missing" in done ? `Instantané de démarrage introuvable, ignoré : ${done.missing}.` : `Instantané de démarrage rappelé : ${done.name}`);
    } catch (err) {
      console.warn("instantané de démarrage :", (err as Error).message);
    }
  }

  async start(): Promise<void> {
    this.show.assertAvailable();
    this.migrateIntentionRefs(); // the show's words by name become ids, now and at each load (T15b)
    if (this.opts.standby !== undefined) await this.configCell.save();
    if (!this.resumeLive()) this.recallStartup(); // a recent crash resume wins over the startup snapshot
    this.loopDelay.start();
    await this.startOutput();
    if (this.router.isStandby()) console.warn("Sortie en veille : rien n'est envoyé aux nodes (Réglages → Reprendre la main, ou light serve --live).");
    this.engine.start();
    await this.hub.start();
    await this.osc.start().catch((err: Error) => console.warn(`OSC indisponible sur le port ${this.config.osc.port} : ${err.message}`));
    await this.sync.startOs2l();
    this.midi.startClock();
    await this.ableset.start();
    let lastState = "";
    let ticks = 0;
    this.tempoTimer = setInterval(() => {
      this.sync.handBackToMidi();
      this.publish("tempo", this.tempo.state());
      // Output state (standby, other Art-Net sources) changes without commands: check it every second.
      if (++ticks % 4) return;
      this.saveLive();
      if (ticks % 20 === 0) this.saveActivity(); // every 5 s at most, when something happened
      const state = this.state();
      const key = JSON.stringify(state);
      if (key !== lastState) this.publish("state", state);
      lastState = key;
    }, 250);
    this.tempoTimer.unref();
    // the day's automatic backup (data/retention.ts): a first look a few minutes in, then every hour
    this.backups.start(() => this.autoBackup());
    this.started = true;
  }

  /**
   * Opens the output sockets. An address that cannot be bound leaves the output cut and the server starting, so that the
   * address can be corrected in the interface; `output.onBindFailure: "stop"` fails the start instead.
   */
  private async startOutput(): Promise<void> {
    try {
      await this.router.start({ discovery: this.config.discovery });
    } catch (error) {
      const message = outputFailureMessage(this.router.failure, (error as Error).message);
      if (this.config.output.onBindFailure === "stop") throw new Error(message, { cause: error });
      console.warn(`${message} ${say("Corrigez l’adresse dans Réglages → Sortie, puis redémarrez.", "Correct the address in Settings → Output, then restart.")}`);
    }
  }

  /** Writes the day's automatic backup when due, and prunes old copies; never stops the show for it. */
  autoBackup(now = new Date()): string | undefined {
    if (this.show.quarantined) return;
    return this.backups.run(now);
  }

  /** Writes the activity log when it changed (also called by the CLI, which runs commands in its own process). */
  saveActivity(): void {
    if (this.show.quarantined) return;
    writeActivity(this.activity, activityFile(this.dataRoot));
  }

  async stop(): Promise<void> {
    const stopping = this.engine.stop();
    if (this.tempoTimer) clearInterval(this.tempoTimer);
    this.loopDelay.stop();
    this.saveActivity();
    this.backups.stop();
    if (this.started) this.saveLive();
    this.show.flushLive();
    this.runtime.flushHeld(); // the pad's last move under a soft lock, still within its second (T26)
    this.osc.stop();
    this.midi.stopClock();
    await this.ableset.stop();
    await this.link.stop();
    await this.sync.stopOs2l();
    await this.hub.stop();
    const stopped = await stopping;
    this.router.stop();
    this.started = false;
    if (stopped === "restoration-failed") throw new Error(say("Arrêt DMX sans restitution confirmée du rendu protégé.", "DMX stopped without confirming restoration of the guarded output."));
  }

  async getHealth(): Promise<PluginHealth> {
    if (this.show.quarantined) return { status: "ERROR", errorMessage: this.show.quarantineReason };
    const s = this.router.stats;
    const failure = this.router.failure;
    const status = !this.started ? "ERROR" : failure || s.discovery === "unavailable" ? "DEGRADED" : "HEALTHY";
    const rtpError = this.hub.status().rtp.error;
    const warnings = [...(this.hub.localAvailable ? [] : [`MIDI local indisponible : ${this.hub.localError}`]), ...(rtpError ? [`RTP-MIDI indisponible : ${rtpError}`] : [])];
    return {
      status,
      detail: { frames: this.engine.frames, packets: s.packetsSent, errors: s.errors, discovery: s.discovery, nodes: this.router.registry.list().length },
      ...(failure ? { errorMessage: outputFailureMessage(failure, failure.error) } : {}),
      ...(s.discovery === "unavailable" ? { errorMessage: say(`découverte Art-Net indisponible (port 6454 occupé ?) : ${s.discoveryError}`, `Art-Net discovery unavailable (port 6454 taken?): ${s.discoveryError}`) } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /** What a model needs before its first call: safety, cheap reads, safe edits, where to look (docs/specs/mcp.md). */
  getInstructions(): string {
    return LIGHT_INSTRUCTIONS;
  }

  toolRight(name: string): string | undefined {
    return this.commands.list().find((d) => toolName(d.name) === name)?.right;
  }

  registerTools(server: McpServer): void {
    registerMcpResources(server, { commands: this.commands, runtime: this.runtime, venue: this.venue, engine: this.engine, router: this.router, tempo: this.tempo, auth: this.opts.auth });
    for (const p of PROMPTS) {
      server.registerPrompt(p.name, { title: p.title, description: p.description, argsSchema: promptArgs(p) }, (args: Record<string, string | undefined>) => ({
        messages: [{ role: "user" as const, content: { type: "text" as const, text: p.text(args ?? {}) } }],
      }));
    }
    for (const def of this.commands.list()) {
      const shape = argsShape(def);
      server.registerTool(
        toolName(def.name),
        { title: def.title, description: def.description, inputSchema: shape, annotations: toolHints(def) },
        async (args: unknown, extra: { authInfo?: { token: string } }) => {
          try {
            // Over HTTP every call carries its caller (core/gateway.ts) and is checked against their
            // role; over stdio the client launched the server itself and may do everything.
            const token = extra?.authInfo?.token;
            const can = (right: string) => token === undefined || !this.opts.auth || this.opts.auth.can(token, right);
            const who = token === undefined ? "stdio" : this.opts.auth?.nameOf(token);
            const role = token === undefined ? undefined : this.opts.auth?.roleOf(token)?.id;
            const result = await this.commands.invoke(def.name, args, { origin: "mcp", can, ...(who ? { who } : {}), ...(role ? { role } : {}), ...(token !== undefined ? { caller: this.callerOf(token) } : {}) });
            return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { ok: true }, null, 2) }] };
          } catch (err) {
            return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
          }
        },
      );
    }
  }

  async getToolCatalogue(): Promise<PluginToolCatalogue> {
    const defs = this.commands.list();
    const domain = (d: CommandDef) => d.name.split(".")[0]!;
    const groups = [...new Set(defs.map(domain))].map((id) => ({ id, label: id, description: `Commandes ${id}` }));
    const profile = (id: "setup" | "design" | "live", label: string) => ({
      id,
      label,
      description: `Outils du profil ${label}`,
      groups: [...new Set(defs.filter((d) => d.profiles?.includes(id)).map(domain))],
    });
    return {
      pluginId: this.id,
      groups,
      tools: defs.map((d) => ({ name: toolName(d.name), title: d.title, summary: summarizeDescription(d.description), group: domain(d), bytes: d.description.length, readOnly: Boolean(d.readOnly) })),
      profiles: [profile("setup", "installation"), profile("design", "conception"), profile("live", "spectacle"), { id: "full", label: "tout", description: "Tous les outils", groups: groups.map((g) => g.id) }],
    };
  }

  getConfigSchema(): object {
    return z.toJSONSchema(LightConfigSchema, { io: "input", reused: "inline", unrepresentable: "any" });
  }

  getConfig(): unknown {
    return structuredClone(this.config);
  }

  async setConfig(config: unknown): Promise<void> {
    const next = LightConfigSchema.parse(config);
    if (next.universes !== this.config.universes) throw new HttpError(409, say("changer le nombre d'univers demande un redémarrage", "changing the number of universes needs a restart"));
    if (next.show !== this.config.show || next.venue !== this.config.venue) this.runtime.onAuditionInvalidated?.();
    await this.commitOutputConfig(next.output, () => this.configCell.put(next));
    await this.configCell.save();
  }

  getInstallMachine(): InstallMachine | undefined {
    this.installationMachine ??= this.opts.installMachine?.(this);
    return this.installationMachine;
  }

  getInstallationConfig(): LightConfig {
    return structuredClone(this.configCell.persisted());
  }

  reserveInstallationOutput(): () => void {
    if (this.installationOutputReserved) throw new HttpError(409, say("Une modification des sorties de l’installation est en cours.", "An installation output change is in progress."));
    this.installationOutputReserved = true;
    return () => { this.installationOutputReserved = false; };
  }

  private async changeOutput(change: () => undefined, intent?: "resume" | "installation-resume"): Promise<void> {
    const check = (): void => {
      if (intent === "resume" && this.installationOutputReserved && this.router.isStandby()) throw new HttpError(409,
        say("Attendez la fin de la modification des sorties avant de reprendre.", "Wait for the installation output change before resuming."));
    };
    check();
    if (!this.guardedOutput) { change(); return; }
    if (await this.guardedOutput.reconfigure(() => { check(); change(); }, intent ? "resume" : undefined) !== "restored") {
      throw new HttpError(409, say("La restitution DMX a échoué. La configuration de sortie est conservée.", "DMX restoration failed. Output configuration was retained."));
    }
  }

  private async commitOutputConfig(output: LightConfig["output"], commit: () => void, intent: "resume" | "installation-resume" = "resume"): Promise<InstallationLightEffect> {
    const entering = output.standby && !this.config.output.standby;
    if (output.standby) this.router.setStandby(true);
    if (entering) this.configCell.put({ ...this.config, output: { ...this.config.output, standby: true } });
    // Standby already released the old destinations. Keep it across restart even if the
    // requested route can no longer receive a guarded return or this whole-config edit goes stale.
    const revision = this.configCell.revision;
    const assertCurrent = (): void => {
      if (revision !== this.configCell.revision) throw new HttpError(409,
        say("La configuration a changé pendant la restitution DMX. Relisez les réglages.", "The configuration changed during DMX restoration. Read the settings again."));
    };
    const retainedStandby = entering && (this.started || this.guardedOutput !== undefined);
    if (retainedStandby) {
      await this.configCell.save();
      assertCurrent();
    }
    if (isDeepStrictEqual(this.config.output, output)) commit();
    else await this.changeOutput(() => {
      assertCurrent();
      this.applyOutput(output);
      commit();
    }, output.standby ? undefined : intent);
    return { retainedStandby, outputMuted: this.router.isStandby() };
  }

  private applyOutput(output: LightConfig["output"]): void {
    const standby = this.router.isStandby();
    this.router.setConfig({ ...output, standby });
    if (standby !== output.standby) this.router.setStandby(output.standby);
    this.engine.requestFrame();
  }

  async applyInstallationConfig(config: LightConfig): Promise<InstallationLightEffect> {
    this.show.assertAvailable();
    return this.commitOutputConfig(this.configCell.installationOutput(config), () => this.configCell.stageInstallation(config), "installation-resume");
  }

  /** The served downloads (export.download): the token in the path is the only proof, no bearer header. */
  registerPublicHttpRoutes(router: Router): void {
    registerDownloadRoute(router, this.downloads);
  }

  registerHttpRoutes(router: Router): void {
    router.use((_req, _res, next) => {
      const reason = this.show.quarantineReason;
      if (reason) return next(new HttpError(503, reason));
      next();
    });
    const credential = (req: Request) => this.opts.auth?.bearerOf(req);
    registerInstallRoutes(router, (req) => !this.opts.auth || this.opts.auth.can(credential(req), "auth:admin"), (req, name, args, binary) => this.invoke(name, args, req.get("x-light-origin") === "cli" ? "cli" : "ui", credential(req), undefined, binary));
    router.get("/openapi.json", (_req: Request, res: Response) => res.json(openApiDocument(this.commands.list(), getPackageVersion())));
    router.get("/commands", (_req: Request, res: Response) => {
      res.json(this.commands.list().map((d) => ({ name: d.name, title: commandTitle(d), description: d.description, right: d.right, readOnly: Boolean(d.readOnly), schema: z.toJSONSchema(d.schema, { io: "input", reused: "inline", unrepresentable: "any" }) })));
    });
    router.post("/commands/:name", async (req: Request, res: Response) => {
      try {
        // A continuous gesture may outlive the show it was armed on. The guarded commands run synchronously.
        const generation = req.get("x-light-show-generation");
        if (generation !== undefined && (this.gamepadTargetChanges > 0 || generation !== this.showGeneration)) {
          res.status(409).json({ ok: false, error: say("Le pilotage doit être réactivé.", "Control needs to be enabled again.") });
          return;
        }
        const session = req.get("x-light-show-session");
        if (session !== undefined && session !== this.showSession) {
          res.status(409).json({ ok: false, error: say("Le show ou le lieu ouvert a changé.", "The active show or venue has changed.") });
          return;
        }
        // The synchronous library and patch reads belong to the active session at dispatch.
        res.setHeader("x-light-show-session", this.showSession);
        // the CLI says so (activity log); anything else over HTTP is the interface or a script
        const origin = req.get("x-light-origin") === "cli" ? "cli" : "ui";
        // the live connection it came over, if any: read from the transport, never from the request
        res.json({ ok: true, result: await this.invokeForCaller(String(req.params.name), req.body, origin, credential(req), wsConnectionOf(req), undefined, wsLifetimeOf(req)) });
      } catch (err) {
        const status = err instanceof CommandError ? { unknown: 404, invalid: 400, forbidden: 403, failed: 422 }[err.code] : 500;
        res.status(status).json({ ok: false, error: err instanceof Error ? err.message : String(err), detail: err instanceof CommandError ? err.detail : undefined });
      }
    });
    router.get("/state", (_req, res) => res.json(this.state()));
    router.get("/archive", (req: Request, res: Response) => {
      if (!this.opts.auth?.can(credential(req), "show:write") && this.opts.auth) throw new HttpError(403, say("droit requis : show:write", "right required: show:write"));
      let zip: Uint8Array;
      try { zip = this.exportArchive(req.query.venue !== "0"); }
      catch (error) {
        if (error instanceof WriterBusyError) throw new HttpError(409, error.message);
        throw error;
      }
      // the same name as the download link, escaped the same way (RFC 6266); a ZIP inside, but typed as an opaque file
      // after attachment(): WebKit would save it as .lightshow.zip (see OWN_EXTENSION_TYPE)
      res.attachment(attachmentFileName(`${this.config.show}.lightshow`));
      res.setHeader("content-type", OWN_EXTENSION_TYPE);
      res.send(Buffer.from(zip));
    });
    router.post("/archive", express.raw({ type: () => true, limit: "64mb" }), (req: Request, res: Response) => {
      if (this.opts.auth && !this.opts.auth.can(credential(req), "show:write")) throw new HttpError(403, say("droit requis : show:write", "right required: show:write"));
      const policy = FixturePolicySchema.safeParse(req.query.fixtures ?? "missing");
      if (!policy.success) throw new HttpError(400, say("fixtures : missing, replace ou none", "fixtures: missing, replace or none"));
      const bytes = new Uint8Array(req.body as Buffer);
      try {
        readArchive(bytes);
      } catch (err) {
        throw new HttpError(400, say(`archive illisible : ${(err as Error).message}`, `unreadable archive: ${(err as Error).message}`));
      }
      // preview: what restoring would change, nothing written
      if (req.query.dryRun === "1") return void res.json(this.previewArchive(bytes, policy.data));
      // keepMachine: the archive's intentions (ids, comma separated) whose twin of this machine is kept (T15b)
      const keep = typeof req.query.keepMachine === "string" ? req.query.keepMachine.split(",").filter(Boolean) : [];
      res.json({ restored: true, ...this.restoreArchive(bytes, policy.data, keep) });
    });
  }

  /** A browser's Web MIDI relay is a sustained flow: past its own rate a message is dropped, the connection kept (until far past it). */
  liveLossyRoutes(): readonly string[] {
    return ["commands/midi.in"];
  }

  liveLossyLimits(): { ratePerSecond: number; burst: number; uncappedFlood: boolean } {
    return this.config.midi.webMidiRelay;
  }

  /** A Web MIDI batch dropped (its rate exceeded): counted, and said on the MIDI page's monitor. */
  liveRequestDropped(): void {
    this.midi.dropped();
  }

  /** A browser's connection closed: the Web MIDI inputs it relayed go (as the « web » port-loss setting says). */
  liveConnectionClosed(id: string): void {
    this.midi.clientClosed(id);
    // a flash held on a screen is released as a pad whose input is gone: through the command, so every screen and LED follows
    for (const group of this.runtime.dropFlashHolder(id)) void this.commands.invoke("group.flash", { id: group, on: false }, systemContext()).catch((e: Error) => console.warn(`[light] flash of ${group} not released:`, e.message));
  }

  liveTopics(): Record<string, LiveTopic> {
    let lastPreview = "";
    let lastPreviewAt = 0;
    let lastParked: string | undefined; // undefined: nothing sent yet, so even "no forced channel" goes out once
    const universesParam = z.object({ universes: z.array(z.number().int().min(1).max(this.config.universes)).min(1).max(16) });
    return {
      dmx: {
        channel: "stream",
        source: "frame",
        compress: false,
        subscribe: (params) => {
          const p = universesParam.parse(params ?? { universes: [1] });
          const universes = [...new Set(p.universes)].sort((a, b) => a - b);
          return { key: universes.join(","), params: { universes }, ack: { universes } };
        },
        encode: (payload, params) => {
          const { buffers } = payload as { buffers: Uint8Array[] };
          const { universes } = params as { universes: number[] };
          return { universes: universes.map((u) => [u, buffers[u - 1]!.slice()]) };
        },
      },
      /** Live 2D preview: screen colour of every fixture head, the strobing fixtures and where beams go, read from the output; on change (and every second). */
      preview: {
        channel: "stream",
        source: "frame",
        encode: (payload) => {
          const { buffers } = payload as { buffers: Uint8Array[] };
          const update = { fixtures: this.venue.displayColors(buffers), strobe: this.venue.strobing(buffers), beams: this.venue.beams(buffers, this.runtime.zones.list()) };
          const key = JSON.stringify(update);
          const now = Date.now();
          if (key === lastPreview && now - lastPreviewAt < 1000) return null; // unchanged: once a second for late subscribers
          lastPreview = key;
          lastPreviewAt = now;
          return update;
        },
      },
      /**
       * What the DMX console forces, per universe (`{ universes: { "1": { "10": 200 } } }`, those with none left out), whenever it
       * changes (dmx.set, dmx.release, a release of everything) and once at every subscription: the consoles show this, whoever forced.
       */
      parked: {
        channel: "control",
        source: "frame",
        subscribe: () => {
          lastParked = undefined; // the next frame sends the state, to the new subscriber too
          return { key: "all", params: {} };
        },
        encode: () => {
          const universes = this.engine.parkedAll();
          const key = JSON.stringify(universes);
          if (key === lastParked) return null;
          lastParked = key;
          return { universes };
        },
      },
      state: { channel: "control" },
      nodes: { channel: "control" },
      command: { channel: "control" },
      midi: { channel: "control" },
      tempo: { channel: "control" },
      rules: { channel: "control" },
      /** Smoothed faders on their way: the level each one sends (groups-masters.md, « Lissage »). */
      glide: { channel: "control" },
      /**
       * Why each moving head is where it is (position.list's report), on a change of layer, owner, lock, rest or glide
       * start/end (engine-effects-timing.md, « Couche Mouvement »). Not a position feed: sent, position and remainingMs
       * are those of the message's moment and are not followed (read position.list, or the light:dmx stream).
       */
      motion: { channel: "control" },
      song: { channel: "control" },
    };
  }
}
