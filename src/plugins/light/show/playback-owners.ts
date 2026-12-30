import { sameTempo, SHOW_TEMPO, type PlaybackTempo } from "../engine/player.js";
import type { Origin } from "../commands/registry.js";
import type { Look, SavedLookGuard, Snapshot, SubLook } from "./model.js";

export interface LaunchCaller {
  origin?: Origin;
  role?: string;
  scopes?: SavedLookGuard["scopes"];
  auto?: boolean;
  confirm?: boolean;
  /** Check the root even when it has no links, as the look.go command always does. */
  checkRules?: boolean;
  /** live.adjust restricts every descendant to non-dangerous, manually eligible looks. */
  safeOnly?: boolean;
  /**
   * A look with a hand-over (T59). `checked`: the looks whose rules were checked with the launch that began the chain.
   * `from`: the looks this one took the place of, empty once it is asked for by itself.
   */
  chain?: { from: readonly string[]; checked: ReadonlySet<string> };
}

export const automaticLaunch = (caller: LaunchCaller): boolean =>
  caller.auto ?? (caller.origin === "timeline" || caller.origin === "mcp" || caller.origin === "ableset");

/** Only restrictions are carried forward. Recalling the state never grants the earlier operator's privileges. */
function savedGuard(caller: LaunchCaller): SavedLookGuard | undefined {
  const scopes = caller.scopes?.slice() ?? [];
  if ((caller.role || (caller.origin && caller.origin !== "system")) && !scopes.some((s) => s.origin === caller.origin && s.role === caller.role)) scopes.push({ origin: caller.origin, role: caller.role });
  const auto = automaticLaunch(caller);
  return auto || caller.safeOnly || scopes.length ? { ...(auto ? { auto: true } : {}), ...(caller.safeOnly ? { safeOnly: true } : {}), ...(scopes.length ? { scopes } : {}) } : undefined;
}

export const recallCaller = (caller: LaunchCaller, guard?: SavedLookGuard): LaunchCaller =>
  guard ? { ...caller, auto: automaticLaunch(caller) || guard.auto, safeOnly: caller.safeOnly || guard.safeOnly, scopes: guard.scopes } : caller;

/** Entry and exit keep wall-clock seconds, even when the musical clock follows another parent. */
export interface PlaybackSettings {
  tempo: PlaybackTempo;
  entryFade: number;
  exitFade: number;
}

export function playbackSettings(look: Look, parent?: PlaybackSettings, link?: SubLook): PlaybackSettings {
  const fade = (key: "entryFade" | "exitFade") => {
    const override = link?.[key];
    if (override?.mode === "parent" && parent) return parent[key];
    return override?.mode === "fixed" ? override.seconds : look.timing[key];
  };
  let tempo = link?.tempo ?? SHOW_TEMPO;
  if (link?.tempo?.mode === "relative" && parent) {
    const factor = link.tempo.multiplier;
    tempo = parent.tempo.mode === "fixed" ? { mode: "fixed", bpm: parent.tempo.bpm * factor } : { mode: "relative", multiplier: parent.tempo.multiplier * factor };
  }
  return { tempo, entryFade: fade("entryFade"), exitFade: fade("exitFade") };
}

export const samePlayback = (a: PlaybackSettings, b: PlaybackSettings): boolean =>
  sameTempo(a.tempo, b.tempo) && a.entryFade === b.entryFade && a.exitFade === b.exitFade;

interface ParentHold {
  parent: string;
  caller: LaunchCaller;
  /** When this parent started or was rebuilt. Inherited tempo changes never relaunch it. */
  order: number;
  /** Motion priority of this parent (which may itself be held). */
  priority: number;
  settings: PlaybackSettings;
}

/** Who keeps each running look alive. A direct trigger and a playback fader are roots; a parent is an edge. */
export class PlaybackOwners {
  readonly direct = new Map<string, LaunchCaller>();
  private readonly playbacks = new Map<string, Map<string, LaunchCaller>>();
  private readonly parents = new Map<string, Map<string, ParentHold>>();

