/**
 * Song and setlist editors (docs/specs/presets-songs-notes.md, « Chant »): song header (key, tempo,
 * metre, mood = guard rail, palette, start in the DAW), sections (look, cue, idea, length, optional
 * fixed position) with a proportional timeline, and « remplir la grille » (song.grid_fill).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { ThemePicker } from "./ThemePicker";
import { themesOf, type KnowledgeMoods } from "../themes";
import { useDomainEvents } from "../hooks/useTopic";
import { IntentionOrigins } from "./IntentionOrigins";
import { ApiError, cmd } from "../api";
import { useT } from "../i18n-context";
import { labelOf, plain, slug, splitList, uniqueId } from "../util";
import { TempoFromAudio } from "./TempoFromAudio";
import { quoted, beforeMark } from "../typography";
import { EditorActions } from "./EditorActions";
import { useAsk } from "./AskConfirm";
import { useDraftGuard } from "../hooks/useDraftGuard";
import { sameDraft } from "../draft-guard";

export interface SectionDraft {
  id: string;
  name: string;
  look?: string;
  cue?: string;
  idea?: string;
  bars: number;
  atBar?: number;
  program?: string;
  notes?: string;
}
export interface CueDraft {
  id: string;
  atBar: number;
  beat: number;
  command: string;
  args: Record<string, unknown>;
  label?: string;
}
/** Timeline actions offered in the editor; any other command stays editable as JSON. */
const CUE_COMMANDS: Record<string, { target?: "look" | "group"; value?: "level" | "on" | "mute" }> = {
  "look.go": { target: "look" },
  "look.stop": { target: "look" },
  "group.level": { target: "group", value: "level" },
  "group.flash": { target: "group", value: "on" },
  "group.mute": { target: "group", value: "mute" },
  blackout: { value: "on" },
};
export interface SongDraft {
  id: string;
  title: string;
  key?: string;
  bpm: number;
  beatsPerBar: number;
  mood: string[];
  palette?: string;
  sections: SectionDraft[];
  cues?: CueDraft[];
  startBeat?: number;
  tags: string[];
  notes?: string;
}
export interface SetlistDraft {
  id: string;
  name: string;
  songs: string[];
  notes?: string;
}
interface Named {
  id: string;
  name: string;
  cells?: number;
}

export const newSong = (): SongDraft => ({ id: "", title: "", bpm: 120, beatsPerBar: 4, mood: [], sections: [{ id: "intro", name: "Intro", bars: 8 }], tags: [] });

/** Start bar of each section (same rule as the server's placeSections). */
function placed(sections: SectionDraft[]): { start: number; end: number }[] {
  let cursor = 0;
  return sections.map((s) => {
    const start = s.atBar ?? cursor;
    cursor = start + s.bars;
    return { start, end: cursor };
  });
}

const optNumber = (v: string) => (v === "" ? undefined : Number(v));

