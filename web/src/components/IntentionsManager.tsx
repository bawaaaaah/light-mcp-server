/**
 * The intentions of the Show page (T15, docs/specs/presets-songs-notes.md « Base de connaissances
 * couleur »): every intention known to the show with its colours, energy, family, origin (shipped,
 * private file, personal library, this show) and uses; a new one is stored in the show or in the
 * personal library, chosen in the editor; a shipped one is touched up or hidden for the show, a
 * personal one copied into the show. Everything goes through the commands (`intention.put`,
 * `intention.delete`, `intention.preview`); the list is the one the page reads (`knowledge.get`), read
 * again by the page when a command changes it. `library`: the personal library alone, whatever show is
 * open (`intention.library`, read here), each row with the shows that name it (page Fichiers).
 */
import { askConfirm } from "./AskConfirm";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { useDomainEvents } from "../hooks/useTopic";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import type { Texts } from "../i18n";
import { Modal } from "./Modal";
import { useDraftGuard } from "../hooks/useDraftGuard";
import { confirmDelete } from "./confirmDelete";
import {
  actionsOf,
  addColor,
  draftOf,
  draftProblems,
  ENERGIES,
  familiesOf,
  fill,
  intentionsOf,
  libraryRows,
  MAX_COLORS,
  moveColor,
  newDraft,
  normalizeHex,
  plural,
  putArgs,
  removeColor,
  replacedBy,
  duplicatesOf,
  intentionChanged,
  searchIntentions,
  type IntentionDraft,
  type IntentionOrigin,
  type IntentionRow,
  type KnowledgeIntentions,
  type KnowledgeMood,
  type RowAction,
  type Scope,
} from "../intentions";

