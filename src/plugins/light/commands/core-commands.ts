/**
 * Base commands: DMX console (park/release), blackout, output and Art-Net nodes.
 */
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { z } from "zod";
import { CommandError, type CommandRegistry } from "./registry.js";
import type { DmxEngine } from "../engine/dmx-engine.js";
import type { OutputRouter, UniverseRoute } from "../output/output-router.js";
import { portPath } from "../output/dmx-usb.js";
import { subnetsOf } from "../output/subnet.js";
import { BindFailurePolicySchema, type BindFailurePolicy, type OutputNetworkPatch } from "../light-config.js";
import { say } from "../../../core/lang.js";
import { MAX_ARTNET_PORT_ADDRESS } from "../../../core/input-limits.js";

const universe = z.number().int().min(1).describe("Univers (1..N)");
const channel = z.number().int().min(1).max(512).describe("Canal DMX (1..512)");
const value = z.number().int().min(0).max(255).describe("Valeur (0..255)");

/** A route's output with its cleared fields dropped: an empty list or a null is « back to the default ». */
function compact<T extends object>(o: T): { [K in keyof T]: Exclude<T[K], null> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))) as { [K in keyof T]: Exclude<T[K], null> };
}

/** The output's start settings: what the running sockets use, what the machine config keeps for the next start. */
export interface OutputNetworkSettings {
  get(): { running: { bindAddress?: string }; saved: { bindAddress?: string; onBindFailure?: BindFailurePolicy } };
  set(patch: OutputNetworkPatch): Promise<void>;
}

