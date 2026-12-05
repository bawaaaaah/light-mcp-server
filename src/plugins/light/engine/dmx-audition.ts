/** One temporary byte before the ordinary and locked output rules. Only a trusted server adapter
 * may build a plan. On prepare and start, it must check rights, a running non-standby route,
 * current source, unique patch/binding, availability, blackout, parks, Reset and maintenance.
 * A channel whose output can latch (including an applicable steadySeconds rule) is ineligible.
 * The adapter must invalidate on ownership/safety transitions, even if reverted between ticks,
 * and recheck live eligibility without I/O at both ends of each candidate frame. */
import { randomUUID } from "node:crypto";
import { say } from "../../../core/lang.js";
import type { TickerClock } from "./ticker.js";

const REVIEW_MS = 30_000;
export const AUDITION_MS = 1000;

export interface AuditionPlan {
  fixture: string;
  universe: number;
  /** Opaque identity of the reviewed local output and its effective destinations, assigned by the sink. */
  route: string;
  channel: number;
  value: number;
  /** The reviewed source, selection, patch, route and protections. */
  revision: string;
}

interface Review {
  actor: string;
  token: string;
  expires: number;
  plan: Readonly<AuditionPlan>;
}

interface Session {
  id: string;
  expires: number;
  plan: Readonly<AuditionPlan>;
  eligible: () => boolean;
  timer: unknown;
}

const refused = () => new Error(say("Essai DMX indisponible pour cette cible.", "DMX audition unavailable for this target."));
const stale = () => new Error(say("Relisez et confirmez l’essai DMX.", "Review and confirm the DMX audition again."));

function checked(read: () => AuditionPlan | undefined): Readonly<AuditionPlan> {
  const target = read();
  if (!target || !target.fixture || !target.revision || !target.route || !Number.isInteger(target.universe) || target.universe < 1
    || !Number.isInteger(target.channel) || target.channel < 1 || target.channel > 512
    || !Number.isInteger(target.value) || target.value < 0 || target.value > 255) throw refused();
  return Object.freeze({ ...target });
}

export class DmxAudition {
  private generation = 0;
  private admissionBlocked = false;
  private pending?: Review;
  private session?: Session;

  constructor(private readonly clock: TickerClock, private readonly requestFrame: () => void) {}

  /** Version of the trusted review and safety state, including invalidations after the session ends. */
  get safetyRevision(): number { return this.generation; }

  /** Keep a new review from racing a guarded return or engine shutdown. */
  setAdmissionBlocked(blocked: boolean): void {
    if (blocked === this.admissionBlocked) return;
    this.admissionBlocked = blocked;
    if (blocked) this.cancel();
  }

  prepare(actor: string, read: () => AuditionPlan | undefined): { token: string; durationMs: number; validForMs: number } {
    if (this.admissionBlocked || !actor || this.current()) throw refused();
    const generation = ++this.generation;
    this.pending = undefined;
    const plan = checked(read);
    if (generation !== this.generation) throw stale();
    const token = randomUUID();
    this.pending = { actor, token, expires: this.clock.now() + REVIEW_MS, plan };
    return { token, durationMs: AUDITION_MS, validForMs: REVIEW_MS };
  }

  /** Re-read synchronously before acquiring the slot. Frame eligibility reads in-memory state only. */
  start(actor: string, token: string, confirm: boolean, read: () => AuditionPlan | undefined, eligible: () => boolean): { id: string; durationMs: number } {
    const pending = this.pending;
    if (this.admissionBlocked || this.current() || confirm !== true || !pending || pending.actor !== actor || pending.token !== token) throw stale();
    this.pending = undefined;
    const generation = ++this.generation;
    const plan = checked(read);
    const before = pending.plan;
    if (before.fixture !== plan.fixture || before.universe !== plan.universe || before.channel !== plan.channel ||
        before.value !== plan.value || before.route !== plan.route || before.revision !== plan.revision || !eligible() || this.clock.now() >= pending.expires || this.generation !== generation) throw stale();
    const id = randomUUID();
    const expires = this.clock.now() + AUDITION_MS;
    const timer = this.clock.setTimeout(() => this.stop(id), AUDITION_MS);
    this.session = { id, expires, plan, eligible, timer };
    this.requestFrame();
    return { id, durationMs: AUDITION_MS };
  }

  /** Both frame boundaries check the deadline: a delayed timer or long guard cannot extend a lease. */
  current(): Readonly<AuditionPlan> | undefined {
    const session = this.session;
    if (!session) return;
    try {
      if (session.eligible() && this.session === session && this.clock.now() < session.expires) return session.plan;
    } catch {
      // A quarantined or replaced show cannot vouch for this byte.
    }
    this.stop(session.id);
    return undefined;
  }

  stop(id: string): boolean {
    if (!this.session || this.session.id !== id) return false;
    this.clock.clearTimeout(this.session.timer);
    this.session = undefined;
    this.requestFrame();
    return true;
  }

  /** A safety or ownership transition invalidates consent even if reverted before the next tick. */
  cancel(): void {
    this.generation++;
    this.pending = undefined;
    if (this.session) this.stop(this.session.id);
  }

  cancelSlot(universe: number, channel: number): void {
    const plan = this.session?.plan ?? this.pending?.plan;
    // While prepare/start is reading there is no published target to match. Invalidate that read.
    if (!plan || (plan.universe === universe && plan.channel === channel)) this.cancel();
  }
}
