import { useCallback, useEffect, useState, type ReactElement } from "react";
import { can, cmd, type Role } from "../api";
import { useT } from "../i18n-context";
import { UsersPanel } from "../components/UsersPanel";
import { WebMidiRelayPanel } from "../components/WebMidiRelayPanel";
import { TapTempoPanel } from "../components/TapTempoPanel";
import { RolesPanel } from "../components/RolesPanel";
import { ActivityPanel, OnlinePanel } from "../components/ActivityPanel";
import { jumpTo } from "../util";
import { broadcastTest } from "../broadcast";
import { MAX_ARTNET_PORT_ADDRESS } from "../../../src/core/input-limits.js";
import { fill } from "../intentions";
import { isFrench } from "../typography";
import { askConfirm } from "../components/AskConfirm";
import { OutputNetwork, type OutputNetworkState } from "../components/OutputNetwork";

interface Node {
  key: string;
  ip: string;
  shortName: string;
  longName: string;
  outputAddresses: number[];
  ports?: { portAddress: number; outputting: boolean; sacn: boolean; ltp: boolean; merging: boolean }[];
}
interface Os2l {
  enabled: boolean;
  port?: number;
  addresses: string[];
  clients: { address: string; since: number; beats: number; bpm?: number }[];
  log: { at: number; address: string; event: { evt: string; name?: string; state?: string; id?: number } }[];
}
type UsbKind = "open" | "pro";
type ArtnetSend = "auto" | "broadcast" | "nodes";
/** Where a universe goes now (output.status). */
interface Destinations {
  universe: number;
  artnet?: string[];
  sacn?: string[];
}
interface Route {
  universe: number;
  artnet?: { portAddress: number; send?: ArtnetSend; targets?: string[]; broadcast?: boolean };
  sacn?: { universe: number; unicast?: string[] };
  usb?: { path: string; kind: UsbKind };
}
interface UsbPort {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  ftdi: boolean;
}
interface Output {
  standby: boolean;
  unavailable?: { bindAddress: string; error: string };
  network?: OutputNetworkState;
  foreignSources: { ip: string; portAddresses: number[]; local?: boolean }[];
  merging: { ip: string; shortName: string; portAddresses: number[] }[];
  stats: { framesSent: number; packetsSent: number; errors: number; discovery: string; discoveryError?: string };
  config: { routes: Route[] };
  destinations?: Destinations[];
  coverage?: {
    unheard: { universe: number; portAddress: number }[];
    unfed: { key: string; ip: string; shortName: string; portAddress: number }[];
    misdirected?: { universe: number; portAddress: number; targets: string[]; nodes: { key: string; ip: string; shortName: string }[] }[];
  };
  sendHealth?: { windowSeconds: number; hosts: { host: string; sends: number; errors: number; failing: boolean }[] };
  /** The Art-Net broadcast address of the bound interface. */
  broadcast?: string;
  /** The broadcast addresses of this machine's subnets, 255.255.255.255 first (src/plugins/light/output/subnet.ts). */
  localBroadcasts?: string[];
  /** Node and target IPs on none of this machine's subnets: unreachable without a router. */
  outOfSubnet?: string[];
  universes?: number;
  usb?: { available: boolean; error?: string; devices: { path: string; kind: UsbKind; open: boolean; framesSent: number; error?: string }[] };
}
/** A route's change: an output set, removed (null), or left as it is (absent). */
type RouteChange = { artnet?: { portAddress: number; send?: ArtnetSend; targets?: string[] } | null; sacn?: { universe: number; unicast?: string[] } | null; usb?: { path: string; kind: UsbKind } | null };

/** A node's output ports; an older server only gives their port-addresses. */
const nodePorts = (n: Node) => n.ports ?? n.outputAddresses.map((portAddress) => ({ portAddress, outputting: false, sacn: false, ltp: false, merging: false }));

/** How an Art-Net route is sent; a route saved before the choice goes to its targets when it has some. */
const artnetSendOf = (a: NonNullable<Route["artnet"]>): ArtnetSend => a.send ?? (a.targets?.length ? "nodes" : "auto");

