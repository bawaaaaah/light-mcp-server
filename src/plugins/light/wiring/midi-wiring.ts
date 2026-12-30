/**
 * MIDI in the light plugin (docs/specs/midi.md): the hub and its ports, the show's mappings turned into commands,
 * the journal of what each message did, and the feedback that keeps the controllers' LEDs on the real state.
 */
import { MidiProfileSchema, registerMidiCommands, type MidiProfile, type PortLoss } from "../commands/midi-commands.js";
import type { CommandRegistry } from "../commands/registry.js";
import type { DmxEngine } from "../engine/dmx-engine.js";
import { MidiHub, type HubMessage, type MidiSource } from "../midi/hub.js";
import { argText, ccFeedbackKey, MappingSchema, type Mapping, type MappingOutput, type MidiMapper, type ReleaseCause } from "../midi/mapping.js";
import { positionAxisOf } from "../midi/position-axis.js";
import type { MidiMessage } from "../midi/parse.js";
import type { OutputRouter } from "../output/output-router.js";
import { publishedPosition } from "../show/position-output.js";
import type { ShowRuntime } from "../show/runtime.js";
import { ClockOut } from "../timing/clock-out.js";
import type { TempoClock } from "../timing/tempo.js";
import type { Collection, FolderStore } from "../data/store.js";
import type { LoopDelay } from "../../../core/loop-delay.js";
import { say } from "../../../core/lang.js";
import type { ConfigCell, ConfigSection, LightConfig } from "../light-config.js";
import { frozenFor } from "../show/motion-summary.js";

const MIDI_JOURNAL_SIZE = 300;
const POSITION_FEEDBACK_INTERVAL_MS = 40;

/** How many closed browser connections are remembered, to refuse their late requests. */
const CLOSED_CLIENTS_KEPT = 256;

/** The kind of input a port name is (the hub names them so). */
const sourceOf = (port: string): MidiSource => (port.startsWith("Web MIDI") ? "web" : port.startsWith("RTP · ") ? "rtp" : "local");

export interface MidiJournalEntry {
  at: number;
  port: string;
  source: string;
  /** The message, or a release made outside one, with its cause. */
  msg: MidiMessage | { type: "release"; cause: ReleaseCause };
  /** The mappings it matched (a note off in latch matches and does nothing). */
  matched: { id: string; label: string; mode: string }[];
  calls: { command: string; target: string; ok: boolean; error?: string }[];
  /** From its arrival in the handler to its commands done, in ms. */
  ms: number;
}

/** The ports of the active MIDI profile, as the hub takes them. */
export function activeMidiProfile(midi: LightConfig["midi"]): { inputs: string[]; feedbackOutput?: string; clockOutput?: string; rtp: MidiProfile["rtp"] } {
  const p = midi.profiles[midi.active] ?? MidiProfileSchema.parse({});
  return { inputs: p.inputs, feedbackOutput: p.feedbackOutput, clockOutput: p.clockOutput, rtp: p.rtp };
}

export interface MidiWiringDeps {
  commands: CommandRegistry;
  engine: DmxEngine;
  router: OutputRouter;
  runtime: ShowRuntime;
  show: FolderStore;
  mapper: MidiMapper;
  tempo: TempoClock;
  loopDelay: LoopDelay;
  /** The MIDI profiles and the active one. */
  config: ConfigSection<"midi">;
  configureWebMidi: ConfigCell["configureWebMidi"];
  /** The tap tempo's machine setting. */
  tempoConfig: ConfigSection<"tempo">;
  /** Test seam: no native MIDI. */
  midiNative?: null;
  publish: (type: string, payload: unknown) => void;
  /** The plugin's state, published when a Program Change selects a rule program. */
  state: () => unknown;
  showSession: () => string;
}

/**
 * Opens the show's mappings and the hub, listens to it and registers the midi.* commands (in this order: the
 * mappings are loaded before the first message can come).
 */
