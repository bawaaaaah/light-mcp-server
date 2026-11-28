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
  /** Check immediately before a delayed local write. All 512 bytes must still match the latest
   * guarded render. As with synchronous output, safety transitions between renders must invalidate the review. */
  current(): boolean;
}

type Receipt = Readonly<GuardedDelivery> | undefined;

export interface OutputSink {
  send(buffers: readonly Uint8Array[], nowMs: number): void;
  /** Hand off this sibling universe synchronously or throw. Never queue a deferred write. */
  sendUniverse?(universe: number, bytes: Uint8Array, nowMs: number, current: () => boolean): undefined;
  /** Preserve submission order at the reviewed local outputs. Drop an expired queued write before
   * submission, and return this exact receipt only after all reviewed destinations accepted it locally.
   * A delayed receipt for a superseded frame cannot settle restoration, even if its write took place. */
  sendGuarded?(bytes: Uint8Array, nowMs: number, expected: Readonly<GuardedDelivery>): Receipt | Promise<Receipt>;
}
export type EngineFrameListener = (nowMs: number) => void;

export type RestorationResult = "restored" | "restoration-failed";
export type EngineStopResult = "stopped" | "restoration-failed";
const RESTORE_TIMEOUT_MS = 250;

export class DmxEngine {
  readonly output: UniverseStore;
  /** universe (1-based) → channel (1-based) → value */
  private readonly programmer = new Map<number, Map<number, number>>();
  /** Counts the changes of what is forced (not the output): a client tells which of two views of it is the later. */
  private parkRev = 0;
  private blackout = false;
  private blackoutKeep: (() => Map<number, number[]>) | undefined;
  private readonly ticker: Ticker;
  /** Display observers have no threshold. Capture waits for a complete render newer than its subscription. */
  private readonly listeners = new Map<EngineFrameListener, number | undefined>();
  private renderSequence = 0;
  /** Show renderer (looks, groups, venue conversion), called before parks and blackout. */
  private renderer: ((buffers: Uint8Array[], auditionBeforeRules?: () => void) => void) | undefined;
  private auditionBuffers?: Uint8Array[];
  /** A candidate has been attempted. Only an ordinary guarded frame accepted by the sink clears it. */
  private outstanding?: Readonly<AuditionPlan>;
  private sink?: OutputSink;
  private beforeSend?: () => void;
  private stopResult?: Promise<EngineStopResult>;
  private restoreDeadline?: number;
  private stopping = false;
  private lifecycleRevision = 0;
  private restoration?: Promise<RestorationResult>;
  private finishRestore?: (result: RestorationResult) => void;
  /** Only the latest submission may commit. A replaced promise's late handlers keep no frame buffers. */
  private pending?: {
    expected: Readonly<GuardedDelivery>;
    contextCurrent: () => boolean;
    data: Uint8Array;
    matchesFrame: boolean;
    siblingsPublishedAt?: number;
  };
  private waitingChanges = 0;
  private outputRevision = 0;
  /** A console override or safety change also invalidates reviews when immediately undone. */
  get safetyRevision(): number { return this.outputRevision; }
  private framePhase: "idle" | "rendering" | "publishing" = "idle";
  private readonly clock: TickerClock;
  /** What still holds after the parks (the locked rules): a forced channel overrides the show, not that. */
  private guard: ((buffers: Uint8Array[]) => void) | undefined;
  frames = 0;
  private renderedAll = false;
  private readonly renderedUniverses = new Set<number>();

  /** Before a first render the allocated zero buffers have no diagnostic meaning. */
  hasRendered(universe: number): boolean {
    return this.renderedAll || this.renderedUniverses.has(universe);
  }

  constructor(universes: number, tickerOptions: TickerOptions = {}, private readonly audition?: DmxAudition) {
    this.clock = tickerOptions.clock ?? realClock;
    this.output = new UniverseStore(universes);
    this.ticker = new Ticker((now) => this.frame(now), tickerOptions);
  }

  start(): void {
    if (this.finishRestore) return;
    this.stopping = false;
    this.stopResult = undefined;
    this.resumeAdmission();
    this.ticker.start();
  }