export function registerCoreCommands(
  reg: CommandRegistry,
  engine: DmxEngine,
  router: OutputRouter,
  setStandby: (on: boolean) => Promise<void> = async on => router.setStandby(on),
  setRoutes: (routes: UniverseRoute[]) => Promise<void> = async routes => router.setRoutes(routes),
  network: OutputNetworkSettings = { get: () => ({ running: router.getConfig(), saved: router.getConfig() }), set: async () => { throw new CommandError("invalid", say("aucune configuration de la machine", "no machine configuration")); } },
): void {
  const routeCoverage = () => router.coverage();
  const networkStatus = () => {
    const { running, saved } = network.get();
    return {
      running: { ...(running.bindAddress === undefined ? {} : { bindAddress: running.bindAddress }) },
      saved: { ...(saved.bindAddress === undefined ? {} : { bindAddress: saved.bindAddress }), onBindFailure: saved.onBindFailure ?? "muted" },
      restartRequired: running.bindAddress !== saved.bindAddress,
      addresses: [...new Set(subnetsOf(networkInterfaces()).map((s) => s.address))],
    };
  };
  const unavailable = () => (router.failure ? { unavailable: router.failure } : {});
  reg.register({
    name: "dmx.get",
    title: "Lire un univers",
    titleEn: "Read a universe",
    description: "Returns the 512 output values of a universe as rendered by the engine, and the channels parked from the DMX console.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup", "design", "live"],
    schema: z.object({ universe }),
    run: ({ universe: u }) => ({ universe: u, values: Array.from(engine.output.get(u)), parked: engine.parked(u) }),
  });

  reg.register({
    name: "dmx.set",
    title: "Forcer des canaux",
    titleEn: "Force channels",
    hints: "I",
    changes: ["output"],
    description: "Parks DMX channels at fixed values (DMX console / programmer). Several channels at once with `values` (channel → value).",
    right: "commands:dmx",
    profiles: ["setup"],
    schema: z.object({ universe, channel: channel.optional(), value: value.optional(), values: z.record(z.string(), value).optional() }),
    run: ({ universe: u, channel: c, value: v, values }) => {
      const entries: [number, number][] = values ? Object.entries(values).map(([k, x]) => [Number(k), x]) : [];
      if (c !== undefined) {
        if (v === undefined) throw new Error(say("value requis avec channel", "value required with channel"));
        entries.push([c, v]);
      }
      if (entries.length === 0) throw new Error(say("rien à forcer : donner channel+value ou values", "nothing to force: give channel+value or values"));
      for (const [ch, x] of entries) engine.park(u, ch, x);
      return { parked: entries.length };
    },
  });

  reg.register({
    name: "dmx.release",
    title: "Relâcher des canaux",
    titleEn: "Release channels",
    hints: "I",
    changes: ["output"],
    description: "Releases parked channels: all of them, one universe, or a list of channels.",
    right: "commands:dmx",
    profiles: ["setup"],
    schema: z.object({ universe: universe.optional(), channels: z.array(channel).optional() }),
    run: ({ universe: u, channels }) => ({ released: engine.release(u, channels) }),
  });

  reg.register({
    name: "blackout",
    title: "Blackout",
    titleEn: "Blackout",
    hints: "I",
    changes: ["output"],
    description: "Blackout: every channel to zero (strobe included) while on.",
    right: "commands:blackout",
    profiles: ["setup", "design", "live"],
    schema: z.object({ on: z.boolean().default(true) }),
    run: ({ on }) => {
      engine.setBlackout(on);
      return { blackout: on };
    },
  });

  reg.register({
    name: "output.status",
    title: "État de la sortie",
    titleEn: "Output status",
    description:
      "Art-Net/sACN/DMX USB output: routes, where each universe actually goes now (destinations: node IPs, broadcast or multicast address), packets sent, errors, discovery state, foreignSources (other controllers sending Art-Net: seenAgoMs how long ago, lastSeen that moment as epoch ms), coverage (routes whose Art-Net port-address no node seen outputs: unheard; node ports no route feeds: unfed; routes sent to chosen nodes none of which answered discovery for a few polls while another node outputs their address: misdirected, with the nodes that do — a likely cause, the node may answer from another address; a broadcast target is never misdirected), unavailable (present when the output could not bind its address at start: nothing is sent, whatever standby says), network (the bind address running, the one saved for the next start with onBindFailure, restartRequired, and this machine's IPv4 addresses; change with output.network), sendHealth (sends and errors per target host over the last windowSeconds; failing = most sends failed, i.e. that host does not answer — detected from the operating system's send errors, which macOS gives for an unreachable link-local target and Linux may not), broadcast (the Art-Net broadcast address used), localBroadcasts (the broadcast addresses of the output's subnets — the bound interface's, else every interface's — 255.255.255.255 first: on such a subnet, only its broadcast is one, a .255 inside a wider subnet is a host), outOfSubnet (the node and target IPs on none of those subnets: unreachable without a router, do not retarget to them; absent when they judge nothing, a bound /32, and then any .255 is a broadcast), and the DMX USB interfaces in use (open, frames sent, error).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => ({
      config: router.getConfig(),
      stats: router.stats,
      frames: engine.frames,
      standby: router.isStandby(),
      ...unavailable(),
      network: networkStatus(),
      foreignSources: router.foreignSources(),
      merging: router.registry.list().filter((n) => n.merging.length).map((n) => ({ ip: n.ip, shortName: n.shortName, portAddresses: n.merging })),
      coverage: routeCoverage(),
      sendHealth: router.sendHealth(),
      broadcast: router.broadcastAddress(),
      localBroadcasts: router.localBroadcasts(),
      outOfSubnet: router.outOfSubnet([...router.registry.list().map((n) => n.ip), ...router.getConfig().routes.flatMap((r) => [...(r.artnet?.targets ?? []), ...(r.sacn?.unicast ?? [])])]),
      destinations: router.destinations(),
      universes: engine.output.count,
      usb: { available: router.usb.binding !== undefined, ...(router.usb.error ? { error: router.usb.error } : {}), devices: router.usb.status() },
    }),
  });

  reg.register({
    name: "output.usb.list",
    title: "Interfaces DMX USB",
    titleEn: "USB DMX interfaces",
    hints: "O",
    description: "The serial ports of this machine a DMX USB interface may be on (FTDI chips first: Enttec Open DMX, USB Pro and their clones), to route a universe to with output.route.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: async () => ({ available: router.usb.binding !== undefined, ...(router.usb.error ? { error: router.usb.error } : {}), ports: await router.usb.list() }),
  });

  reg.register({
    name: "output.route",
    title: "Router un univers",
    titleEn: "Route a universe",
    hints: "IO",
    changes: ["machine"],
    description:
      "Where a universe goes, any of: an Art-Net port-address, sent as `send` says — « auto » (default) to the nodes that output it, else broadcast (unless broadcast is false), « broadcast » to the whole network, « nodes » only to the node IPs in `targets` (none: nothing is sent; a node answering every address stays out unless ticked); an sACN universe (multicast, or unicast to the IPs in `unicast`; an empty list goes back to multicast); a DMX USB interface plugged into this machine (its serial port from output.usb.list, and its kind: « open » for Open DMX and FTDI cables, « pro » for USB Pro). null removes that output; all removed, the universe is not sent. An interface feeds one universe. Takes effect at once (the fixtures there light up with the show) and is kept in the machine config.",
    right: "commands:output",
    profiles: ["setup"],
    schema: z.object({
      universe,
      artnet: z
        .object({ portAddress: z.number().int().min(0).max(MAX_ARTNET_PORT_ADDRESS), send: z.enum(["auto", "broadcast", "nodes"]).optional(), targets: z.array(z.string().min(1)).optional(), broadcast: z.boolean().nullable().optional() })
        .nullable()
        .optional(),
      sacn: z.object({ universe: z.number().int().min(1).max(63999), priority: z.number().int().min(0).max(200).optional(), unicast: z.array(z.string().min(1)).optional() }).nullable().optional(),
      usb: z.object({ path: z.string().min(1).transform((p) => portPath(p)), kind: z.enum(["open", "pro"]).default("open") }).nullable().optional(),
    }),
    run: async ({ universe: u, artnet, sacn, usb }) => {
      if (u > engine.output.count) throw new CommandError("invalid", say(`univers ${u} hors de 1..${engine.output.count}`, `universe ${u} out of 1..${engine.output.count}`));
      const routes = router.getConfig().routes;
      const before = routes.find((r) => r.universe === u);
      const next: UniverseRoute = { universe: u };
      // a field left out keeps its value: the targets stay chosen while « auto » or « broadcast » is tried;
      // an empty list, or a null broadcast, clears it
      // a node address is IPv4; a value already stored stays as it is, so a route saved before this check can still be edited
      const checkIps = (given: string[] | undefined, stored: string[] | undefined) => {
        const bad = given?.find((ip) => !stored?.includes(ip) && !isIPv4(ip));
        if (bad !== undefined) throw new CommandError("invalid", say(`« ${bad} » n'est pas une adresse IPv4`, `“${bad}” is not an IPv4 address`));
      };
      checkIps(artnet?.targets, before?.artnet?.targets);
      checkIps(sacn?.unicast, before?.sacn?.unicast);
      const a = artnet === undefined ? before?.artnet : artnet === null ? undefined : compact({ ...before?.artnet, ...artnet });
      const s = sacn === undefined ? before?.sacn : sacn === null ? undefined : compact({ ...before?.sacn, ...sacn });
      const d = usb === undefined ? before?.usb : usb === null ? undefined : usb;
      if (a) next.artnet = a;
      if (s) next.sacn = s;
      if (d) next.usb = d;
      const others = routes.filter((r) => r.universe !== u);
      const taken = usb && others.find((r) => r.usb?.path === usb.path); // only for an interface being given: an old config with two routes to one port can still be edited otherwise
      if (taken) throw new CommandError("invalid", say(`${usb.path} sort déjà l'univers ${taken.universe} : une interface DMX USB sort un seul univers`, `${usb.path} already outputs universe ${taken.universe}: a DMX USB interface outputs one universe`));
      const updated = (next.artnet || next.sacn || next.usb ? [...others, next] : others).sort((x, y) => x.universe - y.universe);
      await setRoutes(updated);
      return { routes: updated, coverage: routeCoverage() };
    },
  });

  reg.register({
    name: "output.standby",
    title: "Sortie en veille",
    titleEn: "Output on standby",
    hints: "IO",
    changes: ["machine"],
    description:
      "Standby (on): the show keeps running and following MIDI, but no Art-Net/sACN is sent, so another console (QLC+) can hold the nodes without a merge. Off: every universe is sent again at once. Kept across restarts. Used for the switchover with QLC+ (docs/bascule-qlc.md).",
    right: "commands:output",
    profiles: ["setup", "live"],
    schema: z.object({ on: z.boolean() }),
    run: async ({ on }) => {
      await setStandby(on);
      return { standby: on, ...unavailable(), foreignSources: router.foreignSources().map((f) => f.ip) };
    },
  });

  reg.register({
    name: "output.network",
    title: "Adresse réseau de la sortie",
    titleEn: "Output network address",
    hints: "I",
    changes: ["machine"],
    description:
      "Network settings of the output, kept in the machine config and used at the next start (the running output is not rebound): bindAddress, the IPv4 address of this machine the output is sent from (output.status → network.addresses; null: every interface), and onBindFailure, what a start does when that address cannot be bound: « muted » (default) starts the server with the output cut and the error in output.status → unavailable, « stop » fails the start.",
    right: "commands:output",
    profiles: ["setup"],
    schema: z.object({
      bindAddress: z.string().refine((ip) => isIPv4(ip), { error: () => say("adresse IPv4 attendue", "an IPv4 address is expected") }).nullable().optional(),
      onBindFailure: BindFailurePolicySchema.optional(),
    }),
    run: async (patch) => {
      if (patch.bindAddress === undefined && patch.onBindFailure === undefined) throw new CommandError("invalid", say("rien à changer : donner bindAddress ou onBindFailure", "nothing to change: give bindAddress or onBindFailure"));
      await network.set(patch);
      return networkStatus();
    },
  });

  reg.register({
    name: "nodes.list",
    title: "Nodes Art-Net",
    titleEn: "Art-Net nodes",
    hints: "O",
    description: "Art-Net nodes discovered on the network (ArtPollReply), with their output ports: port-address, DMX going out (data), Art-Net or sACN, merge mode. `seenAgoMs`: how long ago the node last answered; `lastSeen`: that moment as epoch milliseconds.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => router.nodes().map(({ key, ip, shortName, longName, outputAddresses, ports, mac, nodeReport, seenAgoMs, lastSeen }) => ({ key, ip, shortName, longName, outputAddresses, ports, mac, nodeReport, seenAgoMs, lastSeen })),
  });

  reg.register({
    name: "nodes.discover",
    title: "Chercher les nodes",
    titleEn: "Look for nodes",
    hints: "O",
    description: "Sends an ArtPoll now (discovery also runs every 3 s).",
    right: "commands:output",
    readOnly: true,
    profiles: ["setup"],
    schema: z.object({}),
    run: () => {
      router.poll();
      return { discovery: router.stats.discovery };
    },
  });
}