/** The nodes by IP (a multi-port node answers once per bind index), then the chosen IPs no node answers from. */
function nodesByIp(nodes: Node[], chosen: string[]): { ip: string; name: string; ports: ReturnType<typeof nodePorts>; seen: boolean }[] {
  const out = new Map<string, { ip: string; name: string; ports: ReturnType<typeof nodePorts>; seen: boolean }>();
  for (const n of nodes) {
    const known = out.get(n.ip);
    if (known) known.ports.push(...nodePorts(n));
    else out.set(n.ip, { ip: n.ip, name: n.shortName, ports: [...nodePorts(n)], seen: true });
  }
  for (const ip of chosen) if (!out.has(ip)) out.set(ip, { ip, name: "", ports: [], seen: false });
  return [...out.values()];
}

/** A route that reaches nobody: its sends fail (Art-Net or sACN unicast), or it aims at an address no node answers from (Art-Net). */
export interface ReachProblem {
  universe: number;
  protocol: "artnet" | "sacn";
  /** The Art-Net port-address, or the sACN universe. */
  address: number;
  failing?: { hosts: string[]; sends: number; errors: number; seconds: number; broadcast: boolean };
  /** The targets discovery does not see, and the nodes that output the address from elsewhere. */
  misdirected?: { targets: string[]; nodes: string[] };
  /** Art-Net: the route already goes to the whole network, so « broadcast » is no way out. */
  broadcasting: boolean;
  /** Art-Net: the nodes that output this port-address and are not failing, where the route can be pointed; those out of this machine's subnets last. */
  nodes: { ip: string; name: string; outOfSubnet: boolean }[];
}

/** The routes whose sends fail (output.sendHealth) or that aim at a node not seen (coverage.misdirected), by universe and protocol. */
export function reachProblems(output: Pick<Output, "config" | "destinations" | "coverage" | "sendHealth" | "broadcast" | "localBroadcasts" | "outOfSubnet">, nodes: Node[]): ReachProblem[] {
  const failingHosts = new Map((output.sendHealth?.hosts ?? []).filter((h) => h.failing).map((h) => [h.host, h]));
  const away = new Set(output.outOfSubnet ?? []);
  const isBroadcast = broadcastTest(output);
  const failing = (hosts: string[]) =>
    hosts.length
      ? { failing: { hosts, sends: hosts.reduce((a, h) => a + failingHosts.get(h)!.sends, 0), errors: hosts.reduce((a, h) => a + failingHosts.get(h)!.errors, 0), seconds: output.sendHealth!.windowSeconds, broadcast: hosts.every(isBroadcast) } }
      : {};
  const out: ReachProblem[] = [];
  for (const r of output.config.routes) {
    const sending = output.destinations?.find((d) => d.universe === r.universe);
    if (r.artnet) {
      const hosts = sending?.artnet?.filter((h) => failingHosts.has(h)) ?? [];
      const mis = output.coverage?.misdirected?.find((m) => m.universe === r.universe);
      if (hosts.length || mis) {
        const found = new Map<string, string>();
        for (const n of mis?.nodes ?? []) found.set(n.ip, n.shortName);
        if (!mis) for (const n of nodes) if (!failingHosts.has(n.ip) && nodePorts(n).some((p) => !p.sacn && p.portAddress === r.artnet!.portAddress)) found.set(n.ip, n.shortName);
        out.push({
          universe: r.universe,
          protocol: "artnet",
          address: r.artnet.portAddress,
          ...failing(hosts),
          ...(mis ? { misdirected: { targets: mis.targets, nodes: mis.nodes.map((n) => n.ip) } } : {}),
          broadcasting: artnetSendOf(r.artnet) === "broadcast" || Boolean(sending?.artnet?.some(isBroadcast)),
          nodes: [...found].map(([ip, name]) => ({ ip, name, outOfSubnet: away.has(ip) })).sort((a, b) => Number(a.outOfSubnet) - Number(b.outOfSubnet)),
        });
      }
    }
    // sACN unicast: a node that does not answer fails the same way (multicast is never « failing »)
    const sacnHosts = r.sacn?.unicast?.length ? (sending?.sacn?.filter((h) => failingHosts.has(h)) ?? []) : [];
    if (r.sacn && sacnHosts.length) out.push({ universe: r.universe, protocol: "sacn", address: r.sacn.universe, ...failing(sacnHosts), broadcasting: false, nodes: [] });
  }
  return out;
}

