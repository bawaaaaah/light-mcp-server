/**
 * MIDI, tempo and OSC commands: inputs and profiles, mappings and learn, Web MIDI relay, tempo.
 */
import { z } from "zod";
import { ANSWERING_ORIGINS, CommandError, type CommandRegistry } from "./registry.js";
import type { MidiHub, HubMessage } from "../midi/hub.js";
import { ccFeedbackKey, MappingSchema, OS2L_PORT, type Mapping, type MidiMapper } from "../midi/mapping.js";
import type { Collection } from "../data/store.js";
import type { TempoClock } from "../timing/tempo.js";
import { oscRoutes } from "../osc/server.js";
import { DEFAULT_WEB_MIDI_RELAY, MAX_BATCH, WEB_MIDI_RELAY_BOUNDS, type WebMidiRelayPolicy } from "../midi/relay-limits.js";
import { CC_SCOPES } from "../midi/relative-cc.js";
import { isPositionControl } from "../midi/position-axis.js";
import { say } from "../../../core/lang.js";
import type { LoopDelayStats } from "../../../core/loop-delay.js";

export const MidiProfileSchema = z.object({
  inputs: z.array(z.string()).default([]),
  feedbackOutput: z.string().optional(),
  /** Where the MIDI clock out goes (the light's tempo, 24 per beat): an output name, or "rtp". */
  clockOutput: z.string().optional(),
  /**
   * The input whose MIDI clock and transport the tempo follows (a name or part of it). Absent: the first input sending
   * them leads until it is silent, or another sends a Start or a Continue.
   */
  clockInput: z.string().optional(),
  rtp: z
    .object({
      enabled: z.boolean().default(true),
      port: z.number().int().min(1024).max(65534).default(5004),
      name: z.string().default("light-mcp-server"),
      /** Bonjour: the session announced, and the others found (off in tests). */
      advertise: z.boolean().default(true),
      /** Sessions joined by name whenever they are on the network. */
      connect: z.array(z.string()).default([]),
    })
    .prefault({}),
});
export type MidiProfile = z.infer<typeof MidiProfileSchema>;

/**
 * What a wheel (pitch bend) holding an action does when its input goes (decision of 2026-11-17), by kind of input: the
 * local ports (USB, IAC), the network sessions (RTP-MIDI), a browser's Web MIDI. In the MIDI config, beside the profiles
 * and not in one: a behaviour of the desk, kept whatever profile is active.
 */
export const PortLossSchema = z
  .object({
    local: z.enum(["release", "keep"]).default("release"),
    rtp: z.enum(["release", "keep"]).default("release"),
    web: z.enum(["release", "keep"]).default("release"),
  })
  .prefault({});
export type PortLoss = z.infer<typeof PortLossSchema>;

const relayInteger = ({ min, max }: { min: number; max: number }) => z.number().int().min(min).max(max);

const WebMidiRelayFields = z.strictObject({
  batchWindowMs: relayInteger(WEB_MIDI_RELAY_BOUNDS.batchWindowMs),
  ratePerSecond: relayInteger(WEB_MIDI_RELAY_BOUNDS.ratePerSecond),
  burst: relayInteger(WEB_MIDI_RELAY_BOUNDS.burst),
  stopOnForbidden: z.boolean(),
  uncappedFlood: z.boolean(),
});
// the default belongs to the stored form only: on the command's partial one it would lower the flag at every other change
export const WebMidiRelaySchema = WebMidiRelayFields.extend({ uncappedFlood: z.boolean().default(false) }).prefault(DEFAULT_WEB_MIDI_RELAY);

/** The machine's tap tempo setting (light-config.ts). */
export interface TempoPolicy {
  unboundedTap: boolean;
}

export interface MidiServices {
  /** The last MIDI messages and what each did. */
  journal: () => { at: number; port: string; msg: object; matched: { id: string; mode: string }[]; calls: { command: string; ok: boolean }[]; ms: number }[];
  /** How long Node keeps a message waiting (core/loop-delay.ts). */
  loopDelay: () => LoopDelayStats;
  hub: MidiHub;
  mapper: MidiMapper;
  mappings: Collection<Mapping>;
  tempo: TempoClock;
  profiles: () => Record<string, MidiProfile>;
  activeProfile: () => string;
  selectProfile: (name: string) => Promise<void>;
  saveProfile: (name: string, profile: MidiProfile) => Promise<void>;
  portLoss: () => PortLoss;
  tempoPolicy: () => TempoPolicy;
  setTempoPolicy: (policy: TempoPolicy) => Promise<TempoPolicy>;
  webMidiRelay: () => WebMidiRelayPolicy;
  setWebMidiRelay: (patch: Partial<WebMidiRelayPolicy>) => Promise<WebMidiRelayPolicy>;
  /** Web MIDI requests (batches) dropped past their rate since the server started. */
  webMidiDropped: () => number;
  showSession: () => string;
  /** Whether a browser's live connection is still open (not yet said closed). */
  clientOpen: (client: string) => boolean;
  setPortLoss: (next: PortLoss) => Promise<void>;
}

