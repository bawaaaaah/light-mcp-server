import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { can, cmd, saveBlob } from "../api";
import { useMe } from "../app-context";
import { askConfirm } from "../components/AskConfirm";
import { RecentlyDeleted } from "../components/Versions";
import { beforeMark, quoted } from "../typography";
import { useT } from "../i18n-context";
import { useDomainEvents, useTopicState } from "../hooks/useTopic";
import { useSetlists, type SetlistRow } from "../hooks/useSetlists";
import { newSong, SetlistEditor, SongEditor, type SetlistDraft, type SongDraft } from "../components/SongEditor";
import { originsOf, type KnowledgeIntentions } from "../intentions";

/** A song as song.list gives it: the stored song, every default filled in (songs/songs.ts SongSchema). */
type Song = SongDraft;
type Setlist = SetlistRow;
interface SongState {
  setlist?: string;
  song?: string;
  section?: string;
  follow: boolean;
  transport?: { playing: boolean };
  position?: number;
}

export function SongsPage(): ReactElement {
  const t = useT();
  const me = useMe();
  const canWrite = me !== null && can(me, "show:write");
  const [songs, setSongs] = useState<Song[]>([]);
  const { setlists, loaded: setlistsLoaded, refresh: refreshSetlists } = useSetlists();
  const [sheet, setSheet] = useState<string | null>(null);
  const [board, setBoard] = useState<{ title: string; svg: string; url: string } | null>(null);
  // the shown board's blob URL, let go when another board replaces it, when it is closed and when the page leaves
  const boardUrl = useRef<string | null>(null);
  const dropBoard = (): void => {
    if (boardUrl.current) URL.revokeObjectURL(boardUrl.current);
    boardUrl.current = null;
  };
  // a board that arrives after the page left must not make a URL nobody would let go
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; dropBoard(); };
  }, []);
  const showBoard = (song: Song) =>
    void cmd<string>("export.board", { song: song.id })
      .then((svg) => {
        if (!mounted.current) return;
        dropBoard();
        boardUrl.current = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
        setBoard({ title: song.title, svg, url: boardUrl.current });
      })
      .catch((e: Error) => setError(e.message));
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<SongDraft | null>(null);
  const [editingSetlist, setEditingSetlist] = useState<SetlistDraft | null>(null);
  const [showAllSongs, setShowAllSongs] = useState(false);
  const state = useTopicState<SongState>("light:song", "song.state", { follow: true });

  const refresh = useCallback(() => {
    void cmd<Song[]>("song.list").then(setSongs).catch((e: Error) => setError(e.message));
    refreshSetlists();
  }, [refreshSetlists]);
  useEffect(refresh, [refresh]);
  useDomainEvents(["songs"], refresh);
  // each song's intentions said with where they come from (show, this machine, shipped: T15)
  const [knowledge, setKnowledge] = useState<KnowledgeIntentions | null>(null);
  const readKnowledge = useCallback(() => void cmd<KnowledgeIntentions>("knowledge.get").then(setKnowledge).catch(() => undefined), []);
  useEffect(readKnowledge, [readKnowledge]);
  useDomainEvents(["intentions", "show"], readKnowledge);
  const moodsOf = (mood: string[]): string =>
    knowledge ? originsOf(knowledge, mood).map((o) => `${o.label} (${o.origin === "unknown" ? t.intentionUnknown : o.hidden ? t.intentionHidden : t.intentionOrigins[o.origin]})`).join(", ") : mood.join(", ");
  const run = (name: string, args: unknown = {}) => cmd(name, args).catch((e: Error) => setError(e.message));
  // AbleSet followed and answering: a song can be sent there from here
  const [ablesetUp, setAblesetUp] = useState(false);
  useEffect(() => {
    const load = () => void cmd<{ enabled: boolean; connected: boolean }>("ableset.status").then((s) => setAblesetUp(s.enabled && s.connected), () => setAblesetUp(false));
    load();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, []);

  const selector = useRef<HTMLSelectElement>(null);
  const listTitle = useRef<HTMLHeadingElement>(null);
  const editorBox = useRef<HTMLDivElement>(null);
  /** Where the focus goes once the list has been read again after a delete: a setlist's id, or the section title. */
  const focusAfter = useRef<string | null>(null);
  const [status, setStatus] = useState("");
  // what is typed in the open setlist editor, to ask before throwing it away
  const [draft, setDraft] = useState<SetlistDraft | null>(null);
  const dirty = editingSetlist !== null && draft !== null && JSON.stringify(draft) !== JSON.stringify(editingSetlist);
  /** Opens the setlist editor, asking first when the open one holds changes that would be lost. */
  // one more per accepted opening: a draft thrown away never comes back through a key that did not change
  const [editorKey, setEditorKey] = useState(0);
  /** Brings the open editor to the screen, on its name; returns how to cancel the focus still waiting. */
  const showEditor = useCallback((): (() => void) => {
    const box = editorBox.current;
    if (!box) return () => undefined;
    box.scrollIntoView({ block: "nearest" });
    // a tick later: the question that was just answered gives the focus back to what asked it, after this
    const timer = setTimeout(() => box.querySelector<HTMLInputElement>("input")?.focus(), 0);
    return () => clearTimeout(timer);
  }, []);
  const openSetlistEditor = async (next: SetlistDraft): Promise<void> => {
    // the setlist already open: the editor comes back to the screen, its draft kept
    if (editingSetlist && next.id !== "" && next.id === editingSetlist.id) {
      showEditor();
      return;
    }
    if (editingSetlist && dirty) {
      const name = draft?.name.trim() || t.newSetlist;
      if (!(await askConfirm(t, `${t.discardSetlistDraft} ${quoted(t, name)}${beforeMark(t)}?`, { danger: true, yes: t.discardSetlistYes }))) return;
    }
    setEditorKey((k) => k + 1);
    setEditingSetlist(next);
    setDraft(next);
  };
  // an editor just opened is brought into view, on its name
  useEffect(() => (editingSetlist ? showEditor() : undefined), [editingSetlist, showEditor]);
  /** The editor of a setlist that no longer exists is closed, and the page says so: a save would only bring it back. */
  const closeGone = useCallback((name: string): void => {
    setEditingSetlist(null);
    setDraft(null);
    setStatus(t.setlistGone.replace("{name}", () => name));
  }, [t]);
  // a setlist deleted meanwhile (here, or by another client) is not written back by its open editor
  useEffect(() => {
    if (!setlistsLoaded || !editingSetlist?.id || setlists.some((s) => s.id === editingSetlist.id)) return;
    // a list read before the setlist was restored can still be arriving: the editor closes on a read made now, the latest one alone counting
    const { id, name } = editingSetlist;
    let superseded = false;
    void cmd<Setlist[]>("setlist.list")
      .then((list) => {
        if (!superseded && !list.some((s) => s.id === id)) closeGone(name);
      })
      .catch(() => undefined);
    return () => {
      superseded = true;
    };
  }, [setlistsLoaded, setlists, editingSetlist, closeGone]);
  // the focus a delete leaves behind: the next setlist of the list (else the previous), else the section's title
  useEffect(() => {
    const id = focusAfter.current;
    if (id === null) return;
    focusAfter.current = null;
    const row = id ? document.querySelector<HTMLElement>(`[data-setlist="${CSS.escape(id)}"] button`) : null;
    (row ?? listTitle.current)?.focus();
  }, [setlists]);
  /** Back to no setlist on the stage: the light does not change (the current song stays). */
  const releaseSetlist = async (): Promise<void> => {
    setStatus("");
    try {
      await cmd("setlist.select", { id: "" });
      setShowAllSongs(false);
      setError("");
      setStatus(t.setlistReleased);
      selector.current?.focus();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };
  /** Deletes any setlist, the stage's or not: only the stage's is a change to the stage (it goes back to none). */
  const deleteSetlist = async (sl: Setlist): Promise<void> => {
    setStatus("");
    try {
      const onStage = sl.id === state.setlist ? `\n${t.deleteSetlistOnStage}` : "";
      if (!(await askConfirm(t, `${t.delete} ${quoted(t, sl.name)}${beforeMark(t)}?\n\n${t.deleteSetlistConfirm}${onStage}`, { danger: true, yes: t.delete }))) return;
      const at = setlists.findIndex((s) => s.id === sl.id);
      await cmd("setlist.delete", { id: sl.id });
      focusAfter.current = (setlists[at + 1] ?? setlists[at - 1])?.id ?? "";
      refresh();
      setError("");
      setStatus(t.setlistDeleted.replace("{name}", () => sl.name));
    } catch (failure) {
      setError((failure as Error).message);
    }
  };
  const current = setlists.find((s) => s.id === state.setlist);
  const ordered = current && !showAllSongs ? current.songs.map((id) => songs.find((s) => s.id === id)).filter((s): s is Song => Boolean(s)) : songs;

  return (
    <div className="songs">
      <section className="bar">
        <select
          ref={selector}
          aria-label={t.setlist}
          value={showAllSongs ? "" : current?.id ?? ""}
          onChange={(e) => {
            const id = e.target.value;
            if (!id) {
              setShowAllSongs(true);
              return;
            }
            if (id === current?.id) {
              setShowAllSongs(false);
              return;
            }
            void cmd("setlist.select", { id })
              .then(() => setShowAllSongs(false))
              .catch((failure: Error) => setError(failure.message));
          }}
        >
          <option value="">{t.allSongs}</option>
          {setlists.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <button onClick={() => void run("setlist.prev")}>◀ {t.song}</button>
        <button onClick={() => void run("setlist.next")}>
          {t.song} ▶
        </button>
        <label className="row">
          <input type="checkbox" checked={state.follow} onChange={(e) => void run("song.follow", { on: e.target.checked })} /> {t.follow}
        </label>
        <button className="ghost" onClick={() => setEditing(newSong())}>
          + {t.newSong}
        </button>
        <button className="ghost" onClick={() => void openSetlistEditor({ id: "", name: "", songs: [] })}>
          + {t.newSetlist}
        </button>
        {current && (
          <button className="ghost" onClick={() => void openSetlistEditor({ ...current })}>
            ✎ {t.editSetlist}
          </button>
        )}
        {/* back to « no setlist on the stage » (setlist.select with no id); only offered when there is one to leave */}
        {current && (
          <button className="ghost" onClick={() => void releaseSetlist()}>
            {t.releaseSetlist}
          </button>
        )}
        {/* « all songs » shows the whole catalogue, but these controls still act on the stage's setlist */}
        {showAllSongs && current && <span className="hint stage-setlist">{t.stageSetlist.replace("{name}", () => current.name)}</span>}
        <button className="ghost" onClick={() => void cmd<string>("export.cuesheet", state.setlist ? { setlist: state.setlist } : {}).then(setSheet)}>
          {t.cuesheet}
        </button>
        <span className="hint" role="status">{status}</span>
        {error && (
          <span className="error" role="alert" onClick={() => setError("")}>
            {error}
          </span>
        )}
      </section>
      {editing && (
        <SongEditor
          key={editing.id || "new"}
          initial={editing}
          existing={songs.map((s) => s.id)}
          onClose={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
      {editingSetlist && (
        <div ref={editorBox}>
          <SetlistEditor
            key={editorKey}
            initial={editingSetlist}
            songs={songs}
            existing={setlists.map((s) => s.id)}
            onChange={setDraft}
            onGone={() => {
              closeGone(editingSetlist.name);
              refresh();
            }}
            onClose={() => {
              setEditingSetlist(null);
              setDraft(null);
              refresh();
            }}
          />
        </div>
      )}
      {ordered.length === 0 && <p className="hint">{t.noSongs}</p>}
      {ordered.map((song) => (
        <section key={song.id} className={song.id === state.song ? "song current" : "song"}>
          <h2>
            {/* only the name selects: a touch that misses a button must not select the song */}
            <button type="button" className="song-name" onClick={() => void run("song.select", { id: song.id })}>
              {song.title} <small>{[song.key, `${song.bpm} ${t.bpm}`, moodsOf(song.mood)].filter(Boolean).join(" · ")}</small>
            </button>{" "}
            {song.id === state.song && state.transport?.playing ? (
              <button className="ghost" aria-label={`${t.stop} ${song.title}`} onClick={(e) => (e.stopPropagation(), void run("song.stop"))}>
                ■
              </button>
            ) : (
              <button className="ghost" title={t.playHelp} aria-label={`${t.play} ${song.title}`} onClick={(e) => (e.stopPropagation(), void run("song.play", { song: song.id }))}>
                ▶
              </button>
            )}
            {ablesetUp && (
              <button className="ghost" title={t.ablesetJumpHelp} aria-label={`AbleSet ${song.title}`} onClick={(e) => (e.stopPropagation(), void run("ableset.jump", { song: song.id }))}>
                ⇥ AbleSet
              </button>
            )}
            {song.id === state.song && state.position !== undefined && (
              <small className="position">
                {t.bar} {Math.floor(state.position / song.beatsPerBar) + 1}.{Math.floor(state.position % song.beatsPerBar) + 1}
              </small>
            )}
            <button
              className="ghost"
              aria-label={`MIDI ${song.title}`}
              title={t.midExport}
              onClick={(e) => {
                e.stopPropagation();
                void cmd<{ base64: string; missing: string[] }>("export.mid", { song: song.id, inline: true })
                  .then((r) => {
                    saveBlob(new Blob([Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0))], { type: "audio/midi" }), `${song.title}.mid`);
                    if (r.missing.length) setError(r.missing.join(" · "));
                  })
                  .catch((err: Error) => setError(err.message));
              }}
            >
              ⤓
            </button>
            <button className="ghost" aria-label={`${t.board} ${song.title}`} onClick={(e) => (e.stopPropagation(), showBoard(song))}>
              ▤
            </button>
            <button
              className="ghost"
              aria-label={`${t.edit} ${song.title}`}
              onClick={(e) => {
                e.stopPropagation();
                setEditing(song);
              }}
            >
              ✎
            </button>
          </h2>
          <div className="grid">
            {song.sections.map((sec) => (
              <button
                key={sec.id}
                className={`look ${song.id === state.song && sec.id === state.section ? "on" : ""} ${sec.look ? "" : "danger"}`}
                title={[sec.cue, sec.idea].filter(Boolean).join(" — ")}
                onClick={() => void run("song.section.go", { song: song.id, section: sec.id })}
              >
                {sec.name}
                {sec.cue && <small className="cue">{sec.cue}</small>}
              </button>
            ))}
          </div>
        </section>
      ))}
      {board && (
        <section className="board">
          <h2>
            {t.board} · {board.title}{" "}
            <a href={board.url} download={`${board.title}.svg`}>
              ⤓ SVG
            </a>{" "}
            <button className="ghost" aria-label={t.closeBoard} onClick={() => (dropBoard(), setBoard(null))}>
              ✕
            </button>
          </h2>
          <div className="board-view" dangerouslySetInnerHTML={{ __html: board.svg }} />
        </section>
      )}
      {sheet && (
        <section>
          <h2>{t.cuesheet}</h2>
          <pre className="monitor">{sheet}</pre>
        </section>
      )}
      {(setlists.length > 0 || setlistsLoaded) && (
        <section className="setlist-list">
          <h2 ref={listTitle} tabIndex={-1}>{t.setlistsTitle}</h2>
          {setlists.length === 0 && <p className="hint">{t.noSetlists}</p>}
          <ul>
            {setlists.map((s) => (
              <li key={s.id} data-setlist={s.id}>
                <span className="grow">
                  {s.name}
                  {s.id === state.setlist && <small className="hint"> · {t.setlistOnStage}</small>}
                </span>
                <button className="ghost" aria-label={`${t.editSetlist} ${quoted(t, s.name)}`} onClick={() => void openSetlistEditor({ ...s })}>
                  ✎
                </button>
                {canWrite && (
                  <button className="ghost danger" aria-label={`${t.deleteSetlist} ${quoted(t, s.name)}`} onClick={() => void deleteSetlist(s)}>
                    {t.delete}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {canWrite && (
        <section>
          <RecentlyDeleted collections={["setlists"]} onRestored={refresh} watch={setlists.map((s) => s.id).join()} />
        </section>
      )}
    </div>
  );
}