  /** Cancel the review/session and wait for an ordinary guarded return while the ticker keeps running. */
  cancelAndRestore(change?: () => undefined): Promise<RestorationResult> {
    // The caller revalidates the proposed change and applies it synchronously while admission is
    // held. Multiple waiting changes run in registration order, with a chance to revalidate each.
    if (change) {
      const lifecycle = this.lifecycleRevision;
      this.waitingChanges++;
      return this.cancelAndRestore().then(result => {
        if (this.stopping || lifecycle !== this.lifecycleRevision) throw new Error("DMX output lifecycle changed");
        if (result === "restored") change();
        return result;
      }).finally(() => {
        this.waitingChanges--;
        this.resumeAdmission();
      });
    }
    if (this.restoration) return this.restoration;
    if (this.stopResult) return this.stopResult.then(result => result === "stopped" ? "restored" : result);
    let timeout: unknown;
    const restoration = new Promise<RestorationResult>(resolve => {
      this.finishRestore = result => {
        if (timeout !== undefined) this.clock.clearTimeout(timeout);
        if (this.stopping) this.ticker.stop();
        if (result === "restoration-failed") this.pending = undefined;
        this.restoreDeadline = undefined;
        this.finishRestore = undefined;
        this.restoration = undefined;
        this.resumeAdmission();
        resolve(result);
      };
    });
    this.restoration = restoration;
    this.audition?.setAdmissionBlocked(true);
    if (!this.outstanding) this.finishRestore?.("restored");
    else {
      this.restoreDeadline = this.clock.now() + RESTORE_TIMEOUT_MS;
      timeout = this.clock.setTimeout(() => this.finishRestore?.("restoration-failed"), RESTORE_TIMEOUT_MS);
      if (this.framePhase !== "idle") this.requestFrame();
      else this.frame(this.clock.now());
    }
    return restoration;
  }

  private resumeAdmission(): void {
    if (!this.stopping && !this.waitingChanges && !this.outstanding) this.audition?.setAdmissionBlocked(false);
  }

  /** Shutdown joins any existing restoration and keeps the sink attached until its bounded outcome. */
  stop(): Promise<EngineStopResult> {
    if (this.stopResult) return this.stopResult;
    this.stopping = true;
    this.lifecycleRevision++;
    const restoration = this.cancelAndRestore();
    return this.stopResult ??= restoration.then(result => result === "restored" ? "stopped" : result);
  }

  /** A single sink owns each output. A guarded transfer can complete asynchronously. */
  setOutputSink(sink: OutputSink | OutputSink["send"], beforeSend?: () => void): void {
    if (this.sink) throw new Error("DMX output sink is already installed");
    this.sink = typeof sink === "function" ? { send: sink } : sink;
    this.beforeSend = beforeSend;
  }

  /** A post-transfer notification. Only the output sink receives transmit buffers. */
  onFrame(fn: EngineFrameListener): () => void {
    this.listeners.set(fn, undefined);
    return () => this.listeners.delete(fn);
  }

  /** Wait for a newly rendered frame to reach output, with the same 100 ms limit as calibration. */
  waitForNextFrame(): Promise<boolean> {
    return new Promise(resolve => {
      const done = (fresh: boolean) => {
        this.listeners.delete(listener);
        this.clock.clearTimeout(timer);
        resolve(fresh);
      };
      const listener = () => done(true);
      const timer = this.clock.setTimeout(() => done(false), 100);
      this.listeners.set(listener, this.renderSequence);
      this.requestFrame();
    });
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
    if (u.get(channel) !== value) {
      this.outputRevision++;
      this.parkRev++;
    }
    u.set(channel, value);
  }