/** One MIDI message as a browser relays it (status byte first). */
const MidiBytes = z.array(z.number().int().min(0).max(255)).min(1).max(3);

export function registerMidiCommands(reg: CommandRegistry, s: MidiServices): void {
  const reloadMappings = () => s.mapper.setMappings(s.mappings.list());
  /** The listening each client has under way (midi.learn), to cancel when it starts another. */
  const learners = new Map<string, (why: string) => void>();

  reg.register({
    name: "midi.status",
    title: "État MIDI",
    titleEn: "MIDI status",
    description: `MIDI inputs detected and watched (with last activity), feedback port, RTP-MIDI sessions, active input profile and its settings (watched input patterns, feedback output), how many Web MIDI requests (batches, each up to ${MAX_BATCH} messages) were dropped past their rate (webMidiDropped), and how long Node keeps a message waiting (node: p50, p99 and max of the last 10 s, the worst stall of the last hour, in ms).`,
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup", "live"],
    schema: z.object({}),
    run: () => ({ ...s.hub.status(), profile: s.activeProfile(), profiles: Object.keys(s.profiles()), profileConfig: s.profiles()[s.activeProfile()], portLoss: s.portLoss(), webMidiRelay: s.webMidiRelay(), webMidiDropped: s.webMidiDropped(), node: s.loopDelay() }),
  });

  reg.register({
    name: "midi.web.policy",
    title: "Réglages du relais Web MIDI",
    titleEn: "Web MIDI relay settings",
    description: "Reads only the machine-wide browser MIDI relay policy for the authenticated caller.",
    right: "authenticated",
    origins: ANSWERING_ORIGINS,
    readOnly: true,
    schema: z.object({}),
    run: () => s.webMidiRelay(),
  });

  reg.register({
    name: "midi.web.configure",
    title: "Configurer le relais Web MIDI",
    titleEn: "Configure Web MIDI relay",
    description: "Updates machine-wide browser MIDI batching, per-connection rate and burst, and whether to stop relaying on HTTP 403. uncappedFlood (off by default) lifts the ceiling past which a flooding connection is closed: excess batches are then only dropped.",
    right: "auth:admin",
    origins: ANSWERING_ORIGINS,
    changes: ["machine"],
    hints: "I",
    profiles: ["setup"],
    schema: WebMidiRelayFields.partial(),
    run: (patch) => s.setWebMidiRelay(Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))),
  });

  reg.register({
    name: "midi.portloss.set",
    title: "Port MIDI perdu : relâcher ou conserver",
    titleEn: "MIDI port lost: release or keep",
    hints: "I",
    changes: ["machine"],
    description:
      "What a wheel (pitch bend) holding a button action does when its input goes, by kind of input: local (USB, IAC ports), rtp (RTP-MIDI sessions), web (a browser's Web MIDI, seen when the browser says its port is gone or its MIDI page closes). « release » (default) releases what that input held, « keep » leaves it on. A profile change applies it to the inputs it closes; the others keep what they hold. Kinds not given are unchanged.",
    right: "midi:configure",
    profiles: ["setup"],
    schema: z.object({ local: z.enum(["release", "keep"]).optional(), rtp: z.enum(["release", "keep"]).optional(), web: z.enum(["release", "keep"]).optional() }),
    run: async (patch) => {
      const next = PortLossSchema.parse({ ...s.portLoss(), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
      await s.setPortLoss(next);
      return next;
    },
  });

  reg.register({
    name: "midi.web.closed",
    title: "Entrée Web MIDI fermée",
    titleEn: "Web MIDI input closed",
    hints: "",
    changes: [],
    description: "Says that a browser's Web MIDI input is gone (unplugged, or the MIDI page closed): the wheels it held are released or kept, as midi.portloss.set says for « web ». Only the caller's own input goes (its live connection, from the transport); a closed connection lets go of all its inputs by itself.",
    right: "midi:input",
    // a browser's input only: never a local port or an RTP session, which the hub sees go by itself
    schema: z.object({ port: z.string().startsWith("Web MIDI", { message: "un port Web MIDI commence par « Web MIDI »" }).describe("The input gone (« Web MIDI · Pad »).") }),
    run: ({ port }, ctx) => {
      // the caller's own input only (its connection, from the transport): another browser's « Pad » of the same name keeps
      // its own, and a plain HTTP caller reaches only what plain HTTP held
      s.hub.closeInput(port, "web", ctx.connection ?? "");
      return { ok: true };
    },
  });

  reg.register({
    name: "midi.profile.save",
    title: "Enregistrer un profil d'entrées",
    titleEn: "Save an input profile",
    hints: "DIO",
    changes: ["machine"],
    description: "Saves a MIDI input profile (watched inputs, feedback output, RTP-MIDI session; clockInput: the input whose MIDI clock and Start/Stop the tempo follows, absent = the first one sending them) under a name, e.g. « local IAC » or « RTP régie ».",
    right: "midi:configure",
    profiles: ["setup"],
    schema: z.object({ name: z.string().min(1), profile: MidiProfileSchema }),
    run: async ({ name, profile }) => {
      await s.saveProfile(name, profile);
      return { saved: name };
    },
  });

  reg.register({
    name: "midi.journal",
    title: "Journal MIDI",
    titleEn: "MIDI journal",
    description:
      "The last MIDI messages received (clock excepted, 300 at most), newest first, and what each did: the mappings it matched (with their mode: a note off in latch matches and does nothing), each command and whether it worked, and how long it took (ms). To tell why a note « did not work ». Also the releases made with no message (msg.type « release », msg.cause: « input » an input gone, « profile » an input closed by a profile change, « mapping » a mapping changed or removed), with the mapping let go and its commands. port filters by input name, note by note number.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup", "live"],
    schema: z.object({ limit: z.number().int().min(1).max(300).default(50), port: z.string().optional(), note: z.number().int().min(0).max(127).optional() }),
    run: ({ limit, port, note }) =>
      s
        .journal()
        .filter((e) => (!port || e.port.toLowerCase().includes(port.toLowerCase())) && (note === undefined || (e.msg as { note?: number }).note === note))
        .slice(-limit)
        .reverse(),
  });

  /** Adds or removes a session from those the active profile keeps joining. */
  const keep = async (name: string | string[], on: boolean) => {
    const active = s.activeProfile();
    const profile = MidiProfileSchema.parse(s.profiles()[active] ?? {});
    const names = [name].flat();
    const connect = on ? [...new Set([...profile.rtp.connect, ...names])] : profile.rtp.connect.filter((n) => !names.includes(n));
    await s.saveProfile(active, { ...profile, rtp: { ...profile.rtp, connect } });
  };

  reg.register({
    name: "midi.rtp.sessions",
    title: "Sessions RTP-MIDI du réseau",
    titleEn: "RTP-MIDI sessions on the network",
    hints: "O",
    description:
      "The RTP-MIDI sessions announced on the network by Bonjour (another Mac's network session, an iPad, a console): name, host, address and port, whether the light is connected to it, whether it is kept (joined whenever seen), and this server's own session (self). Asks the network again first.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: async () => {
      s.hub.rtpLookAgain();
      await new Promise((r) => setTimeout(r, 800));
      return { sessions: s.hub.rtpSessions(), session: s.hub.status().rtp };
    },
  });

  reg.register({
    name: "midi.rtp.connect",
    title: "Rejoindre une session RTP-MIDI",
    titleEn: "Join an RTP-MIDI session",
    hints: "IO",
    changes: ["machine"],
    description:
      "Joins an RTP-MIDI session: by its name as midi.rtp.sessions lists it, or by address and control port (a device Bonjour does not announce). Its messages then reach the mappings like any input (« RTP · <name> »). keep: joined again by itself whenever it is on the network, after a restart too.",
    right: "midi:configure",
    profiles: ["setup"],
    schema: z.object({ name: z.string().min(1).optional(), address: z.string().optional(), port: z.number().int().min(1).max(65535).optional(), keep: z.boolean().default(false) }),
    run: async ({ name, address, port, keep: kept }) => {
      if (!name && !(address && port)) throw new Error(say("donner le nom d'une session, ou son adresse et son port", "give a session's name, or its address and port"));
      const joined = await s.hub.rtpConnect(name ? { name } : { address: address!, port: port! }).catch((e: Error) => {
        throw new Error(say(`connexion RTP-MIDI impossible : ${e.message}`, `cannot join the RTP-MIDI session: ${e.message}`));
      });
      if (kept) await keep(name ?? joined.name, true);
      return { joined, kept };
    },
  });

  reg.register({
    name: "midi.rtp.keep",
    title: "Rejoindre toujours une session RTP-MIDI",
    titleEn: "Always join an RTP-MIDI session",
    hints: "IO",
    changes: ["machine"],
    description: "Whether the light joins an RTP-MIDI session (by its name) by itself whenever it is on the network, after a restart too; a session joined stays joined either way.",
    right: "midi:configure",
    profiles: ["setup"],
    schema: z.object({ name: z.string().min(1), keep: z.boolean() }),
    run: async ({ name, keep: on }) => {
      await keep(name, on);
      return { name, kept: on };
    },
  });

  reg.register({
    name: "midi.rtp.disconnect",
    title: "Quitter une session RTP-MIDI",
    titleEn: "Leave an RTP-MIDI session",
    hints: "IO",
    changes: ["machine"],
    description: "Leaves an RTP-MIDI session (by its name or address), and stops joining it by itself.",
    right: "midi:configure",
    profiles: ["setup"],
    schema: z.object({ name: z.string().min(1) }),
    run: async ({ name }) => {
      const names = s.hub.rtpNames(name); // asked first: once left, the peer's own name is gone with it
      const left = s.hub.rtpDisconnect(name);
      await keep(names, false);
      return { left };
    },
  });

  reg.register({
    name: "midi.profile.select",
    title: "Basculer de profil d'entrées",
    titleEn: "Switch input profile",
    hints: "IO",
    changes: ["machine"],
    description: "Switches the active MIDI input profile (e.g. between local MIDI and RTP-MIDI) in one call.",
    right: "midi:configure",
    profiles: ["setup", "live"],
    schema: z.object({ name: z.string() }),
    run: async ({ name }) => {
      await s.selectProfile(name);
      return { active: name };
    },
  });

  reg.register({
    name: "midi.mapping.list",
    title: "Mappings MIDI",
    titleEn: "MIDI mappings",
    description: "Lists the show's MIDI mappings (input, mode, commands, feedback).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup", "design"],
    schema: z.object({}),
    run: () => s.mappings.list(),
  });

  reg.register({
    name: "midi.mapping.put",
    title: "Créer ou modifier un mapping",
    titleEn: "Create or edit a mapping",
    hints: "DI",
    changes: ["midi"],
    description: "Creates or replaces a MIDI mapping: input (note/CC/PC, channel, number), mode (trigger « Déclencher », latch, momentary « Momentané », toggle), threshold (raw value a CC or a note's velocity must exceed to answer, 0..126, 0 by default = immediate; toggle flips on every CC value above it), on/off commands, level argument for faders.",
    right: "midi:configure",
    profiles: ["setup", "design"],
    schema: z.object({ mapping: MappingSchema }),
    run: ({ mapping }, ctx) => {
      // a mapping that wrote mappings would wire any command at its next message, past the check below
      if ([mapping.on, mapping.off].some((call) => call?.command === "midi.mapping.put")) {
        throw new CommandError("invalid", say("un mapping ne peut pas créer de mapping", "a mapping cannot create mappings"));
      }
      // a mapping runs its command with every right: only who may run it themselves can wire it
      const missing = [mapping.on, mapping.off]
        .flatMap((call) => (call ? [isPositionControl(call.command) ? "commands:position" : undefined, reg.get(call.command)?.right] : []))
        .find((right) => right !== undefined && !ctx.can(right));
      if (missing) throw new CommandError("forbidden", say(`droit requis : ${missing}`, `right required: ${missing}`));
      const feedback = ccFeedbackKey(mapping);
      if (feedback !== undefined) {
        const conflict = s.mappings.list().find((other) => other.id !== mapping.id &&
          (mapping.feedback === "position-cc" || other.feedback === "position-cc") && ccFeedbackKey(other) === feedback);
        if (conflict) {
          const name = conflict.label || conflict.id;
          throw new CommandError("invalid", say(
            `Le retour CC ${mapping.input.number} sur le canal ${mapping.input.channel} est déjà utilisé par « ${name} ».`,
            `CC ${mapping.input.number} feedback on channel ${mapping.input.channel} is already used by “${name}”.`,
          ));
        }
      }
      const saved = s.mappings.put(mapping);
      reloadMappings();
      return saved;
    },
  });

  reg.register({
    name: "midi.mapping.delete",
    title: "Supprimer un mapping",
    titleEn: "Delete a mapping",
    hints: "DI",
    changes: ["midi"],
    description: "Deletes a MIDI mapping.",
    right: "midi:configure",
    profiles: ["setup"],
    schema: z.object({ id: z.string() }),
    run: ({ id }) => {
      const deleted = s.mappings.delete(id);
      reloadMappings();
      return { deleted };
    },
  });

  reg.register({
    name: "midi.learn",
    title: "Apprendre une entrée MIDI",
    titleEn: "Learn a MIDI input",
    hints: "O",
    description: "Waits for the next note, CC, program change or pitch bend on the watched inputs and returns it as a mapping input (learn mode); a pitch bend has no number (0: it is the channel's wheel). Set inputType to cc to learn only controller CCs, skipping numbered OS2L commands.",
    right: "midi:configure",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({ timeoutMs: z.number().int().min(500).max(60000).default(10000), inputType: z.literal("cc").optional() }),
    run: ({ timeoutMs, inputType }, ctx) =>
      new Promise((resolve, reject) => {
        // one listening per client (its live connection, else its name): a new one replaces the one before, which a client that
        // gave up (Escape, « Fermer ») would otherwise leave registered until its timeout
        const client = ctx.connection ?? ctx.who ?? ctx.origin;
        learners.get(client)?.(say("remplacé par un nouvel apprentissage", "replaced by a new listening"));
        const end = (): void => {
          clearTimeout(timer);
          s.hub.off("message", handler);
          if (learners.get(client) === cancel) learners.delete(client);
        };
        const cancel = (why: string): void => {
          end();
          reject(new Error(why));
        };
        const timer = setTimeout(() => cancel(say("aucun message MIDI reçu", "no MIDI message received")), timeoutMs);
        const handler = (m: HubMessage) => {
          const msg = m.msg;
          if (inputType === "cc" && (msg.type !== "cc" || m.port === OS2L_PORT)) return;
          let input: Mapping["input"] | undefined;
          if (msg.type === "noteon") input = { type: "note", channel: msg.channel, number: msg.note, port: m.port };
          else if (msg.type === "cc") input = { type: "cc", channel: msg.channel, number: msg.controller, port: m.port };
          else if (msg.type === "programchange") input = { type: "programchange", channel: msg.channel, number: msg.program, port: m.port };
          // the wheel: the mapper ignores the number, 0 keeps one input key per channel
          else if (msg.type === "pitchbend") input = { type: "pitchbend", channel: msg.channel, number: 0, port: m.port };
          if (!input) return;
          end();
          resolve({ input });
        };
        learners.set(client, cancel);
        s.hub.on("message", handler);
      }),
  });

  reg.register({
    name: "midi.in",
    title: "Message Web MIDI",
    titleEn: "Web MIDI message",
    hints: "",
    changes: [],
    description:
      "Relays MIDI received by a browser (Web MIDI) into the hub: one message (port, bytes), or a batch (messages, each with its port, applied in order, all of it: what a page sends every 15 ms). Sent over the browser's live connection (REST over the WebSocket control channel), what its wheels hold is tied to that connection and let go when it closes; over plain HTTP or MCP, it holds nothing a browser's connection could lose, and releases nothing a browser holds.",
    right: "midi:input",
    schema: z
      .object({
        port: z.string().default("Web MIDI").describe("The input's name, the same in every browser (« Web MIDI · Pad »); a batch message's default."),
        bytes: MidiBytes.optional().describe("One MIDI message, as received (status byte first)."),
        messages: z
          .array(z.object({ port: z.string().optional(), bytes: MidiBytes, ccScope: z.enum(CC_SCOPES).optional(), showSession: z.string().min(1).optional() })
            .refine(({ ccScope, showSession, bytes }) => (!ccScope && !showSession) || (bytes.length === 3 && ((bytes[0] ?? 0) & 0xf0) === 0xb0), {
              path: ["bytes"], message: "CC scope and show generation apply only to a three-byte control change",
            }))
          .min(1)
          .max(MAX_BATCH)
          .optional()
          .describe("A batch: the messages of every input of the page, in the order they came, applied in that order."),
      })
      .refine((a) => (a.bytes === undefined) !== (a.messages === undefined), { error: () => say("bytes ou messages, l'un des deux", "bytes or messages, one of the two") }),
    run: ({ port, bytes, messages }, ctx) => {
      // a connection already closed: its inputs were let go, a late message must not hold again
      if (ctx.connection && !s.clientOpen(ctx.connection)) throw new Error(say("connexion fermée : ce relais Web MIDI n'existe plus", "connection closed: this Web MIDI relay is gone"));
      let applied = 0;
      let stale = 0;
      for (const m of messages ?? [{ port, bytes: bytes!, ccScope: undefined, showSession: undefined }]) {
        if (m.showSession !== undefined && m.showSession !== s.showSession()) {
          stale++;
          continue;
        }
        s.hub.dispatch("web", m.port ?? port, m.bytes, ctx.connection, m.ccScope);
        applied++;
      }
      return { ok: true, applied, ...(stale ? { stale } : {}) };
    },
  });

  reg.register({
    name: "tempo.get",
    title: "Tempo",
    titleEn: "Tempo",
    description: "Current tempo: BPM, source (manual, tap, MIDI clock), whether the clock is received, beat position.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup", "design", "live"],
    schema: z.object({}),
    run: () => s.tempo.state(),
  });

  reg.register({
    name: "tempo.tap",
    title: "Tap tempo",
    titleEn: "Tap tempo",
    hints: "",
    changes: ["playback"],
    description: "Tap tempo: call on each beat; returns the BPM once two taps are in. A tap putting it past 20..400 BPM (a bounce) is not counted: null, the tempo left as it is. An administrator may widen the tap to 10..1000 BPM (tempo.configure).",
    right: "commands:tempo",
    profiles: ["live"],
    schema: z.object({}),
    run: () => ({ bpm: s.tempo.tap() }),
  });

  reg.register({
    name: "tempo.policy",
    title: "Réglage du tap tempo",
    titleEn: "Tap tempo setting",
    description: "Reads the machine's tap tempo setting: unboundedTap, whether the tap goes past 20..400 BPM.",
    right: "authenticated",
    origins: ANSWERING_ORIGINS,
    readOnly: true,
    schema: z.object({}),
    run: () => s.tempoPolicy(),
  });

  reg.register({
    name: "tempo.configure",
    title: "Configurer le tap tempo",
    titleEn: "Configure the tap tempo",
    description:
      "Machine setting, off by default: unboundedTap lets the tap tempo go from 10 to 1000 BPM instead of 20..400. Only the tap: a tempo set or followed keeps to 20..400. The rules of the output still apply; the show check's flash warning follows a tempo past 400.",
    right: "auth:admin",
    origins: ANSWERING_ORIGINS,
    changes: ["machine"],
    hints: "I",
    profiles: ["setup"],
    schema: z.object({ unboundedTap: z.boolean() }),
    run: (policy) => s.setTempoPolicy(policy),
  });

  reg.register({
    name: "tempo.set",
    title: "Régler le tempo",
    titleEn: "Set the tempo",
    hints: "IO",
    changes: ["playback"],
    description:
      "Sets a manual BPM, or selects the tempo source (manual, tap, midi = follow MIDI clock, os2l = follow DJ software, link = follow the Ableton Link session's tempo (listening only), audio = the tempo heard by a microphone in the interface, with beatAgoMs: how long ago one of its beats fell, to put the looks on the music's beats).",
    right: "commands:tempo",
    profiles: ["setup", "live"],
    schema: z.object({ bpm: z.number().min(20).max(400).optional(), source: z.enum(["manual", "tap", "midi", "audio", "os2l", "link"]).optional(), beatAgoMs: z.number().min(0).max(10_000).optional() }),
    run: ({ bpm, source, beatAgoMs }) => {
      if (source === "audio" && bpm !== undefined) s.tempo.follow(bpm, beatAgoMs);
      else {
        if (bpm !== undefined) s.tempo.setBpm(bpm);
        if (source) s.tempo.setSource(source);
      }
      return s.tempo.state();
    },
  });

  reg.register({
    name: "osc.table",
    title: "Table des adresses OSC",
    titleEn: "OSC address table",
    description: "Every OSC address the server answers, with its parameters (same content as /light/help).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => oscRoutes(reg),
  });
}
