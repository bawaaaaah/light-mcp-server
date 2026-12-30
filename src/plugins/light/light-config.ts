/** The light plugin's machine config (core/config-store.ts, scope « light ») and the one way to change it. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ScopedConfigStore } from "../../core/config-store.js";
import { MidiProfileSchema, PortLossSchema, WebMidiRelaySchema } from "./commands/midi-commands.js";
import type { WebMidiRelayPolicy } from "./midi/relay-limits.js";
import { portPath } from "./output/dmx-usb.js";
import { OscLevelSchema, OscPeerSchema } from "./osc/access.js";
import { MAX_ARTNET_PORT_ADDRESS } from "../../core/input-limits.js";

const RouteSchema = z.object({
  universe: z.number().int().min(1),
  artnet: z.object({ portAddress: z.number().int().min(0).max(MAX_ARTNET_PORT_ADDRESS), send: z.enum(["auto", "broadcast", "nodes"]).optional(), targets: z.array(z.string()).optional(), broadcast: z.boolean().optional() }).optional(),
  sacn: z.object({ universe: z.number().int().min(1).max(63999), priority: z.number().int().min(0).max(200).optional(), unicast: z.array(z.string()).optional() }).optional(),
  usb: z.object({ path: z.string().min(1).transform((p) => portPath(p)), kind: z.enum(["open", "pro"]) }).optional(),
});

/**
 * What the start does when the output cannot bind the address asked: « muted » (the default, also when absent) starts the
 * server with the output cut, so the address can be corrected in the interface; « stop » fails the start.
 */
export const BindFailurePolicySchema = z.enum(["muted", "stop"]);
export type BindFailurePolicy = z.infer<typeof BindFailurePolicySchema>;

/** The network settings of the output read at start only: kept for the next start, never applied to the running sockets. */
export interface OutputNetworkPatch {
  /** null: every interface. */
  bindAddress?: string | null;
  onBindFailure?: BindFailurePolicy;
}

export const LightConfigSchema = z.object({
  universes: z.number().int().min(1).max(16).default(4),
  output: z
    .object({
      bindAddress: z.string().optional(),
      onBindFailure: BindFailurePolicySchema.optional(),
      artSync: z.boolean().optional(),
      sourceName: z.string().optional(),
      /** Tests only: another Art-Net port, out of reach of the real consoles and nodes. */
      artnetPort: z.number().int().min(1).max(65535).optional(),
      routes: z.array(RouteSchema),
      /** Standby: the show runs but nothing is sent (QLC+ or another console holds the nodes). Kept across restarts. */
      standby: z.boolean().default(false),
    })
    .prefault({ routes: [{ universe: 1, artnet: { portAddress: 0 } }] }),
  discovery: z.boolean().default(true),
  /** Current show and venue (folders under <dataRoot>/shows and /venues). */
  show: z.string().default("default"),
  venue: z.string().default("default"),
  midi: z
    .object({
      profiles: z.record(z.string(), MidiProfileSchema).prefault({ local: MidiProfileSchema.parse({ inputs: ["IAC"] }) }),
      active: z.string().default("local"),
      portLoss: PortLossSchema,
      webMidiRelay: WebMidiRelaySchema,
    })
    .prefault({}),
  osc: z.object({ enabled: z.boolean().default(true), port: z.number().int().min(0).max(65535).default(9000), allow: z.array(z.string()).default([]), level: OscLevelSchema.default("play"), peers: z.array(OscPeerSchema).default([]) }).prefault({}),
  /** DJ software (VirtualDJ…) over OS2L: TCP, any DJ computer of the network unless `allow` names some, as for OSC. */
  os2l: z
    .object({
      enabled: z.boolean().default(true),
      port: z.number().int().min(0).max(65535).default(7272),
      allow: z.array(z.string()).default([]),
      /** Announced on the network (mDNS, `_os2l._tcp`), so the DJ software finds the desk by itself. */
      advertise: z.boolean().default(true),
    })
    .prefault({}),
  /** The tap tempo: `unboundedTap` lifts its 20..400 BPM bounds (timing/tempo.ts `UNBOUNDED_TAP_BOUNDS`). */
  tempo: z.object({ unboundedTap: z.boolean().default(false) }).prefault({}),
  /** AbleSet (setlist for Ableton Live) followed over OSC: off until the desk turns it on. */
  ableset: z.object({ enabled: z.boolean().default(false), host: z.string().default("127.0.0.1"), port: z.number().int().min(1).max(65535).default(39051) }).prefault({}),
});
export type LightConfig = z.infer<typeof LightConfigSchema>;

/**
 * One section of the config, as a wiring piece sees it: read at the time of use (a profile choice changes it),
 * replaced in memory, then kept on disk (`save` writes the whole config as it is in memory then).
 */
export interface ConfigSection<K extends keyof LightConfig> {
  get(): LightConfig[K];
  put(next: LightConfig[K]): void;
  save(): Promise<void> | undefined;
}

/** The plugin's config in memory: every change goes through put(), then save() keeps it in the machine config. */
export class ConfigCell {
  private pending: Partial<LightConfig> = {};
  private writeRevision = 0;
  private writes?: Promise<void>;