/** Why a route reaches nobody, in words (the hosts, their counts, the likely cause). */
function reachReasons(p: ReachProblem, t: ReturnType<typeof useT>): { failing: string; counters: string; misdirected: string } {
  const f = p.failing;
  // the reasons are stable from one poll to the next (they sit in a live region); the counters change at each one and stay out of it
  const failing = f ? (f.broadcast ? t.sendRefused : f.hosts.length > 1 ? t.sendFailingMany : t.sendFailing).replace("{hosts}", () => f.hosts.join(", ")) : "";
  const misdirected = p.misdirected ? t.sendMisdirected.replace("{targets}", () => p.misdirected!.targets.join(", ")).replace("{nodes}", () => p.misdirected!.nodes.join(", ")) : "";
  const counters = f ? t.sendCounters.replace("{sends}", String(f.sends)).replace("{errors}", String(f.errors)).replace("{seconds}", String(f.seconds)) : "";
  return { failing, counters, misdirected };
}

/** What a route sends, in words. */
function describeRoute(route: Route, t: ReturnType<typeof useT>): string {
  return [route.artnet && `Art-Net ${route.artnet.portAddress} (${t.artnetSends[artnetSendOf(route.artnet)]})`, route.sacn && `sACN ${route.sacn.universe}${route.sacn.unicast?.length ? ` (${t.sacnSends.unicast})` : ""}`, route.usb && `DMX USB ${route.usb.path} (${t.usbKinds[route.usb.kind]})`].filter(Boolean).join(" · ");
}

/** Where a universe goes now, as the server sends it: the node IPs, the broadcast or multicast address. */
function SendingNow({ hosts }: { hosts?: string[] }) {
  const t = useT();
  if (!hosts) return null;
  return (
    <small className="sending-now">
      {t.sendingNow} {hosts.length ? hosts.join(", ") : t.routeNone}
    </small>
  );
}

