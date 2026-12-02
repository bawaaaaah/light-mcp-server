/**
 * Short-lived, single-use random tokens, each carrying a value: the WebSocket tickets (core/auth.ts) and the served
 * downloads (docs/specs/data-cli-sdk.md, « Téléchargements servis par le serveur »). A token is taken out of the store before
 * its expiry is checked, so it never answers twice, even late. The store only lives in memory, and nobody logs a
 * token: it is the credential of whoever holds the link.
 */
import crypto from "node:crypto";

export class OneTimeTokens<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  /**
   * @param ttlMs how long a token answers after it is issued (its last millisecond included)
   * @param now the clock, injectable for tests
   * @param max how many tokens may wait at once: the oldest goes first past it (each may hold a whole file)
   */
  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    private readonly max = Number.POSITIVE_INFINITY,
  ) {}

  /** A fresh token for `value`, valid `ttlMs`. Expired tokens are let go on the way. */
  issue(value: T): string {
    this.sweep();
    while (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    const token = crypto.randomBytes(24).toString("base64url");
    this.entries.set(token, { value, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  /** The value of a token still valid, which is used up by this call; undefined for an unknown, used or expired one. */
  consume(token: string): T | undefined {
    const entry = this.entries.get(token);
    this.entries.delete(token);
    return entry && entry.expiresAt >= this.now() ? entry.value : undefined;
  }

  /** Lets go of the expired tokens (and what they hold). */
  sweep(): void {
    const now = this.now();
    for (const [token, entry] of this.entries) if (entry.expiresAt < now) this.entries.delete(token);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
