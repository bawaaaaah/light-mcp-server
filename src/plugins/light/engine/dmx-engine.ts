/**
 * DMX engine: show renderer (looks, groups, venue) + programmer (parked channels) + blackout, rendered into the output universes
 * on every frame of the Ticker (regular 44 Hz ticks + immediate frames on state changes).
 * The rules mask (docs/specs/rules-limits.md) comes next, as the last stage before output.
 */
import type { AuditionPlan, DmxAudition } from "./dmx-audition.js";
import { realClock, Ticker, type TickerClock, type TickerOptions } from "./ticker.js";
import { UniverseStore } from "../output/universes.js";

export interface GuardedDelivery extends Pick<AuditionPlan, "universe" | "route"> {
  phase: "audition" | "restore";
}

interface OutputSink {
  send(buffers: readonly Uint8Array[], nowMs: number): void;
  /** Reject before handing bytes to a different or inactive destination. Return this exact per-frame
   * object only after all reviewed local outputs accepted this frame. No device acknowledgement is implied. */
  sendGuarded?(buffers: readonly Uint8Array[], nowMs: number, expected: Readonly<GuardedDelivery>): Readonly<GuardedDelivery> | undefined;
}
export type EngineFrameListener = (nowMs: number) => void;

export type EngineStopResult = "stopped" | "restoration-failed";
const RESTORE_TIMEOUT_MS = 250;

export class DmxEngine {
  readonly output: UniverseStore;
  /** universe (1-based) → channel (1-based) → value */
  private readonly programmer = new Map<number, Map<number, number>>();
  private blackout = false;
  private blackoutKeep: (() => Map<number, number[]>) | undefined;
  private readonly ticker: Ticker;
  private readonly listeners = new Set<EngineFrameListener>();
  /** Show renderer (looks, groups, venue conversion), called before parks and blackout. */
  private renderer: ((buffers: Uint8Array[], auditionBeforeRules?: () => void) => void) | undefined;
  private auditionBuffers?: Uint8Array[];
  /** A candidate has been attempted. Only an ordinary guarded frame accepted by the sink clears it. */
  private outstanding?: Readonly<AuditionPlan>;
  private sink?: OutputSink;
  private beforeSend?: () => void;
  private stopResult?: Promise<EngineStopResult>;
  private restoreDeadline?: number;
  private finishStop?: (result: EngineStopResult) => void;
  private outputRevision = 0;
  private rendering = false;
  private readonly clock: TickerClock;
  /** What still holds after the parks (the locked rules): a forced channel overrides the show, not that. */
  private guard: ((buffers: Uint8Array[]) => void) | undefined;
  frames = 0;

  constructor(universes: number, tickerOptions: TickerOptions = {}, private readonly audition?: DmxAudition) {
    this.clock = tickerOptions.clock ?? realClock;
    this.output = new UniverseStore(universes);
    this.ticker = new Ticker((now) => this.frame(now), tickerOptions);
  }

  start(): void {
    if (this.finishStop) return;
    if (this.stopResult) this.audition?.cancel();
    this.stopResult = undefined;
    this.ticker.start();
  }

  /** Keep the sink and frame loop alive for a bounded guarded return. Reentrant stops share the outcome. */
  stop(): Promise<EngineStopResult> {
    if (this.stopResult) return this.stopResult;
    let timeout: unknown;
    this.stopResult = new Promise(resolve => {
      this.finishStop = result => {
        this.ticker.stop();
        if (timeout !== undefined) this.clock.clearTimeout(timeout);
        this.restoreDeadline = undefined;
        this.finishStop = undefined;
        resolve(result);
      };
    });
    this.audition?.cancel();
    if (!this.outstanding) this.finishStop?.("stopped");
    else {
      this.restoreDeadline = this.clock.now() + RESTORE_TIMEOUT_MS;
      timeout = this.clock.setTimeout(() => this.finishStop?.("restoration-failed"), RESTORE_TIMEOUT_MS);
      if (this.rendering) this.requestFrame();
      else this.frame(this.clock.now());
    }
    return this.stopResult;
  }

