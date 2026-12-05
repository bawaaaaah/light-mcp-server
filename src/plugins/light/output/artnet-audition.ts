/** Explicit unicast routes eligible for the bounded audition. All checks use local configuration. */
import { isIPv4, type AddressInfo } from "node:net";
import type { GuardedDelivery, OutputSink, RestorationResult } from "../engine/dmx-engine.js";
import type { OutputConfig } from "./output-router.js";
import { isBroadcast, isNetworkNumber, onSubnet, type Subnet } from "./subnet.js";
import { MAX_ARTNET_PORT_ADDRESS } from "../../../core/input-limits.js";

export interface ArtNetDatagramSocket {
  address(): AddressInfo;
  canSendCurrent?(): boolean;
  sendCurrent?(packet: Buffer, port: number, host: string, current: () => boolean, done: (err: Error | null, bytes: number) => void): boolean;
  send(packet: Buffer, port: number, host: string, done: (err: Error | null, bytes: number) => void): void;
}

export interface ArtNetAuditionOutput extends Required<OutputSink> {
  routeFor(universe: number): string | undefined;
  sendGuarded(bytes: Uint8Array, now: number, expected: Readonly<GuardedDelivery>): Promise<Readonly<GuardedDelivery> | undefined>;
  reconfigure(change: () => undefined, intent?: "resume"): Promise<RestorationResult>;
}

export interface UnicastRoute {
  universe: number;
  portAddress: number;
  hosts: string[];
}

/** A local subnet establishes the directed-broadcast boundary. A numeric off-link destination
 * could be another subnet's broadcast even when its last octet isn't 255. */
export function reviewedUnicastRoutes(config: OutputConfig, subnets: readonly Subnet[], boundAddress: string): Map<number, UnicastRoute> | undefined {
  if (config.standby || config.artSync) return;
  const routes = new Map<number, UnicastRoute>();
  const destinations = new Set<string>();
  for (const route of config.routes) {
    const artnet = route.artnet;
    if (!Number.isInteger(route.universe) || route.universe < 1 || routes.has(route.universe) || route.usb || route.sacn || !artnet || artnet.send !== "nodes" ||
        !Number.isInteger(artnet.portAddress) || artnet.portAddress < 0 || artnet.portAddress > MAX_ARTNET_PORT_ADDRESS || !artnet.targets?.length) return;
    const hosts = [...new Set(artnet.targets)];
    for (const host of hosts) {
      const first = Number(host.split(".")[0]);
      const destination = host + "/" + artnet.portAddress;
      if (!isIPv4(host) || first === 0 || first >= 224 || isBroadcast(host, subnets) || destinations.has(destination)) return;
      const candidates = subnets.filter(subnet => onSubnet(host, [subnet]));
      const source = candidates[0];
      if (candidates.length !== 1 || !source || isNetworkNumber(host, source) || (boundAddress !== "0.0.0.0" && source.address !== boundAddress)) return;
      destinations.add(destination);
    }
    routes.set(route.universe, { universe: route.universe, portAddress: artnet.portAddress, hosts });
  }
  return routes;
}
