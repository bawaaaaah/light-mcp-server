/**
 * The dashboards of the Live and what each tab holds that is not written yet (docs/specs/ui-dashboards.md,
 * « Dashboards »): while editing, a tab changed here is a draft, kept when the dashboards are read again; every other
 * tab takes what the server says. Pure, tested without a browser.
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

/** `d` is being written: it is what the tab is compared with from now on. */
export const written = <D extends { id: string }>(book: DashboardBook<D>, d: D): DashboardBook<D> => ({ ...book, saved: { ...book.saved, [d.id]: d }, remote: { ...book.remote, [d.id]: d } });

/** The write of a dashboard was refused: what the tab was compared with comes back. */
export const unwritten = <D extends { id: string }>(book: DashboardBook<D>, id: string, before: DashboardBook<D>): DashboardBook<D> => ({
  ...book,
  saved: { ...book.saved, [id]: before.saved[id]! },
  remote: { ...book.remote, [id]: before.remote[id]! },
});