export class MidiWiring {
  readonly hub: MidiHub;
  readonly mappings: Collection<Mapping>;
  /** The last MIDI messages and what each did (midi.journal, the MIDI page's monitor). */
  private readonly journal: MidiJournalEntry[] = [];
  /** The light's tempo as MIDI clock, to the profile's clock output (none set: nothing is sent). */
  private readonly clockOut = new ClockOut(() => this.deps.tempo.state(), (bytes) => this.hub.sendClock(bytes));
  private clockTimer: NodeJS.Timeout | undefined;
  /** Which input the tempo follows. */
  /** Web MIDI requests (batches) dropped past their rate (since the server started), and those not yet said on the monitor. */
  private droppedTotal = 0;
  private droppedUnsaid = 0;
  private droppedTimer: NodeJS.Timeout | undefined;
  /** The browsers' connections said closed (the last ones): a request still on its way from one holds nothing again. */
  private readonly closedClients = new Set<string>();
  /** True while a profile change closes inputs: their releases are journalled as the profile's. */
  private closingForProfile = false;

  private positionFeedbackMappings: readonly Mapping[] | undefined;
  private positionFeedbackTargets: Mapping[] = [];
  private positionFeedbackGeneration: number | undefined;
  private readonly sentPositions = new Map<string, number>();
  private nextPositionFeedback = -Infinity;

  constructor(private readonly deps: MidiWiringDeps) {
    const { commands, show, mapper, config, publish } = deps;
    const mappings = show.collection("mappings", MappingSchema);
    this.mappings = mappings;
    mapper.setMappings(mappings.list());
    const hub = new MidiHub(activeMidiProfile(config.get()), deps.midiNative === null ? { native: null } : {});
    this.hub = hub;
    deps.engine.onFrame((now) => this.syncPositionFeedback(now));
    hub.on("message", (m: HubMessage) => this.onMessage(m));
    hub.on("ports", () => publish("midi", { status: hub.status() }));
    hub.on("warning", (w: string) => publish("midi", { warning: w }));
    // a port gone (by itself, or closed by a profile change): the wheels it had pushed are forgotten, what they held
    // released unless kept for that kind of input (docs/specs/midi.md, « Pitch bend »); a release made outside a message
    // runs as a message's would, and goes to the journal and the monitor with its cause
    mapper.onRelease = (out, cause, port) => {
      const started = performance.now();
      const why: ReleaseCause = cause === "mapping" ? "mapping" : this.closingForProfile ? "profile" : "input";
      this.record({ at: Date.now(), port, source: sourceOf(port), msg: { type: "release", cause: why }, matched: out.matched, calls: [], ms: 0 }, this.run(out, "midi"), started);
    };
    hub.on("inputClosed", (port: string, source: MidiSource, client?: string) => mapper.forgetPort(port, this.releasesOnLoss(source), client));
    registerMidiCommands(commands, {
      journal: () => this.journal,
      loopDelay: () => deps.loopDelay.stats(),
      hub,
      mapper,
      mappings,
      tempo: deps.tempo,
      profiles: () => config.get().profiles,
      activeProfile: () => config.get().active,
      selectProfile: async (name) => {
        const midi = config.get();
        if (!midi.profiles[name]) throw new Error(say(`profil inconnu : ${name}`, `unknown profile: ${name}`));
        config.put({ ...midi, active: name });
        await this.changeProfile(); // only the inputs it closes let their wheels go
        await config.save();
      },
      saveProfile: async (name, profile) => {
        const midi = config.get();
        config.put({ ...midi, profiles: { ...midi.profiles, [name]: profile } });
        if (name === config.get().active) await this.changeProfile();
        await config.save();
      },
      tempoPolicy: () => deps.tempoConfig.get(),
      setTempoPolicy: async (policy) => {
        deps.tempoConfig.put(policy);
        await deps.tempoConfig.save();
        return policy;
      },
      webMidiRelay: () => config.get().webMidiRelay,
      setWebMidiRelay: deps.configureWebMidi,
      portLoss: () => this.portLoss(),
      clientOpen: (client) => !this.closedClients.has(client),
      webMidiDropped: () => this.droppedTotal,
      showSession: deps.showSession,
      setPortLoss: async (portLoss) => {
        config.put({ ...config.get(), portLoss });
        await config.save();
      },
    });
  }

  /** What a wheel holding an action does when its input goes, by kind of input. */
  private portLoss(): PortLoss {
    return this.deps.config.get().portLoss;
  }

  private releasesOnLoss(source: MidiSource): boolean {
    return this.portLoss()[source === "rtp" ? "rtp" : source === "web" ? "web" : "local"] === "release";
  }