/** One universe's outputs, each chosen by its box: an Art-Net address, an sACN universe, a DMX USB interface. */
function RouteRow({ route, editable, ports, nodes, sending, onSave }: { route: Route; editable: boolean; ports: UsbPort[]; nodes: Node[]; sending?: Destinations; onSave: (change: RouteChange) => void }) {
  const t = useT();
  const initial = () => ({
    // the box and the typed address are two things: emptying the field must not switch the output off
    artnetOn: Boolean(route.artnet),
    artnet: route.artnet ? String(route.artnet.portAddress) : "",
    send: route.artnet ? artnetSendOf(route.artnet) : ("auto" as ArtnetSend),
    targets: route.artnet?.targets ?? [],
    sacn: route.sacn ? String(route.sacn.universe) : "",
    unicast: Boolean(route.sacn?.unicast?.length),
    sacnTargets: route.sacn?.unicast ?? [],
    usb: route.usb ?? null,
  });
  type State = ReturnType<typeof initial>;
  const [state, setState] = useState(initial);
  const key = JSON.stringify([route.artnet, route.sacn, route.usb]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `initial` is a new closure on every render; `key` (the route's content) is what says when to reset the form
  useEffect(() => setState(initial()), [key]);
  // what Save sends; also what tells a change
  const change = (s: State): RouteChange => ({
    artnet: !s.artnetOn ? null : { portAddress: Number(s.artnet), send: s.send, targets: s.targets },
    sacn: s.sacn === "" ? null : { universe: Number(s.sacn), unicast: s.unicast ? s.sacnTargets : [] },
    usb: s.usb,
  });
  const changed = JSON.stringify(change(state)) !== JSON.stringify(change(initial()));
  const label = `${t.universe} ${route.universe}`;
  if (!editable)
    return (
      <li>
        {label} → {describeRoute(route, t)}
        {!route.artnet && !route.sacn && !route.usb && <small className="hint">{t.routeNone}</small>}
      </li>
    );
  const toggle = (list: string[], ip: string, on: boolean) => (on ? [...new Set([...list, ip])] : list.filter((x) => x !== ip));
  // « auto » lists the nodes it sends to, « nodes » every node to tick; « broadcast » goes to all of them
  const sacnNodes = nodesByIp(nodes, state.sacnTargets).filter((n) => !n.seen || n.ports.some((p) => p.sacn));
  // the interface of the route stays listed while unplugged
  const choices = route.usb && !ports.some((p) => p.path === route.usb!.path) ? [...ports, { path: route.usb.path, ftdi: false, unplugged: true }] : ports;
  const invalidArtnet = state.artnetOn && (state.artnet === "" || !Number.isInteger(Number(state.artnet)) || Number(state.artnet) < 0 || Number(state.artnet) > MAX_ARTNET_PORT_ADDRESS);
  // the address being typed; none while it is invalid (Number("") is 0, which would preview the nodes of address 0)
  const address = invalidArtnet ? null : Number(state.artnet);
  const artnetNodes = nodesByIp(nodes, state.send === "nodes" ? state.targets : []).filter((n) => state.send === "nodes" || (address !== null && n.ports.some((p) => !p.sacn && p.portAddress === address)));
  const firstPort = (ports.find((p) => p.ftdi) ?? ports[0])?.path;
  return (
    <li className="row route">
      <strong className="nowrap">{label}</strong> →
      <span className="out">
        <label>
          <input type="checkbox" checked={state.artnetOn} onChange={(e) => setState({ ...state, artnetOn: e.target.checked, artnet: e.target.checked && state.artnet === "" ? String(route.artnet?.portAddress ?? route.universe - 1) : state.artnet })} /> Art-Net
        </label>
        {state.artnetOn && (
          <>
            <input type="number" min={0} max={MAX_ARTNET_PORT_ADDRESS} aria-invalid={invalidArtnet} aria-describedby={invalidArtnet ? `artnet-error-${route.universe}` : undefined} aria-label={`${label} · Art-Net`} value={state.artnet} onChange={(e) => setState({ ...state, artnet: e.target.value })} />
            {invalidArtnet && <span className="error" id={`artnet-error-${route.universe}`}>{fill(t.artnetAddressError, { max: MAX_ARTNET_PORT_ADDRESS.toLocaleString(isFrench(t) ? "fr-FR" : "en-US") })}</span>}
            <span className="send-choice" role="radiogroup" aria-label={`${label} · ${t.artnetSend}`}>
              {(["auto", "broadcast", "nodes"] as const).map((m) => (
                <label key={m}>
                  <input type="radio" name={`artnet-send-${route.universe}`} checked={state.send === m} onChange={() => setState({ ...state, send: m })} /> {t.artnetSends[m]}
                </label>
              ))}
            </span>
            <small className="hint send-help">{t.artnetSendHelp[state.send]}</small>
            {state.send !== "broadcast" && (state.send === "nodes" || address !== null) && (
              <ul className="send-nodes">
                {artnetNodes.length === 0 && <li className="hint">{state.send === "nodes" ? t.noNodes : route.artnet?.broadcast === false ? t.artnetNoOutputQuiet : t.artnetNoOutput}</li>}
                {artnetNodes.map((n) => {
                  const outputs = address !== null && n.ports.some((p) => !p.sacn && p.portAddress === address);
                  const live = sending?.artnet?.includes(n.ip);
                  const name = (
                    <>
                      <span className={`dot ${live ? "ok" : "idle"}`} title={live ? t.receivesNow : t.receivesNot} /> {n.name} {n.ip}
                    </>
                  );
                  return (
                    <li key={n.ip}>
                      {state.send === "nodes" ? (
                        <label>
                          <input type="checkbox" checked={state.targets.includes(n.ip)} onChange={(e) => setState({ ...state, targets: toggle(state.targets, n.ip, e.target.checked) })} />
                          {name}
                        </label>
                      ) : (
                        name
                      )}
                      {outputs ? <small className="hint"> · {t.outputsAddress} {address}</small> : address !== null && n.seen && <small className="hint"> · {t.otherAddresses} {[...new Set(n.ports.filter((p) => !p.sacn).map((p) => p.portAddress))].join(", ") || "—"}</small>}
                      {!n.seen && <small className="warn"> · {t.nodeUnseen}</small>}
                    </li>
                  );
                })}
              </ul>
            )}
            <SendingNow hosts={sending?.artnet} />
          </>
        )}
      </span>
      <span className="out">
        <label>
          <input type="checkbox" checked={state.sacn !== ""} onChange={(e) => setState({ ...state, sacn: e.target.checked ? String(route.sacn?.universe ?? route.universe) : "" })} /> sACN
        </label>
        {state.sacn !== "" && (
          <>
            <input type="number" min={1} max={63999} aria-label={`${label} · sACN`} value={state.sacn} onChange={(e) => setState({ ...state, sacn: e.target.value })} />
            <span className="send-choice" role="radiogroup" aria-label={`${label} · ${t.artnetSend} sACN`}>
              {(["multicast", "unicast"] as const).map((m) => (
                <label key={m}>
                  <input type="radio" name={`sacn-send-${route.universe}`} checked={state.unicast === (m === "unicast")} onChange={() => setState({ ...state, unicast: m === "unicast" })} /> {t.sacnSends[m]}
                </label>
              ))}
            </span>
            {state.unicast && (
              <ul className="send-nodes">
                {sacnNodes.length === 0 && <li className="hint">{t.noSacnNodes}</li>}
                {sacnNodes.map((n) => (
                  <li key={n.ip}>
                    <label>
                      <input type="checkbox" checked={state.sacnTargets.includes(n.ip)} onChange={(e) => setState({ ...state, sacnTargets: toggle(state.sacnTargets, n.ip, e.target.checked) })} />
                      <span className={`dot ${sending?.sacn?.includes(n.ip) ? "ok" : "idle"}`} /> {n.name} {n.ip}
                    </label>
                    {!n.seen && <small className="warn"> · {t.nodeUnseen}</small>}
                  </li>
                ))}
              </ul>
            )}
            <SendingNow hosts={sending?.sacn} />
          </>
        )}
      </span>
      <span className="out">
        <label title={firstPort || state.usb ? undefined : t.usbNone}>
          <input type="checkbox" checked={state.usb !== null} disabled={!firstPort && !state.usb} onChange={(e) => setState({ ...state, usb: e.target.checked ? (route.usb ?? { path: firstPort!, kind: "open" }) : null })} /> DMX USB
        </label>
        {state.usb && (
          <>
            <select aria-label={`${label} · DMX USB`} value={state.usb.path} onChange={(e) => setState({ ...state, usb: { ...state.usb!, path: e.target.value } })}>
              {choices.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.path}
                  {"unplugged" in p ? ` (${t.usbUnplugged})` : p.manufacturer ? ` · ${p.manufacturer}` : ""}
                </option>
              ))}
            </select>
            <select aria-label={`${label} · ${t.usbKind}`} value={state.usb.kind} onChange={(e) => setState({ ...state, usb: { ...state.usb!, kind: e.target.value as UsbKind } })}>
              <option value="open">{t.usbKinds.open}</option>
              <option value="pro">{t.usbKinds.pro}</option>
            </select>
          </>
        )}
      </span>
      {changed && (
        <button className="primary" disabled={invalidArtnet} onClick={() => onSave(change(state))}>
          {t.save}
        </button>
      )}
    </li>
  );
}

