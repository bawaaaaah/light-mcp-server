/** What a fader writes: a DCA, a channel fader or the grand master. */
export type HeldKind = "group" | "fader" | "gm";

interface Hold {
  kind: HeldKind;
  id: string;
  level: number;
  /** Who is writing it: two widgets of one fader each have their own write under way. */
  owners: Set<object>;
}

/**
 * The levels of the faders still being written (one write at a time, the latest next: useThrottledSend). A list read
 * answering meanwhile holds an older level: put back on screen, the fader would jump, and a touch on it would write it.
 */
export class LevelHolds {
  private readonly held = new Map<string, Hold>();

  hold(owner: object, kind: HeldKind, id: string, level: number): void {
    const key = `${kind}:${id}`;
    const owners = this.held.get(key)?.owners ?? new Set<object>();
    this.held.set(key, { kind, id, level, owners: owners.add(owner) });
  }

  /**
   * The owner has nothing left to write: whatever it held (a widget may have changed target since) and nobody else does
   * is let go. The kinds returned are to be read again (a refused or bounded write differs from the level held).
   */
  release(owner: object): Set<HeldKind> {
    const freed = new Set<HeldKind>();
    for (const [key, hold] of this.held) {
      if (!hold.owners.delete(owner) || hold.owners.size) continue;
      this.held.delete(key);
      freed.add(hold.kind);
    }
    return freed;
  }

  has(kind: HeldKind, id: string): boolean {
    return this.held.has(`${kind}:${id}`);
  }

  /** A list as read, the held levels kept. */
  keep<T extends { id: string }>(kind: HeldKind, list: T[], withLevel: (item: T, level: number) => T): T[] {
    return list.map((item) => {
      const hold = this.held.get(`${kind}:${item.id}`);
      return hold ? withLevel(item, hold.level) : item;
    });
  }
}