  /** A Web MIDI request (a batch) dropped: counted, said on the monitor at most once a second (a flood must not flood it too). */
  dropped(): void {
    this.droppedTotal++;
    this.droppedUnsaid++;
    if (this.droppedTimer) return;
    this.droppedTimer = setTimeout(() => {
      this.droppedTimer = undefined;
      const n = this.droppedUnsaid;
      this.droppedUnsaid = 0;
      // a plain string, as the hub's own warnings: a timer has no request, so no client's language to answer in
      this.deps.publish("midi", { warning: `${n} lot(s) Web MIDI jeté(s) : flux trop rapide` });
    }, 1000);
    this.droppedTimer.unref();
  }

  /** A browser's connection closed (a tab closed, the browser cut from the network): the Web MIDI inputs it relayed go. */
  clientClosed(client: string): void {
    this.closedClients.add(client);
    if (this.closedClients.size > CLOSED_CLIENTS_KEPT) this.closedClients.delete(this.closedClients.values().next().value!);
    this.deps.mapper.forgetClient(client, this.releasesOnLoss("web"));
  }

  /**
   * The active profile applied: the inputs it no longer watches close, and their wheels let go as their kind says. The hub
   * closes them as the call starts (before its first wait), so only they are marked as the profile's.
   */
  private async changeProfile(): Promise<void> {
    this.closingForProfile = true;
    let applied: Promise<void>;
    try {
      applied = this.hub.setConfig(activeMidiProfile(this.deps.config.get()));
    } finally {
      this.closingForProfile = false;
    }
    await applied;
  }

  /** In the journal at once, in the order of arrival; to the monitor once its commands are done, with their outcome. */
  private record(entry: MidiJournalEntry, calls: Promise<MidiJournalEntry["calls"][number]>[], started: number): void {
    this.journal.push(entry);
    if (this.journal.length > MIDI_JOURNAL_SIZE) this.journal.shift();
    void Promise.all(calls).then((done) => {
      entry.calls = done;
      entry.ms = Math.round((performance.now() - started) * 100) / 100;
      this.deps.publish("midi", { monitor: entry });
    });
  }

  /** Every millisecond: a clock every ~21 ms at 120 BPM, measured within ±1 ms of its time. */
  startClock(): void {
    this.clockTimer = setInterval(() => activeMidiProfile(this.deps.config.get()).clockOutput && this.clockOut.tick(), 1);
    this.clockTimer.unref();
  }

  stopClock(): void {
    if (this.clockTimer) clearInterval(this.clockTimer);
  }

  /** Coalesces position changes from published DMX frames, never from incoming MIDI. */
  private syncPositionFeedback(now: number): void {
    const { engine, router, runtime, mapper, show } = this.deps;
    const generation = !router.isStandby() && !show.quarantined ? this.hub.feedbackGeneration : undefined;
    const mappings = mapper.list();
    const mappingsChanged = mappings !== this.positionFeedbackMappings;
    if (mappingsChanged) {
      this.positionFeedbackMappings = mappings;
      const used = new Map<number, number>();
      for (const mapping of mappings) {
        const key = ccFeedbackKey(mapping);
        if (key !== undefined) used.set(key, (used.get(key) ?? 0) + 1);
      }
      // A show loaded from disk or restored can contain colliding destinations despite the editor's validation.
      this.positionFeedbackTargets = mappings.filter((mapping) => {
        const key = ccFeedbackKey(mapping);
        return mapping.feedback === "position-cc" && key !== undefined && used.get(key) === 1;
      });
    }
    if (generation !== this.positionFeedbackGeneration || mappingsChanged) {
      this.positionFeedbackGeneration = generation;
      this.sentPositions.clear();
      this.nextPositionFeedback = -Infinity;
    }
    if (generation === undefined || now < this.nextPositionFeedback) return;
    this.nextPositionFeedback = now + POSITION_FEEDBACK_INTERVAL_MS;
    const messages: number[][] = [];
    for (const mapping of this.positionFeedbackTargets) {
      const axis = positionAxisOf(mapping);
      if (!axis || runtime.venue.absent.has(axis.target)) {
        this.sentPositions.delete(mapping.id);
        continue;
      }
      const fixture = runtime.venue.resolve(axis.target);
      if ("error" in fixture) {
        this.sentPositions.delete(mapping.id);
        continue;
      }
      const position = publishedPosition(runtime.venue, engine, fixture)[axis.action];
      if (position === undefined) {
        this.sentPositions.delete(mapping.id);
        continue;
      }
      const value = Math.round(position * 127);
      if (this.sentPositions.get(mapping.id) === value) continue;
      this.sentPositions.set(mapping.id, value);
      messages.push([0xb0 | (mapping.input.channel - 1), mapping.input.number, value]);
    }
    this.hub.sendFeedback(messages);
  }