export function SettingsPage({ role }: { role: Role }): ReactElement {
  const t = useT();
  const [nodes, setNodes] = useState<Node[]>([]);
  const [output, setOutput] = useState<Output | null>(null);
  const [os2l, setOs2l] = useState<Os2l | null>(null);
  const [error, setError] = useState("");
  const [added, setAdded] = useState<number[]>([]);
  const [ports, setPorts] = useState<UsbPort[]>([]);
  const routing = can(role, "commands:output");
  const admin = can(role, "auth:admin");
  const showSettings = can(role, "show:write");

  const load = useCallback(() => {
    void cmd<Node[]>("nodes.list").then(setNodes).catch(() => undefined);
    void cmd<Output>("output.status").then(setOutput).catch(() => undefined);
    void cmd<Os2l>("os2l.status").then(setOs2l).catch(() => undefined);
  }, []);
  const loadPorts = useCallback(() => void cmd<{ ports: UsbPort[] }>("output.usb.list").then((r) => setPorts(r.ports)).catch(() => undefined), []);
  useEffect(() => {
    if (!showSettings) return;
    load();
    loadPorts();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [load, loadPorts, showSettings]);
  // the light moves at once: asked first, unless nothing is sent (standby)
  const route = (universe: number, change: RouteChange, question = t.routeConfirm): void => {
    if (output?.standby) return send(universe, change); // nothing is sent on standby: nothing to ask
    void askConfirm(t, question).then((yes) => (yes ? send(universe, change) : undefined));
  };
  const send = (universe: number, change: RouteChange) => {
    setError("");
    const { artnet, sacn, usb } = change;
    void cmd("output.route", {
      universe,
      ...(artnet === undefined ? {} : { artnet }),
      ...(sacn === undefined ? {} : { sacn }),
      ...(usb === undefined ? {} : { usb }),
    }).then(
      () => (setAdded((a) => a.filter((u) => u !== universe)), load()),
      (e: Error) => setError(e.message),
    );
  };
  const routes = [...(output?.config.routes ?? []), ...added.filter((u) => !output?.config.routes.some((r) => r.universe === u)).map((universe) => ({ universe }))].sort((a, b) => a.universe - b.universe);
  const nextUniverse = Array.from({ length: output?.universes ?? 0 }, (_, i) => i + 1).find((u) => !routes.some((r) => r.universe === u));

  return (
    <div className="settings">
      <nav className="jump" aria-label={t.onThisPage}>
        {showSettings && <a href="#settings-output" onClick={(e) => jumpTo(e, "settings-output")}>{t.output}</a>}
        {admin && <a href="#settings-web-midi" onClick={(e) => jumpTo(e, "settings-web-midi")}>{t.webMidiRelay.title}</a>}
        {admin && <a href="#settings-tap-tempo" onClick={(e) => jumpTo(e, "settings-tap-tempo")}>{t.tapTempo.title}</a>}
        <a href="#settings-users" onClick={(e) => jumpTo(e, "settings-users")}>{t.users}</a>
        {admin && <a href="#settings-roles" onClick={(e) => jumpTo(e, "settings-roles")}>{t.roles}</a>}
        {showSettings && <a href="#settings-activity" onClick={(e) => jumpTo(e, "settings-activity")}>{t.activity}</a>}
      </nav>
      {showSettings && <div className="cols" id="settings-output">
        <section>
          <h2>{t.output}</h2>
          {output?.unavailable && (
            <div className="output-cut" role="alert">
              <p className="error">⚠ {t.outputNetwork.failed(output.unavailable.bindAddress)} <small>({output.unavailable.error})</small></p>
              <p>{t.outputNetwork.fix}</p>
            </div>
          )}
          {output && (
            <div className="row standby-bar">
              {output.standby ? (
                <button className="primary" onClick={() => void askConfirm(t, t.takeOverConfirm).then((yes) => (yes ? cmd("output.standby", { on: false }).then(() => cmd<Output>("output.status").then(setOutput)) : undefined))}>
                  ▶ {t.takeOver}
                </button>
              ) : (
                <button onClick={() => void askConfirm(t, t.standbyConfirm).then((yes) => (yes ? cmd("output.standby", { on: true }).then(() => cmd<Output>("output.status").then(setOutput)) : undefined))}>⏸ {t.goStandby}</button>
              )}
              {output.standby && <span className="badge standby">{t.standby}</span>}
            </div>
          )}
          {output?.foreignSources.map((f) => (
            <p key={f.ip} className={output.standby ? "hint" : "error"}>
              {output.standby ? t.otherHolds : `⚠ ${t.otherSource}${t.colon}`} {f.ip}
              {f.local ? ` (${t.thisMachine})` : ""} (Art-Net {f.portAddresses.join(", ")})
            </p>
          ))}
          {output?.merging.map((n) => (
            <p key={n.ip} className="error">
              ⚠ {n.shortName || n.ip} {t.merging} (Art-Net {n.portAddresses.join(", ")})
            </p>
          ))}
          {output && (
            <p>
              {output.stats.framesSent} {t.outputStats.frames} · {output.stats.packetsSent} {t.outputStats.packets} · {output.stats.errors} {t.outputStats.errors} · {t.outputStats.discovery} {output.stats.discovery}
              {output.stats.discoveryError && <small className="warn"> ({output.stats.discoveryError})</small>}
            </p>
          )}
          {output?.network && <OutputNetwork network={output.network} cut={Boolean(output.unavailable)} editable={routing} onSaved={load} />}
          <h2>{t.routes}</h2>
          {routing && <p className="hint">{t.routeHelp}</p>}
          {error && <p className="error">{error}</p>}
          <ul className="routes">
            {routes.map((r) => (
              <RouteRow key={r.universe} route={r} editable={routing} ports={ports} nodes={nodes} sending={output?.destinations?.find((d) => d.universe === r.universe)} onSave={(change) => route(r.universe, change)} />
            ))}
          </ul>
          {routing && nextUniverse !== undefined && (
            <button className="ghost" onClick={() => setAdded((a) => [...a, nextUniverse])}>
              {t.routeAdd} {nextUniverse}
            </button>
          )}
          {routing && (
            <button className="ghost" onClick={loadPorts}>
              {t.usbRefresh}
            </button>
          )}
          {output?.usb && !output.usb.available && output.config.routes.some((r) => r.usb) && <p className="warn">⚠ {t.usbOff} ({output.usb.error})</p>}
          {(output?.usb?.devices.length ?? 0) > 0 && (
            <>
              <h2>{t.usbTitle}</h2>
              <ul className="usb">
                {output!.usb!.devices.map((d) => (
                  <li key={d.path}>
                    <span className={`dot ${d.open ? "ok" : "idle"}`} /> {d.path} ({t.usbKinds[d.kind]}) · {d.open ? `${t.usbSending}${d.kind === "open" ? ` (${d.framesSent})` : ""}` : t.usbClosed}
                    {d.error && <small className="warn"> · {d.error}</small>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {output?.coverage?.unheard.map((u) => (
            <p key={u.universe} className="warn">
              ⚠ {t.universe} {u.universe} → Art-Net {u.portAddress}{t.colon} {t.unheard}
              {routing &&
                output.coverage!.unfed.map((p) => (
                  <button key={p.key + p.portAddress} onClick={() => route(u.universe, { artnet: { portAddress: p.portAddress } })}>
                    → {p.shortName || p.ip} (Art-Net {p.portAddress})
                  </button>
                ))}
            </p>
          ))}
          {output &&
            reachProblems(output, nodes).map((p) => {
              // broadcast first, the way out that needs no address; then the nodes found, those out of reach marked
              const offerBroadcast = routing && p.protocol === "artnet" && !p.broadcasting;
              const retarget = routing && p.protocol === "artnet" ? p.nodes : [];
              const reasons = reachReasons(p, t);
              return (
                <div key={`reach-${p.protocol}-${p.universe}`} className="warn reach" role="status">
                  <p>
                    ⚠ {t.universe} {p.universe} → {p.protocol === "artnet" ? "Art-Net" : "sACN"} {p.address}
                    {t.colon} {reasons.failing}
                    {/* the counters right after the failure they count, before the misdirection */}
                    {reasons.counters && (
                      <>
                        {" "}
                        <small aria-live="off">{reasons.counters}</small>
                      </>
                    )}
                    {reasons.failing && reasons.misdirected ? " ; " : ""}
                    {reasons.misdirected}
                  </p>
                  {(offerBroadcast || retarget.length > 0) && (
                    <div className="row reach-actions">
                      {offerBroadcast && (
                        <button className="primary" onClick={() => route(p.universe, { artnet: { portAddress: p.address, send: "broadcast" } }, t.broadcastConfirm)}>
                          {t.goBroadcast}
                        </button>
                      )}
                      {retarget.map((n, i) => (
                        <button
                          key={n.ip}
                          className={!offerBroadcast && i === 0 && !n.outOfSubnet ? "primary" : undefined}
                          title={n.outOfSubnet ? t.outOfSubnet : undefined}
                          onClick={() => route(p.universe, { artnet: { portAddress: p.address, send: "nodes", targets: [n.ip] } }, t.retargetConfirm.replace("{ip}", n.ip))}
                        >
                          {t.retargetTo} {n.name || n.ip} ({n.ip}){n.outOfSubnet ? ` ⚠ ${t.outOfSubnet}` : ""}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          <h2>{t.nodes}</h2>
          {nodes.length === 0 && <p className="hint">{t.noNodes}</p>}
          <ul className="nodes">
            {nodes.map((n) => (
              <li key={n.key}>
                <strong>{n.shortName}</strong> {n.ip} <small className="hint">{n.longName}</small>
                <ul>
                  {nodePorts(n).map((p) => {
                    const unfed = output?.coverage?.unfed.some((u) => u.key === n.key && u.portAddress === p.portAddress);
                    return (
                      <li key={p.portAddress}>
                        <span className={`dot ${p.outputting ? "ok" : "idle"}`} /> {p.sacn ? "sACN" : "Art-Net"} {p.portAddress} · {p.outputting ? t.portLive : t.portIdle}
                        {p.ltp && " · LTP"}
                        {unfed && <small className="hint"> · {t.unfed}</small>}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
          <button onClick={() => void cmd("nodes.discover")}>{t.discover}</button>
          <h2>{t.os2lTitle}</h2>
          <p className="hint">{t.os2lHelp}</p>
          {os2l && !os2l.enabled && <p className="hint">{t.os2lOff}</p>}
          {os2l?.enabled && (
            <div className="os2l">
              <p>
                {t.os2lAddress}{t.colon} <code>{(os2l.addresses.length ? os2l.addresses : ["—"]).map((a) => `${a}:${os2l.port ?? "—"}`).join(" · ")}</code>
              </p>
              {os2l.clients.length === 0 && <p className="hint">{t.os2lNone}</p>}
              <ul>
                {os2l.clients.map((c) => (
                  <li key={`${c.address}-${c.since}`}>
                    <span className="dot ok" /> {c.address} · {c.bpm ? `${c.bpm.toFixed(1)} BPM` : "—"} · {c.beats} {t.os2lBeats}
                  </li>
                ))}
              </ul>
              {os2l.log.length > 0 && (
                <p className="hint">
                  {t.os2lLast} : {os2l.log.map((e) => (e.event.evt === "btn" ? `${e.event.name} (${e.event.state})` : `cmd ${e.event.id}`)).join(" · ")}
                </p>
              )}
            </div>
          )}
        </section>
      </div>}
      {admin && <WebMidiRelayPanel />}
      {admin && <TapTempoPanel />}
      <section id="settings-users">
        <UsersPanel role={role} />
      </section>
      {admin && (
        <section id="settings-roles">
          <RolesPanel />
        </section>
      )}
      {showSettings && (
        <section id="settings-activity">
          <OnlinePanel />
          <ActivityPanel />
        </section>
      )}
    </div>
  );
}
