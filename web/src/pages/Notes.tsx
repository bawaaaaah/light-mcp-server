import { useEffect, useRef, useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { labelOf } from "../util";

interface Note {
  collection: string;
  id: string;
  name: string;
  notes: string;
}

/** A long section starts folded: an import writes a note on every look. */
const OPEN_UP_TO = 20;
const noteKey = (n: Note) => `${n.collection}/${n.id}`;

/**
 * Notes everywhere (docs/specs/presets-songs-notes.md): global search and edit, grouped by kind
 * (looks, groups, fixtures…), one compact line each; a click edits it.
 */
export function NotesPage(): ReactElement {
  const t = useT();
  const [query, setQuery] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const focus = useRef<{ key: string; editor: boolean } | null>(null);
  /** The note saved with the focus on it: if the search that follows no longer finds it, the focus goes to the search field. */
  const savedKey = useRef<string | null>(null);

  useEffect(() => {
    let current = true;
    void cmd<Note[]>("notes.search", { query })
      .then((found) => {
        if (!current) return;
        setNotes(found);
        // the note just saved left the search: its row goes, and the focus goes back to the search field
        const saved = savedKey.current;
        savedKey.current = null;
        if (saved && !found.some((n) => noteKey(n) === saved)) {
          const active = document.activeElement;
          // only from the saved note's own row (or nowhere): another note opened meanwhile keeps its focus
          const row = active instanceof HTMLElement ? active.closest<HTMLElement>("li[data-note-key]") : null;
          if (!active || active === document.body || row?.dataset.noteKey === saved) search.current?.focus();
        }
      })
      .catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [query, revision]);

  const groups = new Map<string, Note[]>();
  for (const n of [...notes].sort((a, b) => a.name.localeCompare(b.name))) groups.set(n.collection, [...(groups.get(n.collection) ?? []), n]);

  const focusWhenMounted = (element: HTMLElement | null, key: string, editor: boolean) => {
    if (!element || focus.current?.key !== key || focus.current.editor !== editor) return;
    focus.current = null;
    element.focus();
    // the caret of an opened note goes after its text, to write on
    if (element instanceof HTMLTextAreaElement) element.setSelectionRange(element.value.length, element.value.length);
  };
  const changeDraft = (key: string, draft: string) => setEditing((previous) => ({ ...previous, [key]: draft }));
  const begin = (n: Note) => {
    const key = noteKey(n);
    focus.current = { key, editor: true };
    changeDraft(key, n.notes);
  };
  const finish = (key: string, restoreFocus: boolean) => {
    if (restoreFocus) focus.current = { key, editor: false };
    setEditing(({ [key]: _, ...rest }) => rest);
  };
  const save = async (n: Note, editor: HTMLElement) => {
    const key = noteKey(n);
    setSaving((previous) => new Set(previous).add(key));
    setError("");
    try {
      const { notes: savedText } = await cmd<{ notes?: string }>("notes.set", { collection: n.collection, id: n.id, notes: editing[key] });
      const restoreFocus = editor.contains(document.activeElement) || document.activeElement === document.body;
      savedKey.current = restoreFocus ? key : null;
      if (savedText) {
        setNotes((previous) => previous.map((note) => noteKey(note) === key ? { ...note, notes: savedText } : note));
        finish(key, restoreFocus);
      } else {
        setNotes((previous) => previous.filter((note) => noteKey(note) !== key));
        finish(key, false);
        if (restoreFocus) search.current?.focus();
      }
      setRevision((previous) => previous + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving((previous) => new Set([...previous].filter((pending) => pending !== key)));
    }
  };
  return (
    <div className="notes">
      <section className="bar">
        <input ref={search} className="search" type="search" aria-label={t.search} placeholder={t.search} value={query} onChange={(e) => setQuery(e.target.value)} />
        {error && <span className="error">{error}</span>}
      </section>
      {notes.length === 0 && <p className="hint">{query.trim() ? t.noMatch : t.noNotes}</p>}
      {[...groups].map(([collection, list]) => (
        // a search opens every group it found something in
        <details key={`${collection}-${Boolean(query.trim())}`} className="note-group" open={Boolean(query.trim()) || list.length <= OPEN_UP_TO}>
          <summary>
            {labelOf(t.noteCollections, collection)} <small className="hint">({list.length})</small>
          </summary>
          <ul>
            {list.map((n) => {
              const key = noteKey(n);
              const pending = saving.has(key);
              return (
                <li key={key} data-note-key={key}>
                  <strong>{n.name}</strong>
                  {editing[key] !== undefined ? (
                    <form
                      className="editor note-editor"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!pending) void save(n, e.currentTarget);
                      }}
                      onKeyDown={(e) => {
                        if (e.key !== "Escape" || pending) return;
                        e.preventDefault();
                        finish(key, true);
                      }}
                    >
                      <textarea ref={(el) => focusWhenMounted(el, key, true)} rows={3} aria-label={`${t.notes} ${n.name}`} readOnly={pending} value={editing[key]} onChange={(e) => changeDraft(key, e.target.value)} />
                      <div className="row">
                        <button type="submit" className="primary" aria-label={t.save} title={t.save} disabled={pending}>
                          ✔
                        </button>
                        <button type="button" disabled={pending} onClick={() => finish(key, true)}>{t.cancel}</button>
                      </div>
                    </form>
                  ) : (
                    <button ref={(el) => focusWhenMounted(el, key, false)} className="note-text" title={t.clickToEdit} onClick={() => begin(n)}>
                      {n.notes}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      ))}
    </div>
  );
}
