/**
 * The dashboards of the Live and what each tab holds that is not written yet (docs/specs/ui-dashboards.md,
 * « Dashboards »): while editing, a tab changed here is a draft, kept when the dashboards are read again. A change made
 * elsewhere is not shown until it is asked for: it is kept aside (`remote`), the tabs stay as they are. Pure, tested
 * without a browser.
 */
import { sameDraft } from "./draft-guard.js";

export interface DashboardBook<D extends { id: string }> {
  /** The tabs as shown. */
  list: D[];
  /** By id: what each tab was last read or written as; a tab that differs from it is a draft. */
  saved: Record<string, D>;
  /** By id: the server's dashboards as last read (or written here). */
  remote: Record<string, D>;
}

export const emptyBook = <D extends { id: string }>(): DashboardBook<D> => ({ list: [], saved: {}, remote: {} });

export const isDraft = <D extends { id: string }>(book: DashboardBook<D>, d: D): boolean => !sameDraft(d, book.saved[d.id]);

/** The tabs holding changes not written yet. */
export const drafts = <D extends { id: string }>(book: DashboardBook<D>): D[] => book.list.filter((d) => isDraft(book, d));

/** The drafts whose dashboard changed (or was deleted) elsewhere since they started: saving them writes over it. */
export const changedElsewhere = <D extends { id: string }>(book: DashboardBook<D>): D[] => drafts(book).filter((d) => !sameDraft(book.remote[d.id], book.saved[d.id]));

/** The server's dashboards read again. While `editing`, drafts stay as they are (one deleted elsewhere keeps its place). */
export function readBook<D extends { id: string }>(book: DashboardBook<D>, fetched: D[], editing: boolean): DashboardBook<D> {
  const kept = new Map(editing ? drafts(book).map((d) => [d.id, d]) : []);
  const saved: Record<string, D> = {};
  const list = fetched.map((f) => {
    const draft = kept.get(f.id);
    kept.delete(f.id);
    // a draft the server now agrees with is no draft any more
    saved[f.id] = draft && !sameDraft(draft, f) ? book.saved[f.id]! : f;
    return draft ?? f;
  });
  for (const [id, draft] of kept) {
    saved[id] = book.saved[id]!;
    list.splice(book.list.indexOf(draft), 0, draft);
  }
  return { list, saved, remote: Object.fromEntries(fetched.map((f) => [f.id, f])) };
}

/** What the server says now, heard but not shown: nothing moves on the screen. */
export const holdBook = <D extends { id: string }>(book: DashboardBook<D>, fetched: D[]): DashboardBook<D> => ({ ...book, remote: Object.fromEntries(fetched.map((f) => [f.id, f])) });

/** Whether reading again would change a tab: one changed, added or deleted elsewhere (a draft being edited is kept, so it does not count). */
export function waiting<D extends { id: string }>(book: DashboardBook<D>, editing: boolean): boolean {
  const kept = new Set(editing ? drafts(book).map((d) => d.id) : []);
  return Object.keys({ ...book.saved, ...book.remote }).some((id) => !kept.has(id) && !sameDraft(book.saved[id], book.remote[id]));
}

/**
 * The version of the tab `d` a change made at once (a widget's menu) goes onto: the server's when it changed elsewhere
 * and was not read yet, or the change would write over it; undefined when it was deleted there.
 */
export function latest<D extends { id: string }>(book: DashboardBook<D>, d: D, editing: boolean): D | undefined {
  if ((editing && isDraft(book, d)) || sameDraft(book.saved[d.id], book.remote[d.id])) return d;
  return book.remote[d.id];
}

/** `d` is being written: it is what the tab is compared with from now on. */
export const written = <D extends { id: string }>(book: DashboardBook<D>, d: D): DashboardBook<D> => ({ ...book, saved: { ...book.saved, [d.id]: d }, remote: { ...book.remote, [d.id]: d } });

/** The write of a dashboard was refused: what the tab was compared with comes back. */
export function unwritten<D extends { id: string }>(book: DashboardBook<D>, refused: D, before: DashboardBook<D>): DashboardBook<D> {
  const put = (from: Record<string, D>, to: Record<string, D>): Record<string, D> => {
    const next = { ...to };
    const old = from[refused.id];
    if (old) next[refused.id] = old;
    else delete next[refused.id];
    return next;
  };
  // a read made while it was being written took the server's tab: the refused one is put back
  return { list: book.list.map((d) => (d.id === refused.id && sameDraft(d, book.remote[d.id]) ? refused : d)), saved: put(before.saved, book.saved), remote: put(before.remote, book.remote) };
}
