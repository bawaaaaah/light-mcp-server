/**
 * Short-lived random tokens, each carrying a value. The WebSocket tickets (core/auth.ts) and the served downloads
 * (docs/specs/data-cli-sdk.md, « Téléchargements servis par le serveur ») are two instances of this mechanism.
 *
 * - `consume` is strict: a token answers once, taken out of the store before its expiry is checked (WebSocket tickets).
 * - `redeem` opens a replay window (downloads): the first use marks the token for the client that used it, which may
 *   use it again for `replayMs`; any other client is refused. A browser may read a download link twice (Safari's
 *   « Download? » sheet), the link still never serves a second device.
 *
 * The store lives in memory only, and nobody logs a token: it is the credential of whoever holds the link.
 */
import crypto from "node:crypto";

/** A one-time token's life before its first use: WebSocket tickets and download links alike. */
export const ONE_TIME_TOKEN_TTL_MS = 30_000;

interface Entry<T> {
  value: T;
  /** Before the first use: when the link stops answering; after it: when the replay window closes. */
  expiresAt: number;
  owner?: string;
  /** The client that used the token first (its fingerprint), once used through `redeem`. */
  client?: string;
}

export interface OneTimeTokenLimits {
  /**
   * How many tokens may be kept at once (each may hold a whole file). At the cap, tokens already used (in their replay
   * window) go first, oldest first; a token nobody used yet is never taken from its owner: `issue` throws instead.
   */
  max?: number;
  /** How many tokens one owner may have kept: past it, that owner's own oldest goes. */
  perOwner?: number;
}

/** `issue` at the cap with no used token to let go: every place holds a file somebody has not read yet. */
export class OneTimeTokensFull extends Error {
  constructor() {
    super("one-time token store full");
    this.name = "OneTimeTokensFull";
  }
}

export class OneTimeTokens<T> {
  private readonly entries = new Map<string, Entry<T>>();
  /** Places taken by `reserve` and not yet filled or released, with their owner. */
  private readonly reservations = new Map<symbol, string | undefined>();
  private readonly max: number;
  private readonly perOwner: number;

  /**
   * @param ttlMs how long a token answers after it is issued, until its first use (its last millisecond included)
   * @param now the clock, injectable for tests
   */
  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    limits: OneTimeTokenLimits = {},
  ) {
    this.max = limits.max ?? Number.POSITIVE_INFINITY;
    this.perOwner = limits.perOwner ?? Number.POSITIVE_INFINITY;
  }

  /** A fresh token for `value`, valid `ttlMs`: `reserve(owner).fill(value)`. Throws as `reserve` does. */
  issue(value: T, owner?: string): string {
    return this.reserve(owner).fill(value);
  }

  /**
   * Takes a place before the value exists (a file still to be made), so that nothing is made for a store that would
   * refuse it, and two makers running at once never count on the same place. Expired tokens are let go on the way, then
   * the owner's own oldest token past its quota, then at the cap the used tokens, oldest first. A reservation counts in
   * the quota and the cap but is never taken from its maker. Throws OneTimeTokensFull when no place can be freed.
   * `fill` turns the place into a token valid `ttlMs` from then; `release` gives it back (the making failed).
   */
  reserve(owner?: string): { fill(value: T): string; release(): void } {
    this.sweep();
    if (owner !== undefined) {
      const own = [...this.entries].filter(([, e]) => e.owner === owner).map(([key]) => key);
      const reservedByOwner = [...this.reservations.values()].filter((o) => o === owner).length;
      const excess = own.length + reservedByOwner - this.perOwner + 1;
      if (excess > own.length) throw new OneTimeTokensFull();
      for (const key of own.slice(0, Math.max(0, excess))) this.entries.delete(key);
    }
    if (this.entries.size + this.reservations.size >= this.max) {
      const used = [...this.entries].filter(([, e]) => e.client !== undefined).map(([key]) => key);
      for (const key of used.slice(0, this.entries.size + this.reservations.size - this.max + 1)) this.entries.delete(key);
      if (this.entries.size + this.reservations.size >= this.max) throw new OneTimeTokensFull();
    }
    const place = Symbol("reservation");
    this.reservations.set(place, owner);
    return {
      fill: (value: T) => {
        if (!this.reservations.delete(place)) throw new Error("one-time token reservation already used");
        const token = crypto.randomBytes(24).toString("base64url");
        this.entries.set(token, { value, expiresAt: this.now() + this.ttlMs, ...(owner !== undefined ? { owner } : {}) });
        return token;
      },
      release: () => void this.reservations.delete(place),
    };
  }

  /** The value of a token still valid, used up by this call; undefined for an unknown, used or expired one. */
  consume(token: string): T | undefined {
    const entry = this.entries.get(token);
    this.entries.delete(token);
    return entry && entry.expiresAt >= this.now() ? entry.value : undefined;
  }

  /**
   * The value of a token for `client` (a fingerprint of who asks). The first use, within `ttlMs`, binds the token to
   * that client for `replayMs`; the same client is answered again until then, any other one gets undefined. `first`
   * says this call was the first use (the window starts now: the caller may plan its release).
   */
  redeem(token: string, client: string, replayMs: number): { value: T; first: boolean } | undefined {
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    const now = this.now();
    if (entry.expiresAt < now) {
      this.entries.delete(token);
      return undefined;
    }
    if (entry.client === undefined) {
      entry.client = client;
      entry.expiresAt = now + replayMs;
      return { value: entry.value, first: true };
    }
    return entry.client === client ? { value: entry.value, first: false } : undefined;
  }

  /** Forgets a token at once (a download refused to the session that prepared it). */
  revoke(token: string): void {
    this.entries.delete(token);
  }

  /** Lets go of the expired tokens (and what they hold). */
  sweep(): void {
    const now = this.now();
    for (const [token, entry] of this.entries) if (entry.expiresAt < now) this.entries.delete(token);
  }

  clear(): void {
    this.entries.clear();
    this.reservations.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