export function IntentionsManager({ kb, onError, library = false }: { kb?: KnowledgeIntentions | null; onError: (message: string) => void; library?: boolean }): ReactElement {
  const t = useT();
  const id = useId();
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<IntentionDraft | null>(null);
  // the library section reads its own list, and again when an intention changes
  const [own, setOwn] = useState<IntentionRow[] | null>(null);
  const readLibrary = useCallback(() => {
    if (library) void cmd<(KnowledgeMood & { id: string; shows?: string[] })[]>("intention.library").then((l) => setOwn(libraryRows(l))).catch((e: Error) => onError(e.message));
  }, [library, onError]);
  useEffect(readLibrary, [readLibrary]);
  // what changes which shows use it too: songs, looks, another show opened, created, reset or restored
  useDomainEvents(["intentions", "songs", "looks", "show", "shows"], readLibrary);
  // the library section also reads the whole base: what a new key replaces (shipped, private file), what a show overrides
  const [context, setContext] = useState<KnowledgeIntentions | null>(null);
  const readContext = useCallback(() => {
    if (library) void cmd<KnowledgeIntentions>("knowledge.get", { machine: true }).then(setContext).catch(() => undefined);
  }, [library]);
  useEffect(readContext, [readContext]);
  useDomainEvents(["intentions", "show", "shows"], readContext);
  const list = useMemo(() => (library ? (own ?? []) : intentionsOf(kb)), [library, own, kb]);
  const everything = useMemo(() => (library ? intentionsOf(context) : list), [library, context, list]);
  const loaded = library ? own !== null : Boolean(kb);
  const scope: Scope = library ? "personal" : "show";
  const origin = (o: IntentionOrigin) => t.intentionOrigins[o];
  const shown = searchIntentions(list, query, origin);
  const fail = (e: Error) => onError(e.message);
  const ask = (message: string) => askConfirm(t, message);

  const act = (row: IntentionRow, action: RowAction) => {
    const name = row.label;
    if (action === "edit" || action === "touchUp") return setDraft({ ...draftOf(row), ...(library ? { scope: "personal" as const } : {}) });
    if (library) {
      // one replacing a shipped or private one: removing it gives that one back, nothing is lost
      if (action === "revert") return void ask(fill(t.intentionLibraryRevertAsk, { name, origin: origin(row.over ?? "generic") })).then((yes) => yes && cmd("intention.delete", { id: row.key, scope: "personal" })).catch(fail);
      // the library's own: the shows still naming it are said first, and lose it on the yes
      const question = row.usedBy.length ? `${fill(t.intentionLibraryDeleteUsed, { name })}\n\n• ${row.usedBy.join("\n• ")}\n\n${t.intentionLibraryDeleteAnyway}` : fill(t.intentionLibraryDelete, { name });
      return void ask(question).then((yes) => yes && cmd("intention.delete", { id: row.key, scope: "personal", force: true })).catch(fail);
    }
    if (action === "toLibrary") {
      // copied into the library; then, on a yes, the show's copy goes and the show uses the library's.
      // A touch-up of a shipped or private one replaces it in every show: said so
      const question = row.over === "personal" ? t.intentionToLibraryReplace : row.over ? t.intentionToLibraryOverBase : t.intentionToLibraryAsk;
      return void ask(fill(question, { name, origin: origin(row.over ?? "generic") }))
        .then((yes) => yes && cmd("intention.put", putArgs({ ...draftOf(row), scope: "personal" })).then(() => ask(fill(t.intentionToLibraryUnhook, { name }))).then((unhook) => unhook && cmd("intention.delete", { id: row.key })))
        .catch(fail);
    }
    if (action === "copyToShow") return void cmd("intention.put", putArgs({ ...draftOf(row), scope: "show" })).catch(fail);
    if (action === "restore") return void cmd("intention.delete", { id: row.key }).catch(fail);
    if (action === "revert") return void ask(fill(t.intentionRevertAsk, { name, origin: origin(row.over ?? "generic") })).then((yes) => yes && cmd("intention.delete", { id: row.key })).catch(fail);
    // what would leave songs or looks naming an unknown intention: the uses read now, said first, forced on the yes
    const words =
      action === "hide"
        ? { plain: fill(t.intentionHideAsk, { name, origin: origin(row.origin) }), usedBy: t.intentionUsedByHere, anyway: t.intentionHideAnyway }
        : { plain: fill(row.origin === "personal" ? t.intentionDeletePersonal : t.intentionDeleteShow, { name }), usedBy: t.intentionUsedByHere, anyway: t.intentionDeleteAnyway, forced: t.intentionOthersAnyway };
    void confirmDelete("intention", row.key, name, t, undefined, words).catch(fail);
  };

  const label = (action: RowAction): string =>
    ({ edit: t.edit, touchUp: t.intentionTouchUp, copyToShow: t.intentionCopyToShow, toLibrary: t.intentionToLibrary, revert: t.intentionRevert, delete: t.delete, hide: t.intentionHide, restore: t.intentionRestore })[action];

  return (
    <section className="intentions" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{library ? t.intentionLibrary : t.intentions}</h2>
      <p className="hint">{library ? t.intentionLibraryHelp : t.intentionsHelp}</p>
      <div className="row intentions-bar">
        <input type="search" aria-label={t.intentionSearch} placeholder={t.intentionSearch} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="primary" onClick={() => setDraft(newDraft(scope))}>
          {t.intentionNew}
        </button>
      </div>
      {/* nothing said while the list is not there yet (loading, or the read failed: the page says why) */}
      {loaded && list.length > 0 && shown.length === 0 && <p className="hint">{t.noMatch}</p>}
      {loaded && list.length === 0 && library && <p className="hint">{t.intentionLibraryEmpty}</p>}
      {shown.length > 0 && (
        <ul className="intention-list" aria-label={t.intentionList}>
          {shown.map((row) => (
            <li key={`${row.key}${row.hidden ? "-hidden" : ""}`} className={row.hidden ? "hidden-intention" : ""}>
              <span className="intention-swatches" aria-hidden="true">
                {row.colors.map((c, k) => (
                  <i key={k} style={{ background: c }} />
                ))}
              </span>
              <span className="intention-name">
                <strong>{row.label}</strong>{" "}
                <small className="hint">
                  {t.energies[row.energy]}
                  {row.family ? ` · ${row.family}` : ""}
                </small>
              </span>
              {/* a mask keeps saying what it hides: « livrée · masquée dans ce show » */}
              {/* in the library every row is personal: the badge would only repeat it */}
              {!library && <span className={`badge origin-${row.hidden ? (row.over ?? "generic") : row.origin}`}>{origin(row.hidden ? (row.over ?? "generic") : row.origin)}</span>}
              {row.over && !row.hidden && <small className="hint">{fill(t.intentionOver, { origin: origin(row.over) })}</small>}
              {row.hidden && <small className="warn">{t.intentionHidden}</small>}
              {row.usedBy.length ? (
                <details className="intention-uses">
                  <summary>{library ? plural(row.usedBy.length, t.intentionShow, t.intentionShows) : plural(row.usedBy.length, t.intentionUse, t.intentionUses)}</summary>
                  <ul>
                    {row.usedBy.map((u) => (
                      <li key={u}>{u}</li>
                    ))}
                  </ul>
                </details>
              ) : (
                <small className="hint">{t.intentionNotUsed}</small>
              )}
              <span className="row intention-actions">
                {actionsOf(row, library).map((a) => (
                  <button key={a} className={a === "delete" || a === "hide" ? "ghost" : ""} aria-label={`${label(a)} · ${row.label}`} aria-describedby={a === "copyToShow" ? `${id}-copy-${row.key}` : undefined} onClick={() => act(row, a)}>
                    {label(a)}
                  </button>
                ))}
              </span>
              {/* said on screen, for a finger as for a mouse: what copying into the show is for */}
              {actionsOf(row, library).includes("copyToShow") && (
                <small className="hint intention-copy-help" id={`${id}-copy-${row.key}`}>
                  {t.intentionCopyHelp}
                </small>
              )}
            </li>
          ))}
        </ul>
      )}
      {draft && <IntentionEditor initial={draft} list={list} context={everything} t={t} scopeChoice={!library} onClose={() => setDraft(null)} />}
    </section>
  );
}