export function SongEditor({ initial, existing, onClose }: { initial: SongDraft; existing: string[]; onClose: () => void }): ReactElement {
  const t = useT();
  const ask = useAsk();
  const [song, setSong] = useState<SongDraft>(initial);
  const [focusedCue, setFocusedCue] = useState<string | null>(null);
  /** The one marker the Tab key reaches (roving tabindex): the last one focused, else the first. */
  const [stopCue, setStopCue] = useState<string | null>(null);
  const [looks, setLooks] = useState<Named[]>([]);
  const [palettes, setPalettes] = useState<Named[]>([]);
  const [canvases, setCanvases] = useState<Named[]>([]);
  const [canvas, setCanvas] = useState("");
  const [groups, setGroups] = useState<Named[]>([]);
  const [programs, setPrograms] = useState<Named[]>([]);
  const [error, setError] = useState("");
  /** The id the song was saved under: a save after a failed grid fill writes the same song again, never a second one. */
  const [savedId, setSavedId] = useState(initial.id);
  const isNew = !savedId;
  /** The draft as last written: what closing would lose is what differs from it. */
  const written = useRef(initial);

  useEffect(() => {
    void cmd<Named[]>("look.list", { brief: true }).then(setLooks);
    void cmd<Named[]>("palette.list").then(setPalettes);
    void cmd<Named[]>("group.list").then(setGroups);
    void cmd<{ programs: Named[] }>("program.list").then((r) => setPrograms(r.programs));
    void cmd<Named[]>("venue.canvas.list").then((c) => (setCanvases(c), setCanvas(c[0]?.id ?? "")));
  }, []);
  // the intentions the picker offers, read again when one changes
  const [knowledge, setKnowledge] = useState<KnowledgeMoods | null>(null);
  const readKnowledge = useCallback(() => void cmd<KnowledgeMoods>("knowledge.get").then(setKnowledge).catch(() => undefined), []);
  useEffect(readKnowledge, [readKnowledge]);
  useDomainEvents(["intentions"], readKnowledge);
  const themes = useMemo(() => themesOf(knowledge), [knowledge]);

  const id = savedId || uniqueId(slug(song.title, "chant"), existing);
  const set = (patch: Partial<SongDraft>) => setSong((s) => ({ ...s, ...patch }));
  const setSection = (i: number, patch: Partial<SectionDraft>) => set({ sections: song.sections.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, d: -1 | 1) => {
    const list = [...song.sections];
    const [x] = list.splice(i, 1);
    list.splice(i + d, 0, x!);
    set({ sections: list });
  };
  const addSection = () => {
    const name = `${t.section} ${song.sections.length + 1}`;
    set({ sections: [...song.sections, { id: uniqueId(slug(name, "section"), song.sections.map((s) => s.id)), name, bars: 8 }] });
  };

  const save = async (): Promise<string | undefined> => {
    if (!song.title.trim()) return void setError(t.nameRequired);
    try {
      await cmd("song.put", { song: { ...song, id } });
      setSavedId(id);
      written.current = song;
      return id;
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const fillGrid = async () => {
    const saved = await save();
    if (!saved) return;
    try {
      await cmd("song.grid_fill", { song: saved, canvas, save: true });
      const fresh = (await cmd<SongDraft[]>("song.list")).find((s) => s.id === saved);
      if (fresh) {
        written.current = fresh;
        setSong(fresh);
      }
      void cmd<Named[]>("look.list", { brief: true }).then(setLooks);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const cues = song.cues ?? [];
  const setCue = (i: number, patch: Partial<CueDraft>) => set({ cues: cues.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const addCue = () => {
    const last = cues.at(-1);
    set({ cues: [...cues, { id: uniqueId("action", cues.map((c) => c.id)), atBar: last ? last.atBar + 1 : 0, beat: 0, command: "group.flash", args: { id: groups[0]?.id ?? "", on: true } }] });
  };
  const cueName = (cue: CueDraft) => cue.label?.trim() || labelOf(t.cueCommands, cue.command);
  const cuePosition = (cue: CueDraft) => `${cueName(cue)} · ${t.bar} ${cue.atBar + 1}.${cue.beat + 1}`;
  const focusedMarker = cues.find((c) => c.id === focusedCue);
  const cueTime = (c: CueDraft) => c.atBar + c.beat / song.beatsPerBar;
  /** The markers in the order of the timeline, so that the arrow keys walk it from left to right. */
  const markers = [...cues].sort((a, b) => cueTime(a) - cueTime(b));
  const markerStop = markers.find((c) => c.id === stopCue)?.id ?? markers[0]?.id;
  const walkMarkers = (e: ReactKeyboardEvent<HTMLElement>, at: number) => {
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: markers.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.currentTarget.parentElement?.querySelectorAll<HTMLElement>(".cue-mark")[Math.min(Math.max(to, 0), markers.length - 1)]?.focus();
  };
  const spans = placed(song.sections);
  const total = Math.max(1, ...spans.map((p) => p.end), ...cues.map((c) => c.atBar + 1));

  // « Fermer », Escape and the browser's back button (the Modal around it): asked before changes are thrown away
  const { requestClose, saving, track } = useDraftGuard({
    changed: () => !sameDraft(song, written.current),
    message: t.draftGuard.song,
    close: onClose,
  });

  return (
    <section className="song-editor look-editor">
      <h2>{isNew ? t.newSong : `${t.editLook} · ${initial.id ? initial.title : song.title}`}</h2>
      <div className="fields">
        <label className="field">
          <span>{t.title}</span>
          <input value={song.title} onChange={(e) => set({ title: e.target.value })} />
          {isNew && song.title && <small>id{t.colon} {id}</small>}
        </label>
        <label className="field">
          <span>{t.songKey}</span>
          <input size={4} value={song.key ?? ""} onChange={(e) => set({ key: e.target.value || undefined })} />
        </label>
        <label className="field">
          <span>{t.bpm}</span>
          <input type="number" min={20} max={400} step={0.1} value={song.bpm} onChange={(e) => set({ bpm: Number(e.target.value) })} />
        </label>
        <TempoFromAudio
          beatsPerBar={song.beatsPerBar}
          onBpm={(bpm) => set({ bpm })}
          onSections={(bars) => {
            // a draft: named by their order, their looks to choose; asked first over sections already there
            const apply = () => set({ sections: bars.map((n, i) => ({ id: `partie-${i + 1}`, name: `${t.sectionPart} ${i + 1}`, bars: n })) });
            if (song.sections.length > 1) void ask(t.sectionsReplace, { danger: true }).then((yes) => (yes ? apply() : undefined));
            else apply();
          }}
        />
        <label className="field">
          <span>{t.beatsPerBar}</span>
          <input type="number" min={1} max={16} value={song.beatsPerBar} onChange={(e) => set({ beatsPerBar: Number(e.target.value) })} />
        </label>
        {/* the song's intentions picked by label, stored by id (T15b); a free word stays a word */}
        <div className="song-moods">
          <ThemePicker themes={themes} chosen={song.mood} onChange={(mood) => set({ mood })} title={t.songMoods} help={t.songMoodsHelp} loading={!knowledge} />
          {/* a label several bear (T15b): the song names the one picked, by its id */}
          <IntentionOrigins kb={knowledge} words={song.mood} onPick={(word, picked) => set({ mood: song.mood.map((m) => (m === word ? picked : m)) })} />
        </div>
        <label className="field">
          <span>{t.palette}</span>
          <select value={song.palette ?? ""} onChange={(e) => set({ palette: e.target.value || undefined })}>
            <option value="">—</option>
            {palettes.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t.startBeat}</span>
          <input type="number" min={0} value={song.startBeat ?? ""} onChange={(e) => set({ startBeat: optNumber(e.target.value) })} />
        </label>
      </div>

      <div className="timeline" role="group" aria-label={t.timelinePreview}>
        {song.sections.map((s, i) => (
          <span key={s.id} className={s.look ? "block" : "block empty"} style={{ left: `${(spans[i]!.start / total) * 100}%`, width: `${((spans[i]!.end - spans[i]!.start) / total) * 100}%` }} title={`${s.name} · ${t.bar} ${spans[i]!.start + 1}`}>
            {s.name}
          </span>
        ))}
        {markers.map((c, at) => (
          <span
            key={c.id}
            className="cue-mark"
            role="img"
            tabIndex={c.id === markerStop ? 0 : -1}
            style={{ left: `clamp(3px, ${(cueTime(c) / total) * 100}%, calc(100% - 3px))` }}
            aria-label={cuePosition(c)}
            title={cuePosition(c)}
            onFocus={() => (setFocusedCue(c.id), setStopCue(c.id))}
            onBlur={() => setFocusedCue(null)}
            onKeyDown={(e) => walkMarkers(e, at)}
          />
        ))}
      </div>

      {/* its place is kept whether a marker is focused or not: the table below never moves */}
      <p className="hint timeline-caption" aria-hidden="true">{focusedMarker ? cuePosition(focusedMarker) : " "}</p>

      <table className="sections stacked-table">
        <thead>
          <tr>
            <th />
            <th>{t.name}</th>
            <th>{t.cols.look}</th>
            <th>{t.cue}</th>
            <th>{t.idea}</th>
            <th>{t.bars}</th>
            <th>{t.atBar}</th>
            {programs.length > 0 && <th>{t.programLabel}</th>}
          </tr>
        </thead>
        <tbody>
          {song.sections.map((s, i) => {
            const name = s.name || s.id;
            return (
            <tr key={s.id}>
              <td>
                <small>{spans[i]!.start + 1}</small>
              </td>
              <td>
                <div className="row section-heading">
                  <input aria-label={`${t.section} ${i + 1}`} value={s.name} onChange={(e) => setSection(i, { name: e.target.value })} />
                  <span className="row">
                    <button className="ghost" aria-label={t.sectionUp.replace("{name}", () => name)} disabled={i === 0} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button className="ghost" aria-label={t.sectionDown.replace("{name}", () => name)} disabled={i === song.sections.length - 1} onClick={() => move(i, 1)}>
                      ↓
                    </button>
                    <button className="ghost" aria-label={t.sectionDelete.replace("{name}", () => name)} onClick={() => set({ sections: song.sections.filter((_, j) => j !== i) })}>
                      ✕
                    </button>
                  </span>
                </div>
              </td>
              <td data-label={t.cols.look}>
                <select aria-label={`${t.cols.look} ${i + 1}`} value={s.look ?? ""} onChange={(e) => setSection(i, { look: e.target.value || undefined })}>
                  <option value="">—</option>
                  {looks.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </td>
              <td data-label={t.cue}>
                <input aria-label={`${t.cue} · ${name}`} value={s.cue ?? ""} onChange={(e) => setSection(i, { cue: e.target.value || undefined })} />
              </td>
              <td data-label={t.idea}>
                <input aria-label={`${t.idea} · ${name}`} value={s.idea ?? ""} onChange={(e) => setSection(i, { idea: e.target.value || undefined })} />
              </td>
              <td data-label={t.bars}>
                <input aria-label={`${t.bars} · ${name}`} type="number" min={0.25} step={1} value={s.bars} onChange={(e) => Number(e.target.value) > 0 && setSection(i, { bars: Number(e.target.value) })} />
              </td>
              <td data-label={t.atBar}>
                <input aria-label={`${t.atBar} · ${name}`} type="number" min={0} placeholder={t.auto} value={s.atBar ?? ""} onChange={(e) => setSection(i, { atBar: optNumber(e.target.value) })} />
              </td>
              {programs.length > 0 && (
                <td data-label={t.programLabel}>
                  <select aria-label={`${t.programLabel} ${i + 1}`} value={s.program ?? ""} onChange={(e) => setSection(i, { program: e.target.value || undefined })}>
                    <option value="">—</option>
                    {programs.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </td>
              )}
            </tr>
            );
          })}
        </tbody>
      </table>
      <button onClick={addSection}>+ {t.section}</button>

      <h3>{t.cues}</h3>
      {cues.length > 0 && (
        <table className="sections cues stacked-table">
          <thead>
            <tr>
              <th>{t.action}</th>
              <th>{t.barTitle}</th>
              <th>{t.beat}</th>
              <th>{t.target}</th>
              <th>{t.value}</th>
              <th>{t.labelText}</th>
            </tr>
          </thead>
          <tbody>
            {cues.map((c, i) => {
              const kind = CUE_COMMANDS[c.command];
              return (
                <tr key={c.id}>
                  <td>
                    <div className="row section-heading">
                      <select aria-label={`${t.action} ${i + 1}`} value={c.command} onChange={(e) => setCue(i, { command: e.target.value, args: CUE_COMMANDS[e.target.value]?.target === "look" ? { id: looks[0]?.id ?? "" } : CUE_COMMANDS[e.target.value]?.target === "group" ? { id: groups[0]?.id ?? "", ...(e.target.value === "group.level" ? { level: 1 } : e.target.value === "group.mute" ? { mute: true } : { on: true }) } : { on: true } })}>
                        {Object.keys(CUE_COMMANDS).map((k) => (
                          <option key={k} value={k}>
                            {labelOf(t.cueCommands, k)}
                          </option>
                        ))}
                        {!kind && <option value={c.command}>{c.command}</option>}
                      </select>
                      <button className="ghost" aria-label={t.actionDelete.replace("{name}", () => cueName(c))} onClick={() => set({ cues: cues.filter((_, j) => j !== i) })}>
                        ✕
                      </button>
                    </div>
                  </td>
                  <td data-label={t.barTitle}>
                    <input type="number" min={1} aria-label={`${t.bar} ${i + 1}`} value={c.atBar + 1} onChange={(e) => Number(e.target.value) >= 1 && setCue(i, { atBar: Number(e.target.value) - 1 })} />
                  </td>
                  <td data-label={t.beat}>
                    <input aria-label={`${t.beat} ${i + 1}`} type="number" min={1} max={song.beatsPerBar} step={0.5} value={c.beat + 1} onChange={(e) => Number(e.target.value) >= 1 && setCue(i, { beat: Number(e.target.value) - 1 })} />
                  </td>
                  <td data-label={t.target} className={!kind || kind.target ? undefined : "empty-field"}>
                    {kind?.target && (
                      <select aria-label={`${t.target} ${i + 1}`} value={plain(c.args.id)} onChange={(e) => setCue(i, { args: { ...c.args, id: e.target.value } })}>
                        {(kind.target === "look" ? looks : groups).map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {!kind && <input aria-label="args" defaultValue={JSON.stringify(c.args)} onChange={(e) => { try { setCue(i, { args: JSON.parse(e.target.value) as Record<string, unknown> }); } catch { /* not whole yet: said on leaving */ } }} onBlur={(e) => { try { setCue(i, { args: JSON.parse(e.target.value) as Record<string, unknown> }); } catch { setError("JSON"); } }} />}
                  </td>
                  <td data-label={t.value} className={kind?.value ? undefined : "empty-field"}>
                    {kind?.value === "level" && <input type="number" min={0} max={100} step={5} aria-label={`${t.value} ${i + 1}`} value={Math.round(Number(c.args.level ?? 1) * 100)} onChange={(e) => setCue(i, { args: { ...c.args, level: Number(e.target.value) / 100 } })} />}
                    {(kind?.value === "on" || kind?.value === "mute") && (
                      <select aria-label={`${t.value} ${i + 1}`} value={plain(c.args[kind.value], "true")} onChange={(e) => setCue(i, { args: { ...c.args, [kind.value!]: e.target.value === "true" } })}>
                        <option value="true">{kind.value === "mute" ? t.muteOn : t.on}</option>
                        <option value="false">{kind.value === "mute" ? t.muteOff : t.offAction}</option>
                      </select>
                    )}
                  </td>
                  <td data-label={t.labelText}>
                    <input aria-label={`${t.labelText} ${i + 1}`} value={c.label ?? ""} onChange={(e) => setCue(i, { label: e.target.value || undefined })} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <button onClick={addCue}>+ {t.action}</button>

      <div className="fields">
        <label className="field">
          <span>tags</span>
          <input defaultValue={song.tags.join(", ")} onChange={(e) => set({ tags: splitList(e.target.value) })} />
        </label>
      </div>
      <textarea placeholder={t.notes} value={song.notes ?? ""} onChange={(e) => set({ notes: e.target.value || undefined })} />

      <EditorActions
        onSave={() => void track(save().then((ok) => ok && onClose()))}
        saveDisabled={saving}
        onClose={requestClose}
        closeDisabled={saving}
        onDelete={
          isNew
            ? undefined
            : () => {
                void ask(`${t.delete} ${quoted(t, initial.id ? initial.title : song.title)}${beforeMark(t)}?`, { danger: true, yes: t.delete }).then((yes) => (yes ? cmd("song.delete", { id: savedId }).then(onClose) : undefined));
              }
        }
        error={error}
        onDismissError={() => setError("")}
      >
        <span className="row" title={t.gridFillHelp}>
          <button disabled={!song.mood.length || !canvas} onClick={() => void fillGrid()}>
            {t.gridFill}
          </button>
          <select aria-label={t.canvas} value={canvas} onChange={(e) => setCanvas(e.target.value)}>
            {canvases.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </span>
      </EditorActions>
    </section>
  );
}

export function SetlistEditor({ initial, songs, existing, onClose, onChange, onGone }: { initial: SetlistDraft; songs: { id: string; title: string }[]; existing: string[]; onClose: () => void; /** The setlist no longer exists: the page closes the editor and says so */ onGone?: () => void; /** Told the draft at each change (the page asks before throwing a modified one away) */ onChange?: (draft: SetlistDraft) => void }): ReactElement {
  const t = useT();
  const [list, setList] = useState<SetlistDraft>(initial);
  useEffect(() => onChange?.(list), [list, onChange]);
  const [error, setError] = useState("");
  const isNew = !list.id;
  const id = isNew ? uniqueId(slug(list.name, "setlist"), existing) : list.id;
  const title = (sid: string) => songs.find((s) => s.id === sid)?.title ?? sid;
  const move = (i: number, d: -1 | 1) => {
    const s = [...list.songs];
    const [x] = s.splice(i, 1);
    s.splice(i + d, 0, x!);
    setList({ ...list, songs: s });
  };

  return (
    <section className="setlist-editor look-editor">
      <h2>{isNew ? t.newSetlist : `${t.editSetlist} · ${initial.name}`}</h2>
      <div className="fields">
        <label className="field">
          <span>{t.name}</span>
          <input value={list.name} onChange={(e) => setList({ ...list, name: e.target.value })} />
        </label>
      </div>
      <ol className="setlist-songs">
        {list.songs.map((sid, i) => (
          <li key={`${sid}-${i}`} className="row">
            <span className="grow">{title(sid)}</span>
            <button className="ghost" disabled={i === 0} onClick={() => move(i, -1)}>
              ↑
            </button>
            <button className="ghost" disabled={i === list.songs.length - 1} onClick={() => move(i, 1)}>
              ↓
            </button>
            <button className="ghost" title={t.delete} onClick={() => setList({ ...list, songs: list.songs.filter((_, j) => j !== i) })}>
              ✕
            </button>
          </li>
        ))}
      </ol>
      <select aria-label={t.addSong} value="" onChange={(e) => e.target.value && setList({ ...list, songs: [...list.songs, e.target.value] })}>
        <option value="">+ {t.addSong}</option>
        {songs.map((s) => (
          <option key={s.id} value={s.id}>
            {s.title}
          </option>
        ))}
      </select>
      <EditorActions
        onSave={() => {
          if (!list.name.trim()) return setError(t.nameRequired);
          // an existing setlist is only updated: one another client deleted meanwhile is not brought back
          void cmd("setlist.put", { setlist: { ...list, id }, ...(isNew ? {} : { mustExist: true }) })
            .then(onClose)
            .catch((e: Error) => (e instanceof ApiError && e.detail?.gone && onGone ? onGone() : setError(e.message)));
        }}
        onClose={onClose}
        error={error}
        onDismissError={() => setError("")}
      />
    </section>
  );
}