  /** An idempotent trigger cannot unpin an independently held hand. An explicit hand can pin an automatic root. */
  private source(previous: LaunchCaller | undefined, incoming: LaunchCaller): LaunchCaller {
    const restriction = (caller: LaunchCaller) => caller.safeOnly ? 2 : automaticLaunch(caller) ? 1 : 0;
    return previous && restriction(previous) <= restriction(incoming) ? previous : incoming;
  }

  holdDirect(look: string, caller: LaunchCaller): void {
    const previous = this.direct.get(look);
    const kept = this.source(previous, caller);
    // the hold stays a successor only while every launch of it came from a hand-over
    const successor = caller.chain?.from.length && (!previous || previous.chain?.from.length);
    const from = successor ? Array.from(new Set([...(previous?.chain?.from ?? []), ...(caller.chain?.from ?? [])])) : [];
    // what any of these launches had checked stays checked, whichever caller is kept
    const checked = new Set([...(previous?.chain?.checked ?? []), ...(caller.chain?.checked ?? [])]);
    this.direct.set(look, previous?.chain || caller.chain ? { ...kept, chain: { from, checked } } : kept);
  }

  releaseDirect(look: string): void {
    this.direct.delete(look);
  }

  needsPlayback(look: string, group: string, caller: LaunchCaller): boolean {
    const previous = this.playbacks.get(look)?.get(group);
    return this.source(previous, caller) !== previous;
  }

  holdPlayback(look: string, group: string, caller: LaunchCaller): void {
    const groups = this.playbacks.get(look) ?? new Map<string, LaunchCaller>();
    groups.set(group, this.source(groups.get(group), caller));
    this.playbacks.set(look, groups);
  }

  playbackHolds(): Record<string, { groups: string[]; direct: boolean }> {
    return Object.fromEntries(Array.from(this.playbacks, ([id, groups]) => [id, { groups: Array.from(groups.keys()), direct: this.direct.has(id) }]));
  }

  /** The playback faders that keep this look running. */
  playbackGroups(look: string): string[] {
    return Array.from(this.playbacks.get(look)?.keys() ?? []);
  }

  releasePlayback(look: string, group: string): boolean {
    const groups = this.playbacks.get(look);
    if (!groups?.delete(group)) return false;
    if (!groups.size) this.playbacks.delete(look);
    return true;
  }

  savedGuards(look: string): NonNullable<Snapshot["lookGuards"]>[string] | undefined {
    const direct = this.direct.get(look);
    const hand = direct && savedGuard(direct);
    const groups = Array.from(this.playbacks.get(look) ?? []).flatMap(([id, source]) => {
      const guard = savedGuard(source);
      return guard ? [[id, guard] as const] : [];
    });
    return hand || groups.length ? { ...(hand ? { direct: hand } : {}), ...(groups.length ? { playbacks: Object.fromEntries(groups) } : {}) } : undefined;
  }

  rootCallers(look: string): LaunchCaller[] {
    const callers = Array.from(this.playbacks.get(look)?.values() ?? []);
    const direct = this.direct.get(look);
    if (direct) callers.push(direct);
    return callers;
  }

  isRoot(look: string): boolean {
    return this.direct.has(look) || this.playbacks.has(look);
  }

  hold(look: string, hold: ParentHold): void {
    const parents = this.parents.get(look) ?? new Map<string, ParentHold>();
    parents.set(hold.parent, hold);
    this.parents.set(look, parents);
  }

  release(look: string, parent: string): boolean {
    const parents = this.parents.get(look);
    if (!parents?.delete(parent)) return false;
    if (!parents.size) this.parents.delete(look);
    return true;
  }

  heldBy(look: string): ParentHold[] {
    return Array.from(this.parents.get(look)?.values() ?? []).sort((a, b) => a.order - b.order);
  }

  forget(look: string): void {
    this.direct.delete(look);
    this.playbacks.delete(look);
    this.parents.delete(look);
  }

  fork(): PlaybackOwners {
    const copy = new PlaybackOwners();
    for (const [id, caller] of this.direct) copy.direct.set(id, caller);
    for (const [id, groups] of this.playbacks) for (const [group, caller] of groups) copy.holdPlayback(id, group, caller);
    for (const [id, parents] of this.parents) for (const hold of parents.values()) copy.hold(id, hold);
    return copy;
  }
}