interface Preview {
  explanation: string[];
  contrast?: number;
  lowContrast?: boolean;
}

/** A colour of the draft with a stable id: its row keeps its key (and the focus) when it moves. */
interface Swatch {
  id: number;
  color: string;
  /** What is typed in its hexadecimal field (may be half typed). */
  text: string;
}

/** The window around the editor: the editor inside it (`IntentionEditorBody`) registers its way out with the Modal (`useModalBack`). */
function IntentionEditor(props: { initial: IntentionDraft; list: IntentionRow[]; context: IntentionRow[]; t: Texts; onClose: () => void; scopeChoice: boolean }): ReactElement {
  const { initial, t } = props;
  // no `onClose` on the Modal: back and Escape go through the draft guard, a press beside the window closes nothing
  return (
    <Modal label={initial.id === undefined ? t.intentionNewTitle : initial.label || initial.id}>
      <IntentionEditorBody {...props} />
    </Modal>
  );
}

function IntentionEditorBody({
  initial,
  list,
  context,
  t,
  onClose,
  scopeChoice,
}: {
  initial: IntentionDraft;
  /** the rows of the section: a key taken in its place */
  list: IntentionRow[];
  /** every intention the show sees, or this machine's alone in the library section: what a new key replaces, what the show overrides */
  context: IntentionRow[];
  t: Texts;
  onClose: () => void;
  /** where a new one goes, offered (the show's section) or fixed (the library) */
  scopeChoice: boolean;
}): ReactElement {
  const id = useId();
  const next = useRef(0);
  const swatch = (color: string): Swatch => ({ id: next.current++, color, text: color });
  const [d, setD] = useState<Omit<IntentionDraft, "colors">>(initial);
  const [swatches, setSwatches] = useState<Swatch[]>(() => initial.colors.map(swatch));
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  /** The colour to give the focus to after a move: its id, and which of its buttons. */
  const focusAfter = useRef<{ id: number; by: -1 | 1 } | null>(null);
  const draft: IntentionDraft = { ...d, colors: swatches.map((s) => s.color) };
  const problems = draftProblems(draft);
  const families = useMemo(() => familiesOf(list), [list]);
  const creating = d.id === undefined;
  // a colour typed in a hexadecimal field is the draft's colour as soon as it reads (before the field's blur): a change
  const changed = () => intentionChanged(draft, initial);
  const { requestClose, saving, track } = useDraftGuard({ changed, message: t.draftGuard.intention, close: onClose });
  const shadowed = d.scope === "personal" && context.some((r) => r.key === d.id && r.origin === "show" && !r.hidden);
  const replaced = replacedBy(draft, context);
  // allowed (T15b): another intention of this label is said, with where it comes from
  const duplicates = duplicatesOf(draft, context);
  // one of the private file: its id is its keyword's key (T15b), renaming the keyword by hand breaks its links
  const fromPrivate = d.id !== undefined && context.some((r) => r.key === d.id && (r.origin === "private" || r.over === "private"));
  // the label it leaves on a rename is kept as a former one (said before it is saved)
  const formerLabels = d.aliases ?? (creating ? [] : (context.find((r) => r.key === d.id)?.aliases ?? []));
  const set = (patch: Partial<IntentionDraft>) => setD((x) => ({ ...x, ...patch }));
  const title = creating ? t.intentionNewTitle : initial.label || (d.id ?? "");

  // the proposal these settings would give, refreshed as they change (debounced; a late answer is dropped; notes play no part)
  const { notes: _notes, ...shape } = putArgs(draft).intention;
  const previewArgs = JSON.stringify(shape);
  const valid = !problems.includes("colors");
  useEffect(() => {
    if (!valid) return setPreview(null);
    let current = true;
    const timer = setTimeout(() => {
      void cmd<Preview>("intention.preview", { intention: JSON.parse(previewArgs) as unknown })
        .then((p) => current && setPreview(p))
        .catch(() => current && setPreview(null));
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [previewArgs, valid]);

  useEffect(() => {
    const f = focusAfter.current;
    if (!f) return;
    focusAfter.current = null;
    // the moved colour's same button, or the other one when it reached an end
    const row = document.getElementById(`${id}-c${f.id}`);
    const button = row?.querySelector<HTMLButtonElement>(`button[data-move="${f.by}"]:not(:disabled)`) ?? row?.querySelector<HTMLButtonElement>("button[data-move]:not(:disabled)");
    button?.focus();
  }, [swatches, id]);

  const save = () =>
    cmd("intention.put", putArgs(draft, initial))
      .then(onClose)
      .catch((e: Error) => setError(e.message));
  const move = (k: number, by: -1 | 1) => {
    focusAfter.current = { id: swatches[k]!.id, by };
    setSwatches((s) => moveColor(s, k, by));
  };
  const setColor = (k: number, patch: Partial<Swatch>) => setSwatches((s) => s.map((x, j) => (j === k ? { ...x, ...patch } : x)));

  return (
    // a save under way: nothing of the draft can change under it (a fieldset disables everything inside)
    <fieldset className="intention-editor" disabled={saving}>
      <h3>{title}</h3>
      <label>
        {t.intentionLabel}
        <input value={d.label} maxLength={120} onChange={(e) => set({ label: e.target.value })} aria-invalid={problems.includes("label") || problems.includes("long")} />
      </label>
      <small className="hint">{d.id === undefined ? t.intentionNewId : fill(t.intentionKey, { key: d.id })}</small>
      {formerLabels.length > 0 && (
        <div className="intention-aliases">
          <small className="hint">{fill(t.intentionAliases, { names: "" }).trim()}</small>
          {/* a former label no longer wanted (it would keep finding this one): removed */}
          <ul aria-label={fill(t.intentionAliases, { names: formerLabels.join(", ") })}>
            {formerLabels.map((a) => (
              <li key={a} className="chip">
                <span>{a}</span>
                <button type="button" aria-label={fill(t.intentionAliasRemove, { name: a })} onClick={() => set({ aliases: formerLabels.filter((x) => x !== a) })}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {fromPrivate && <small className="hint">{t.intentionPrivateKeyword}</small>}
      {problems.includes("label") && d.label.trim() !== "" && <small className="warn">{t.intentionNoLabel}</small>}
      {problems.includes("long") && <small className="warn">{t.intentionTooLong}</small>}
      {duplicates.length > 0 && <small className="hint intention-duplicate">{fill(t.intentionDuplicate, { names: duplicates.map((r) => `${r.label} (${t.intentionOrigins[r.origin]})`).join(", ") })}</small>}
      {replaced && <small className="hint">{fill(t.intentionReplaces, { origin: t.intentionOrigins[replaced.origin], name: replaced.label, where: d.scope === "show" ? t.intentionReplacesShow : t.intentionReplacesPersonal })}</small>}
      <fieldset>
        <legend>{t.intentionColors}</legend>
        <ol className="intention-colors">
          {swatches.map((c, k) => {
            const n = k + 1;
            return (
              <li key={c.id} id={`${id}-c${c.id}`} className="row">
                <input type="color" aria-label={fill(t.intentionColor, { n })} value={normalizeHex(c.color) ?? "#000000"} onChange={(e) => setColor(k, { color: e.target.value, text: e.target.value })} />
                <input
                  className="hex"
                  aria-label={fill(t.intentionColorHex, { n })}
                  value={c.text}
                  aria-invalid={!normalizeHex(c.text)}
                  onChange={(e) => setColor(k, { text: e.target.value, color: normalizeHex(e.target.value) ?? e.target.value })}
                  onBlur={() => setColor(k, { text: normalizeHex(c.text) ?? c.text })}
                />
                <button type="button" data-move="-1" aria-label={fill(t.intentionColorUp, { n })} disabled={k === 0} onClick={() => move(k, -1)}>
                  ↑
                </button>
                <button type="button" data-move="1" aria-label={fill(t.intentionColorDown, { n })} disabled={k === swatches.length - 1} onClick={() => move(k, 1)}>
                  ↓
                </button>
                <button type="button" className="ghost" aria-label={fill(t.intentionColorRemove, { n })} disabled={swatches.length <= 1} onClick={() => setSwatches((s) => removeColor(s, k))}>
                  ×
                </button>
              </li>
            );
          })}
        </ol>
        <button type="button" disabled={swatches.length >= MAX_COLORS} onClick={() => setSwatches((s) => [...s, swatch(addColor(s.map((x) => x.color)).at(-1)!)])}>
          {t.intentionColorAdd}
        </button>
        {problems.includes("colors") && <small className="warn">{t.intentionBadColors}</small>}
      </fieldset>
      <label>
        {t.energy}
        <select value={d.energy} onChange={(e) => set({ energy: e.target.value as IntentionDraft["energy"] })}>
          {ENERGIES.map((e) => (
            <option key={e} value={e}>
              {t.energies[e]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.intentionFamily}
        <input list={`${id}-families`} value={d.family} maxLength={40} onChange={(e) => set({ family: e.target.value })} />
        <datalist id={`${id}-families`}>
          {families.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </label>
      <label>
        {t.notes}
        <textarea rows={2} value={d.notes} maxLength={2000} onChange={(e) => set({ notes: e.target.value })} />
      </label>
      {creating && scopeChoice && (
        <fieldset className="intention-scope">
          <legend>{t.intentionScope}</legend>
          <label>
            <input type="radio" name={`${id}-scope`} checked={d.scope === "show"} onChange={() => set({ scope: "show" })} />
            <span>{t.intentionScopeShow}</span>
          </label>
          <label>
            <input type="radio" name={`${id}-scope`} checked={d.scope === "personal"} onChange={() => set({ scope: "personal" })} />
            <span>{t.intentionScopePersonal}</span>
          </label>
        </fieldset>
      )}
      {shadowed && <small className="hint">{t.intentionShadowed}</small>}
      {/* always there, so that a reader hears the proposal change */}
      <div className="intention-preview" aria-live="polite">
        {preview && (
          <>
            <strong>{t.intentionPreview}</strong>
            <ul className="hint">
              {preview.explanation.map((x) => (
                <li key={x}>{x}</li>
              ))}
              {preview.contrast !== undefined && (
                <li className={preview.lowContrast ? "warn" : ""}>
                  {fill(t.intentionContrast, { n: preview.contrast })}
                  {preview.lowContrast ? ` — ${t.intentionLowContrast}` : ""}
                </li>
              )}
            </ul>
          </>
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row actions">
        <button className="primary" disabled={problems.length > 0 || saving} onClick={() => void track(save())}>
          {t.save}
        </button>
        <button onClick={requestClose} disabled={saving}>{t.cancel}</button>
      </div>
    </fieldset>
  );
}
