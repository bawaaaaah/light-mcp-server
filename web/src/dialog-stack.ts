/**
 * The overlays open now, the last one on top. Only the top one answers the keyboard and takes the focus back when it
 * closes, and the page's scroll lock is lifted only when the last one goes (whatever the order they close in).
 */
export class DialogStack<T> {
  private readonly items: T[] = [];

  /**
   * `first`: nothing was open before it, so the page's own state (its scroll lock) is the one to keep. `inside` tells the
   * windows opened from within this one: React registers a window opened in the same render as its parent before the
   * parent, and such a window must stay over it. The new one then goes just under the lowest of them, and `above` is the
   * one right over it; otherwise it goes on top.
   */
  push(item: T, inside?: (other: T) => boolean): { first: boolean; above?: T } {
    const first = this.items.length === 0;
    const at = inside ? this.items.findIndex(inside) : -1;
    if (at < 0) {
      this.items.push(item);
      return { first };
    }
    const above = this.items[at]!;
    this.items.splice(at, 0, item);
    return { first, above };
  }

  /**
   * `wasTop`: it was the top one (only then does the focus go back to what opened it); `last`: none is left open; `above`:
   * the one that was right over it, when it was not the top one (it may have to give the focus back where this one would).
   */
  remove(item: T): { wasTop: boolean; last: boolean; above?: T } {
    const at = this.items.indexOf(item);
    const wasTop = at >= 0 && at === this.items.length - 1;
    const above = at >= 0 && !wasTop ? this.items[at + 1] : undefined;
    if (at >= 0) this.items.splice(at, 1);
    return above === undefined ? { wasTop, last: this.items.length === 0 } : { wasTop, last: this.items.length === 0, above };
  }

  /** The window over all the others, or undefined when none is open. */
  top(): T | undefined {
    return this.items[this.items.length - 1];
  }

  /** Whether any window open now answers `test`. */
  some(test: (item: T) => boolean): boolean {
    return this.items.some(test);
  }

  isTop(item: T): boolean {
    return this.items[this.items.length - 1] === item;
  }
}
