/**
 * DMX engine: show renderer (looks, groups, venue) + programmer (parked channels) + blackout, rendered into the output universes
 * on every frame of the Ticker (regular 44 Hz ticks + immediate frames on state changes).
 * The rules mask (docs/specs/rules-limits.md) comes next, as the last stage before output.
 */
import type { DmxAudition } from "./dmx-audition.js";
import { realClock, Ticker, type TickerClock, type TickerOptions } from "./ticker.js";
import { UniverseStore } from "../output/universes.js";

export type EngineFrameListener = (buffers: readonly Uint8Array[], nowMs: number) => void;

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
  private trialSent = false;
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
    this.ticker.start();
  }

  stop(): void {
    this.audition?.cancel();
    this.ticker.stop();
    // A receiver may hold the last sent value. Restore the current guarded show while the sink
    // is still attached. A stop raised by the renderer itself must never recurse into the show.
    if (this.trialSent && !this.rendering) this.frame(this.clock.now());
  }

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
  }

  setGuard(fn: (buffers: Uint8Array[]) => void): void {
    this.guard = fn;
  }

  park(universe: number, channel: number, value: number): void {
    this.output.check(universe, channel);
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError(`valeur ${value} hors de 0..255`);
    this.audition?.cancelSlot(universe, channel);
    let u = this.programmer.get(universe);
    if (!u) this.programmer.set(universe, (u = new Map<number, number>()));
    u.set(channel, value);
  }

  release(universe?: number, channels?: number[]): number {
    if (universe === undefined) {
      const parked = [...this.programmer.values()].reduce((a, m) => a + m.size, 0);
      this.programmer.clear();
      return parked;
    }
    this.output.check(universe);
    const u = this.programmer.get(universe);
    if (!u) return 0;
    if (!channels) {
      const parked = u.size;
      this.programmer.delete(universe);
      return parked;
    }
    let n = 0;
    for (const c of channels) if (u.delete(c)) n += 1;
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
    this.blackout = on;
  }

  isBlackout(): boolean {
    return this.blackout;
  }

  /** Slots (universe → 0-based indices) that Blackout leaves untouched: moving heads' pan/tilt. */
  setBlackoutKeep(fn: () => Map<number, number[]>): void {
    this.blackoutKeep = fn;
  }

  /** Computes the output buffers. Exposed for tests and previews. */
  render(): readonly Uint8Array[] {
    this.computeFrame(false);
    return this.output.buffers;
  }

  private computeFrame(scheduled: boolean): "ordinary" | "audition" | false {
    let plan = scheduled ? this.audition?.current() : undefined;
    if (plan && (this.blackout || !this.guard || plan.universe > this.output.count || this.programmer.get(plan.universe)?.has(plan.channel))) {
      this.audition?.cancel();
      plan = undefined;
    }
    // A trial goes to a separate buffer until the renderer and the complete output guard succeed.
    const staged = Boolean(plan) || this.trialSent;
    if (staged && (!this.renderer || !this.guard)) return false;
    const buffers = staged ? (this.auditionBuffers ??= this.output.buffers.map(buf => new Uint8Array(buf.length))) : this.output.buffers;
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
    if (plan && (!applied || this.audition?.current() !== plan)) {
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
    if (staged) buffers.forEach((buf, i) => this.output.buffers[i]!.set(buf));
    return plan ? "audition" : "ordinary";
  }

  private frame(now: number): void {
    this.rendering = true;
    try {
      const result = this.computeFrame(true);
      if (!result) return;
      this.trialSent = result === "audition";
      this.frames += 1;
      for (const l of this.listeners) l(this.output.buffers, now);
    } finally {
      this.rendering = false;
    }
  }
}