  /** One synchronous transfer to the output router. Observers run after this boundary. */
  setOutputSink(sink: OutputSink | OutputSink["send"], beforeSend?: () => void): void {
    if (this.sink) throw new Error("DMX output sink is already installed");
    this.sink = typeof sink === "function" ? { send: sink } : sink;
    this.beforeSend = beforeSend;
  }

  /** A post-transfer notification. Only the output sink receives transmit buffers. */
  onFrame(fn: EngineFrameListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Renders a frame as soon as possible (call after any state change). */
  requestFrame(): void {
    this.ticker.requestFrame();
  }

  setRenderer(fn: (buffers: Uint8Array[], auditionBeforeRules?: () => void) => void): void {
    this.renderer = fn;
    this.outputRevision++;
  }

  setGuard(fn: (buffers: Uint8Array[]) => void): void {
    this.guard = fn;
    this.outputRevision++;
  }

  park(universe: number, channel: number, value: number): void {
    this.output.check(universe, channel);
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError(`valeur ${value} hors de 0..255`);
    this.audition?.cancelSlot(universe, channel);
    let u = this.programmer.get(universe);
    if (!u) this.programmer.set(universe, (u = new Map<number, number>()));
    if (u.get(channel) !== value) this.outputRevision++;
    u.set(channel, value);
  }

  release(universe?: number, channels?: number[]): number {
    if (universe === undefined) {
      const parked = [...this.programmer.values()].reduce((a, m) => a + m.size, 0);
      if (parked) this.outputRevision++;
      this.programmer.clear();
      return parked;
    }
    this.output.check(universe);
    const u = this.programmer.get(universe);
    if (!u) return 0;
    if (!channels) {
      const parked = u.size;
      if (parked) this.outputRevision++;
      this.programmer.delete(universe);
      return parked;
    }
    let n = 0;
    for (const c of channels) if (u.delete(c)) n += 1;
    if (n) this.outputRevision++;
    return n;
  }

  /** Channels forced from the DMX console, every universe together. */
  parkedCount(): number {
    return [...this.programmer.values()].reduce((n, u) => n + u.size, 0);
  }

  /** The slots (0-based, per universe) the DMX console forces now: what the hard motion lock leaves to it (T26, Q4). */
  parkedSlots(): Map<number, Set<number>> {
    return new Map([...this.programmer].map(([u, m]) => [u, new Set([...m.keys()].map((ch) => ch - 1))]));
  }

  parked(universe: number): Record<number, number> {
    return Object.fromEntries(this.programmer.get(universe) ?? []);
  }

  setBlackout(on: boolean): void {
    if (on) this.audition?.cancel();
    if (on !== this.blackout) this.outputRevision++;
    this.blackout = on;
  }

  isBlackout(): boolean {
    return this.blackout;
  }

  /** Slots (universe → 0-based indices) that Blackout leaves untouched: moving heads' pan/tilt. */
  setBlackoutKeep(fn: () => Map<number, number[]>): void {
    this.blackoutKeep = fn;
    this.outputRevision++;
  }

  /** Computes the output buffers. Exposed for tests and previews. */
  render(): readonly Uint8Array[] {
    if (!this.rendering && !this.outstanding) this.computeFrame(this.output.buffers);
    return this.output.buffers;
  }

  private computeFrame(buffers: Uint8Array[], plan?: Readonly<AuditionPlan>): boolean {
    const staged = Boolean(this.outstanding);
    if (staged && (!this.renderer || !this.guard)) return false;
    for (const buf of buffers) buf.fill(0);
    let applied = false;
    try {
      const slot = plan;
      this.renderer?.(buffers, slot ? () => {
        buffers[slot.universe - 1]![slot.channel - 1] = slot.value;
        applied = true;
      } : undefined);
    } catch (err) {
      console.warn("render:", (err as Error).message);
      if (staged) {
        this.audition?.cancel();
        return false;
      }
    }
    for (let u = 1; u <= this.output.count; u++) {
      const buf = buffers[u - 1]!;
      for (const [ch, v] of this.programmer.get(u) ?? []) buf[ch - 1] = v;
    }
    try {
      this.guard?.(buffers);
    } catch (err) {
      console.warn("guard:", (err as Error).message);
      if (staged) {
        this.audition?.cancel();
        return false;
      }
    }
    if (plan && !applied) {
      this.audition?.cancel();
      return false;
    }
    if (this.blackout) {
      // Light goes out, heads stay where they are (a blackout must not make them swing).
      const keep = this.blackoutKeep?.() ?? new Map<number, number[]>();
      for (let u = 1; u <= this.output.count; u++) {
        const buf = buffers[u - 1]!;
        const slots = keep.get(u);
        if (!slots?.length) {
          buf.fill(0);
          continue;
        }
        const kept = slots.map((i) => [i, buf[i]!] as const);
        buf.fill(0);
        for (const [i, v] of kept) buf[i] = v;
      }
    }
    return true;
  }

  private frame(now: number): void {
    if (this.rendering) return;
    this.rendering = true;
    try {
      let plan = this.stopResult ? undefined : this.audition?.current();
      if (plan) {
        const otherTrial = this.outstanding !== undefined && this.outstanding !== plan;
        if (otherTrial || this.blackout || !this.renderer || !this.guard || !this.sink?.sendGuarded
          || plan.universe > this.output.count || this.programmer.get(plan.universe)?.has(plan.channel)) {
          this.audition?.cancel();
          plan = undefined;
        } else {
          // The first admitted render owes a guarded return even if its renderer or guard fails.
          this.outstanding = plan;
        }
      }
      // Public buffers keep the last committed frame throughout trial rendering and pre-send work.
      const owed = this.outstanding;
      const staged = Boolean(owed);
      const safety = this.audition?.safetyRevision;
      const revision = this.outputRevision;
      const buffers = staged ? (this.auditionBuffers ??= this.output.buffers.map(buf => new Uint8Array(buf.length))) : this.output.buffers;
      if (!this.computeFrame(buffers, plan)) return;
      // Renderer, guard and even the sink may retain their own buffers. Only this snapshot
      // describes the approved frame across pre-send work, delivery and observers.
      const approved = staged ? buffers.map(buf => buf.slice()) : buffers;
      const transfer = staged ? approved.map(buf => buf.slice()) : approved;
      this.beforeSend?.();
      if (this.restoreDeadline !== undefined && this.clock.now() >= this.restoreDeadline) {
        this.finishStop?.("restoration-failed");
        return;
      }
      if (plan && this.audition?.current() !== plan) return;
      if (owed) {
        // Safety changes still invalidate the guarded return after the trial session is gone.
        if (this.outputRevision !== revision || this.audition?.safetyRevision !== safety) return;
        const expected: Readonly<GuardedDelivery> = Object.freeze({ universe: owed.universe, route: owed.route, phase: plan ? "audition" : "restore" });
        if (this.sink?.sendGuarded?.(transfer, now, expected) !== expected) {
          if (plan) this.audition?.cancel();
          return;
        }
        approved.forEach((buf, i) => this.output.buffers[i]!.set(buf));
        // A synchronous acceptance can itself trigger a safety transition. The new guarded return is still due.
        if (!plan && this.outputRevision === revision && this.audition?.safetyRevision === safety) this.outstanding = undefined;
      } else {
        this.sink?.send(transfer, now);
      }
      this.frames++;
      for (const listener of this.listeners) {
        if (plan && this.audition?.current() !== plan) break;
        listener(now);
      }
    } catch (err) {
      if (!this.outstanding) throw err;
      this.audition?.cancel();
      console.warn("DMX audition output:", (err as Error).message);
    } finally {
      this.rendering = false;
      if (!this.outstanding) this.finishStop?.("stopped");
    }
  }
}