  /** Includes settings staged for restart even when the live config has the same identity. */
  get revision(): number { return this.writeRevision; }

  /** Config to persist, including install settings that only become active at restart. */
  persisted(): LightConfig {
    return { ...this.value, ...this.pending };
  }

  /** Output that this running engine can adopt; the socket binding and universe count require restart. */
  installationOutput(config: LightConfig): LightConfig["output"] {
    if (config.universes !== this.value.universes) return this.value.output;
    const { bindAddress, artnetPort } = this.value.output;
    const output = { ...config.output };
    if (bindAddress === undefined) delete output.bindAddress;
    else output.bindAddress = bindAddress;
    if (artnetPort === undefined) delete output.artnetPort;
    else output.artnetPort = artnetPort;
    return output;
  }

  stageInstallation(config: LightConfig): void {
    const { show: _show, venue: _venue, ...settings } = config;
    this.pending = structuredClone(settings);
    this.writeRevision++;
    if (config.universes === this.value.universes) {
      const output = this.installationOutput(config);
      this.value = { ...this.value, output };
      if (output.bindAddress === config.output.bindAddress && output.artnetPort === config.output.artnetPort) delete this.pending.output;
    }
  }

  constructor(
    private value: LightConfig,
    /** The machine config store, read at the time of the save (none: in memory only). */
    private readonly store: () => ScopedConfigStore | undefined,
  ) {}

  get(): LightConfig {
    return this.value;
  }

  put(next: LightConfig): void {
    if (isDeepStrictEqual(next, this.value)) return;
    this.writeRevision++;
    for (const key of Object.keys(this.pending) as (keyof LightConfig)[]) {
      if (isDeepStrictEqual(this.value[key], next[key])) {
        continue;
      }
      if ((key === "output" || key === "midi") && this.pending[key]) {
        // Merge only changed live fields; the import can stage a different binding or MIDI profile for restart.
        const before: Record<string, unknown> = this.value[key];
        const after: Record<string, unknown> = next[key];
        for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (!isDeepStrictEqual(before[field], after[field])) Object.assign(this.pending[key], { [field]: after[field] });
        }
      } else {
        delete this.pending[key];
      }
    }
    this.value = next;
  }

  private enqueue<T>(write: () => Promise<T>): Promise<T> {
    const pending = this.writes ? this.writes.then(write) : write();
    const finish = () => { if (this.writes === tail) this.writes = undefined; };
    const tail: Promise<void> = pending.then(finish, finish);
    this.writes = tail;
    return pending;
  }

  save(): Promise<void> {
    return this.enqueue(async () => { await this.store()?.set(this.persisted()); });
  }

  /** A staged venue switch must be durable before the runtime leaves its active show. */
  saveShowTarget(target: Pick<LightConfig, "show" | "venue">, activate: () => void): Promise<void> {
    return this.enqueue(async () => {
      const store = this.store();
      try {
        await store?.set({ ...this.persisted(), ...target });
        activate();
      } catch (error) {
        await store?.set(this.persisted());
        throw error;
      }
    });
  }

  /**
   * The output's start settings. The policy is only read at start, so it is also taken by the live config; the address
   * is staged: the running sockets keep theirs until the restart.
   */
  configureOutputNetwork({ bindAddress, onBindFailure }: OutputNetworkPatch): Promise<void> {
    if (onBindFailure !== undefined) this.put({ ...this.value, output: { ...this.value.output, onBindFailure } });
    if (bindAddress !== undefined) {
      const output = { ...this.persisted().output };
      if (bindAddress === null) delete output.bindAddress;
      else output.bindAddress = bindAddress;
      if (isDeepStrictEqual(output, this.value.output)) delete this.pending.output;
      else this.pending.output = output;
      this.writeRevision++;
    }
    return this.save();
  }

  /** Keep the live policy until the write succeeds. Other saves see the result in queue order. */
  configureWebMidi(patch: Partial<WebMidiRelayPolicy>): Promise<WebMidiRelayPolicy> {
    return this.enqueue(async () => {
      const persisted = this.persisted();
      const webMidiRelay = { ...persisted.midi.webMidiRelay, ...patch };
      await this.store()?.set({ ...persisted, midi: { ...persisted.midi, webMidiRelay } });
      const midi = this.value.midi;
      const active = { ...midi.webMidiRelay, ...patch };
      this.value = { ...this.value, midi: { ...midi, webMidiRelay: active } };
      if (this.pending.midi) {
        this.pending.midi = { ...this.pending.midi, webMidiRelay: { ...this.pending.midi.webMidiRelay, ...patch } };
      }
      this.writeRevision++;
      return active;
    });
  }

  /** The access to one section only (midi for the MIDI wiring, os2l and ableset for the external sync). */
  section<K extends keyof LightConfig>(key: K): ConfigSection<K> {
    return {
      get: () => this.value[key],
      // TypeScript does not check a computed key against its value: `next: LightConfig[K]` is what keeps them in step
      put: (next) => this.put({ ...this.value, [key]: next }),
      save: () => this.save(),
    };
  }
}