  /** Sends MIDI feedback for state changes (all of it with `full`); silent on standby, where QLC+ holds the controllers. */
  syncFeedback(full = false): void {
    const { router, mapper, runtime } = this.deps;
    if (full) this.positionFeedbackMappings = undefined;
    if (router.isStandby()) return;
    const out: number[][] = [];
    for (const m of mapper.list()) {
      const target = argText(m.on.args.id);
      // a switch (its next press depends on its state) is on when the desk is as its `on` command leaves it
      const latching = m.mode !== "trigger" && (m.mode !== "momentary" || m.input.type === "programchange");
      if (latching && m.on.command === "blackout") out.push(...mapper.syncState(m.id, this.deps.engine.isBlackout() === (m.on.args.on ?? true)));
      else if (latching && m.on.command === "group.mute") out.push(...mapper.syncState(m.id, (runtime.groups.get(target)?.master?.mute ?? false) === m.on.args.mute));
      else if (latching && m.on.command === "group.flash") out.push(...mapper.syncState(m.id, runtime.isFlashing(target) === m.on.args.on));
      else if (m.on.command === "look.go") out.push(...mapper.syncState(m.id, runtime.isPlayingFor(target)));
      else if (m.on.command === "motion.freeze") out.push(...mapper.syncState(m.id, frozenFor(runtime, m.on.args)));
      else if (m.on.command === "group.level") {
        const g = runtime.groups.get(target);
        if (g?.master) out.push(...mapper.syncState(m.id, !g.master.mute && g.master.level > 0, g.master.level));
      }
    }
    this.hub.sendFeedback(full ? mapper.allFeedback() : out);
  }

  /** A mapping output played: its feedback to the controller's LEDs (not the DJ's), its calls run; their outcomes. */
  private run(out: MappingOutput, origin: "midi" | "os2l"): Promise<{ command: string; target: string; ok: boolean; error?: string }>[] {
    const { commands, router, publish } = this.deps;
    if (!router.isStandby() && origin !== "os2l") this.hub.sendFeedback(out.feedback);
    return out.calls.map((call) => {
      const target = argText(call.args.id ?? call.args.section);
      return commands.invoke(call.command, call.args, { origin, can: () => true }).then(
        () => ({ command: call.command, target, ok: true }),
        (err: Error) => {
          publish("midi", { error: `${call.command} : ${err.message}` });
          return { command: call.command, target, ok: false, error: err.message };
        },
      );
    });
  }

  /**
   * Every MIDI message: tempo follows the clock; mappings turn the rest into commands. What each
   * message did (the mappings it matched, each command and whether it worked, how long it took)
   * goes to the monitor and the journal: a note that « did not work » shows why.
   */
  private onMessage(m: HubMessage): void {
    const { engine, runtime, mapper, tempo, publish, config } = this.deps;
    const started = performance.now();
    const t = m.msg.type;
    const midi = config.get();
    // the profile's clock input, when one is named, is the only one heard; among the heard the tempo follows one at a time
    const clockInput = midi.profiles[midi.active]?.clockInput?.toLowerCase();
    if (!clockInput || m.port.toLowerCase().includes(clockInput)) tempo.handleMidi(m.msg, `${m.port}\u0000${m.peer ?? m.client ?? ""}`);
    // a transport restart on this port rearms its wheels (mapper.handle answers it with nothing to do); the tempo is above
    if (t === "start" || t === "continue" || t === "songposition") mapper.handle(m.msg, m.port, m.client);
    if (t === "clock" || t === "start" || t === "stop" || t === "continue" || t === "songposition") return;
    // A Program Change selects the rule program carrying that number on that channel (no mapping needed).
    if (m.msg.type === "programchange") {
      const program = runtime.programFor(m.msg.channel, m.msg.program);
      if (program && runtime.selectProgram(program.id)) {
        engine.requestFrame();
        publish("state", this.deps.state());
      }
    }
    const out = mapper.handle(m.msg, m.port, m.client, m.ccScope);
    if (m.ccScope === "relative" && out.matched.length === 0) return;
    this.record({ at: Date.now(), port: m.port, source: m.source, msg: m.msg, matched: out.matched, calls: [], ms: 0 }, this.run(out, m.source === "os2l" ? "os2l" : "midi"), started);
  }
}