  release(universe?: number, channels?: number[]): number {
    if (universe === undefined) {
      const parked = [...this.programmer.values()].reduce((a, m) => a + m.size, 0);
      if (parked) {
        this.outputRevision++;
        this.parkRev++;
      }
      this.programmer.clear();
      return parked;
    }
    this.output.check(universe);
    const u = this.programmer.get(universe);
    if (!u) return 0;
    if (!channels) {
      const parked = u.size;
      if (parked) {
        this.outputRevision++;
        this.parkRev++;
      }
      this.programmer.delete(universe);
      return parked;
    }
    let n = 0;
    for (const c of channels) if (u.delete(c)) n += 1;
    if (n) {
      this.outputRevision++;
      this.parkRev++;
    }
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

  /** The number of changes of the forced channels so far (see parkRev). */
  parkRevision(): number {
    return this.parkRev;
  }

  /** What the DMX console forces now, per universe (those with none left out): the light:parked topic. */
  parkedAll(): Record<number, Record<number, number>> {
    return Object.fromEntries([...this.programmer].filter(([, m]) => m.size > 0).map(([u, m]) => [u, Object.fromEntries(m)]));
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
    if (this.framePhase === "idle" && !this.outstanding && this.computeFrame(this.output.buffers)) this.renderedAll = true;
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
    if (this.framePhase !== "idle") return;
    this.framePhase = "rendering";
    const sequence = ++this.renderSequence;
    try {
      let plan = this.stopping || this.finishRestore ? undefined : this.audition?.current();
      if (plan) {
        const otherTrial = this.outstanding !== undefined && this.outstanding !== plan;
        if (otherTrial || this.blackout || !this.renderer || !this.guard || !this.sink?.sendGuarded
          || (this.output.count > 1 && !this.sink.sendUniverse) || plan.universe > this.output.count || this.programmer.get(plan.universe)?.has(plan.channel)) {
          this.audition?.cancel();
          plan = undefined;
        } else {
          // The first admitted render owes a guarded return even if its renderer or guard fails.
          this.outstanding = plan;
        }
      }
      // Public buffers keep the last committed frame throughout trial rendering and pre-send work.
      const owed = this.outstanding;
      if (owed && !plan) this.audition?.setAdmissionBlocked(true);
      const staged = Boolean(owed);
      const safety = this.audition?.safetyRevision;
      const revision = this.outputRevision;
      const buffers = staged ? (this.auditionBuffers ??= this.output.buffers.map(buf => new Uint8Array(buf.length))) : this.output.buffers;
      if (!this.computeFrame(buffers, plan)) return;
      if (!staged) this.renderedAll = true;
      // Renderer, guard and even the sink may retain their own buffers. Only this snapshot
      // describes the approved frame across pre-send work, delivery and observers.
      const approved = staged ? buffers.map(buf => buf.slice()) : buffers;
      this.beforeSend?.();
      if (this.restoreDeadline !== undefined && this.clock.now() >= this.restoreDeadline) {
        this.finishRestore?.("restoration-failed");
        return;
      }
      if (plan && this.audition?.current() !== plan) return;
      this.framePhase = "publishing";
      let complete = true;
      if (owed) {
        const currentRevision = () => this.outputRevision === revision && this.audition?.safetyRevision === safety;
        if (!currentRevision()) return;
        const target = approved[owed.universe - 1]!;
        const pending = this.pending;
        // A queued packet is a whole universe. Compare it before any sink can submit an older
        // packet reentrantly, and keep it obsolete even if a later render returns to the same bytes.
        if (pending?.matchesFrame && Buffer.compare(pending.data, target) !== 0) pending.matchesFrame = false;
        let siblingsAccepted = 0;
        for (let i = 0; i < approved.length; i++) {
          if (i + 1 === owed.universe) continue;
          if (!currentRevision() || !this.sink?.sendUniverse) return;
          const bytes = approved[i]!;
          try {
            this.sink.sendUniverse(i + 1, bytes.slice(), now, currentRevision);
            this.output.buffers[i]!.set(bytes);
            this.renderedUniverses.add(i + 1);
            siblingsAccepted++;
          } catch (error) {
            // A sibling transport failure must not prevent the reviewed route's guarded return.
            console.warn("DMX universe output:", error);
          }
        }
        if (!currentRevision() || (plan && this.audition?.current() !== plan)) return;
        const accepted = this.submit(owed, plan, target, now, currentRevision, siblingsAccepted);
        if (!accepted && !siblingsAccepted) return;
        complete = accepted && siblingsAccepted === this.output.count - 1;
      } else {
        this.sink?.send(approved, now);
      }
      this.frames++;
      this.notifyFrame(now, complete ? sequence : undefined, plan);
    } catch (err) {
      if (!this.outstanding) throw err;
      this.audition?.cancel();
      console.warn("DMX audition output:", (err as Error).message);
    } finally {
      this.framePhase = "idle";
      if (!this.outstanding) this.finishRestore?.("restored");
    }
  }

  private submit(owed: Readonly<AuditionPlan>, plan: Readonly<AuditionPlan> | undefined, data: Uint8Array, now: number, currentRevision: () => boolean, siblingsAccepted: number): boolean {
    const phase = plan ? "audition" : "restore";
    const pending = this.pending;
    const sequence = this.renderSequence;
    const siblingsPublishedAt = siblingsAccepted === this.output.count - 1 ? sequence : undefined;
    if (pending?.expected.phase === phase && pending.contextCurrent()) {
      pending.siblingsPublishedAt = siblingsPublishedAt;
      return false;
    }
    // An unanswered return must eventually yield to a fresh guarded attempt, even outside a barrier.
    const expires = phase === "restore" ? this.clock.now() + RESTORE_TIMEOUT_MS : Infinity;
    const contextCurrent = (): boolean => this.pending?.expected === expected && (!plan || this.audition?.current() === plan)
      && this.pending?.expected === expected && this.outstanding === owed && currentRevision()
      && this.clock.now() < Math.min(expires, this.restoreDeadline ?? Infinity);
    const expected: Readonly<GuardedDelivery> = Object.freeze({
      universe: owed.universe, route: owed.route, phase,
      current: () => this.framePhase !== "rendering" && contextCurrent() && this.pending?.matchesFrame === true,
    });
    this.pending = { expected, contextCurrent, data, matchesFrame: true, siblingsPublishedAt };
    const transfer = data.slice();
    if (!expected.current()) {
      if (this.pending?.expected === expected) this.pending = undefined;
      return false;
    }
    let result: Receipt | Promise<Receipt>;
    try {
      result = this.sink?.sendGuarded?.(transfer, now, expected);
    } catch (error) {
      this.accept(expected, undefined);
      console.warn("DMX guarded handoff:", error);
      return false;
    }
    if (!result || !("then" in result)) return this.accept(expected, result);
    // Keeping just the immutable receipt in both handlers makes a late completion inert once
    // cancellation/expiry has submitted the priority return, including a late rejection.
    void result.then(receipt => {
      const latestSiblings = this.pending?.siblingsPublishedAt;
      if (this.accept(expected, receipt)) {
        // Siblings may have already counted this render. The newly committed target is observable
        // even if accepting its restoration has stopped the ticker for good.
        if (!siblingsAccepted) this.frames++;
        // A newer render may have coalesced its identical target while failing a sibling output.
        const complete = siblingsPublishedAt !== undefined && latestSiblings === this.renderSequence;
        this.notifyFrame(this.clock.now(), complete ? sequence : undefined, plan);
      }
    }, () => { this.accept(expected, undefined); }).catch(error => {
      console.warn("DMX audition receipt:", error);
    });
    return false;
  }

  private accept(expected: Readonly<GuardedDelivery>, receipt: Receipt): boolean {
    const pending = this.pending;
    if (pending?.expected !== expected) return false;
    const current = expected.current();
    if (this.pending !== pending) return false;
    this.pending = undefined;
    if (!current || receipt !== expected) {
      if (expected.phase === "audition" && this.audition?.current() === this.outstanding) this.audition?.cancel();
      return false;
    }
    this.output.get(expected.universe).set(pending.data);
    this.renderedUniverses.add(expected.universe);
    if (expected.phase === "restore") {
      this.outstanding = undefined;
      this.finishRestore?.("restored");
      this.resumeAdmission();
    }
    return true;
  }

  private notifyFrame(now: number, publishedRender: number | undefined, plan?: Readonly<AuditionPlan>): void {
    for (const [listener, afterRender] of this.listeners) {
      if (plan && this.audition?.current() !== plan) break;
      if (afterRender === undefined || (publishedRender !== undefined && publishedRender > afterRender)) listener(now);
    }
  }

}
