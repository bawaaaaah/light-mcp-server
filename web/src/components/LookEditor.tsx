/**
 * Look editor (docs/specs/ui-dashboards.md, « Éditeur d'effets ») : technique and its parameters
 * (form generated from the server's schema), « pas » step editor, palette by reference, timing
 * (cadence in beats or seconds, attack, order), Move FX for moving heads, flags, tags and notes,
 * with an animated preview computed by the server. Everything is saved with `look.put`.
 */
import { RawChannelsEditor, type LookChannelsDraft } from "./RawChannelsEditor";
import type { FixtureChannels } from "./FaderEditor";
import { rawClassOfTarget } from "../raw-channels";
import { partialSummary } from "../../../src/plugins/light/show/partial-look";
import { IntentionOrigins } from "./IntentionOrigins";
import { tagsShown, tagsTyped, type KnowledgeIntentions } from "../intentions";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { useTopic } from "../hooks/useTopic";
import { defaultsFor, SchemaFields, type JsonSchema } from "./SchemaFields";
import { BlockNames, StepsEditor, type StepEdit } from "./StepsEditor";
import { canvasBlocks, canvasCovering, stageOrder, type CanvasRender } from "../canvas-blocks";
import { LookVisualizer } from "./LookVisualizer";
import { useDraftGuard } from "../hooks/useDraftGuard";
import { sameDraft } from "../draft-guard";
import { LookPreview, usePreviewFrame, type Preview } from "./LookPreview";
import { useFrozenPreview } from "../hooks/useFrozenPreview";
import { labelOf, slug, splitList, uniqueId } from "../util";
import { folderLabel, folderOf, withFolder, withoutFolderTag } from "../../../src/plugins/light/show/folders.js";
import { useUnmountSignal } from "./AskConfirm";
import { confirmDelete } from "./confirmDelete";
import { EditorActions } from "./EditorActions";
import { SearchPicker } from "./SearchPicker";
import { targetsStore, useTargets } from "../hooks/useTargets";
import { positionsStore, usePositions, type PositionRow } from "../hooks/usePositions";
import type { MoveFade } from "../../../src/plugins/light/engine/move";
import { allWeightsZero, playablePath, HEIGHT_MAX, lastName, NEW_PATH, PATH_STOP_LIMIT, PathEditor, PathWarnings, rememberZones, ZoneButtons, type PathDraft, type PathOrder, type PathZone } from "./PathEditor";
import { SegmentedRadio } from "./SegmentedRadio";
import { SubLookEditor } from "./SubLookEditor";
import { ChainEditor } from "./ChainEditor";
import { FixtureColourChoices } from "./FixtureColourChoices";
import { canvasFixtures, keptChoices, type FixtureColour } from "../fixture-colour";
import { cellTargets } from "../canvas-edit-view";
import { cellChoices } from "../../../src/plugins/light/show/fixture-colour";
import { Modal } from "./Modal";
import { launchMessages, type LookLaunch } from "./SubLookStatus";
import type { Chain, SubLook } from "../../../src/plugins/light/show/model";

export type { MoveFade };
type Every = MoveFade;
interface Move {
  shape: string;
  center: { pan: number; tilt: number };
  size: { pan: number; tilt: number };
  every: Every;
  fade?: MoveFade;
  spread?: number;
  wings: boolean;
  reverse: boolean;
  shuffle?: boolean;
  fan: number;
  group?: string;
  /** « Ne pas bouger les lyres » (T26): false keeps the settings but moves no head. */
  enabled?: boolean;
  /**
   * Centred on a 3D target's point instead of `center` (T24): aimed head by head, engaged or not; or on a named
   * position (T32), read when rendered: each covered head around its own pan/tilt, or aiming at its point.
   */
  at?: { target?: string; position?: string; zone?: string; height?: number; path?: PathDraft };
}
export interface LookDraft {
  id: string;
  name: string;
  canvas: string;
  technique: Record<string, unknown> & { kind: string };
  palette?: string;
  autoWhite?: boolean;
  timing: { every: Every; attack: number; order: string; weights?: number[]; entryFade: number; exitFade: number };
  move?: Move;
  channels?: LookChannelsDraft;
  /** A raw dimmer on a fixture no look gives a colour: « white » (absent) lights it, « dark » leaves it off. */
  dimmerAlone?: "white" | "dark";
  /** A choice per fixture of the canvas: « off » (black in this look) or « others » (its colour left to the other looks). */
  fixtureColour?: FixtureColour;
  subLooks?: SubLook[];
  /** The look that takes this one's place after a number of cycles or a time (T59). */
  then?: Chain;
  mirror?: boolean;
  manualOnly: boolean;
  noCut: boolean;
  danger: boolean;
  tags: string[];
  notes?: string;
}
interface Named {
  id: string;
  name: string;
  cells?: number;
  /** A canvas: which fixture each cell drives. */
  render?: CanvasRender[];
  /** A fixture's marker colour. */
  color?: string;
  /** A fixture's place on the stage. */
  position?: { x: number; y: number; z: number };
}

/** A canvas as venue.canvas.list gives it: its cells and which fixture each drives. */
type CanvasNamed = Named & { cells: number; render: CanvasRender[] };

export function newLook(canvas: string): LookDraft {
  return { id: "", name: "", canvas, technique: { kind: "plat", color: "#ffffff" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0, exitFade: 0 }, manualOnly: false, noCut: false, danger: false, tags: [] };
}

const MOVE: Move = { shape: "fixe", center: { pan: 0.5, tilt: 0.5 }, size: { pan: 0.1, tilt: 0.1 }, every: { beats: 4 }, wings: false, reverse: false, fan: 0 };

/** The templates of a partial look: no colour technique, only gobo / optic channels, a dimmer, or a move. */
export type LookTemplate = "gobo" | "dimmer" | "move";

/** A partial look from a template (docs/specs/ui-dashboards.md): the technique « aucune », the move at the centre for a move. */
export function newPartialLook(canvas: string, template: LookTemplate, name = ""): LookDraft {
  const look = { ...newLook(canvas), name, technique: { kind: "aucune" } };
  return template === "move" ? { ...look, move: { ...MOVE, at: { path: { ...NEW_PATH, stops: [{ axes: { common: MOVE.center } }] } } } } : look;
}

function EveryInput({ value, onChange }: { value: Every; onChange: (v: Every) => void }) {
  const t = useT();
  const beats = "beats" in value;
  const n = beats ? value.beats : value.seconds;
  return (
    <span className="row">
      <input type="number" min={0.0625} step={beats ? 0.25 : 0.1} value={n} onChange={(e) => Number(e.target.value) > 0 && onChange(beats ? { beats: Number(e.target.value) } : { seconds: Number(e.target.value) })} />
      <select value={beats ? "beats" : "seconds"} onChange={(e) => onChange(e.target.value === "beats" ? { beats: n } : { seconds: n })}>
        <option value="beats">{t.beats}</option>
        <option value="seconds">{t.seconds}</option>
      </select>
    </span>
  );
}

const sameFade = (a: MoveFade | undefined, b: MoveFade | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && (("seconds" in a && "seconds" in b && a.seconds === b.seconds) || ("beats" in a && "beats" in b && a.beats === b.beats)));
/** A number with the interface's decimal mark (a comma in French). */
const decimal = (value: number, mark: string): string => String(value).replace(".", mark);
const fadeText = (value: MoveFade, beats: string, mark: string): string => ("seconds" in value ? `${decimal(value.seconds, mark)} s` : `${decimal(value.beats, mark)} ${beats.toLowerCase()}`);

type FadeParse = { value: MoveFade } | { error: string };

/** A look's override, or the show's default: automatic, fixed seconds, musical beats, or an explicit cut. */
export function MoveFadeInput({
  value,
  onChange,
  label,
  automatic = false,
  automaticValue,
  onInvalid,
  savedHint = false,
  errorSlot,
  pendingRef,
  typingRef,
}: {
  value: MoveFade | undefined;
  onChange: (value: MoveFade | undefined) => void;
  label: string;
  automatic?: boolean;
  automaticValue?: MoveFade;
  /** Told the field while its text is not a valid duration (null once it is): a form refuses to save meanwhile. */
  onInvalid?: (field: HTMLInputElement | null) => void;
  /** The value is saved as soon as it is committed (the show's setting): a refusal also says what stays saved. */
  savedHint?: boolean;
  /** Where the error goes, in the page's flow (its own line under a settings row); without it, under the field. */
  errorSlot?: HTMLElement | null;
  /**
   * Filled with what a Save should write now: a unit picked (or a number typed) and not committed yet goes with it,
   * never lost because the field was not left first; null while the text is not a valid duration (its error is shown).
   */
  pendingRef?: React.MutableRefObject<(() => { value: MoveFade | undefined } | null) | null>;
  /** Filled with whether something is typed or picked and not committed yet (a number, a unit): an editor asks before it is lost. */
  typingRef?: React.MutableRefObject<(() => boolean) | null>;
}): ReactElement {
  const t = useT();
  /** The text being typed; committed only whole, on blur or Enter, never keystroke by keystroke (« 45 » is not « 4 »). */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** A unit picked but not saved yet: like a typed number, it is committed on blur or Enter, never on the pick. */
  const [draftUnit, setDraftUnit] = useState<"seconds" | "beats" | null>(null);
  /** The value shown when the draft opened: one changed elsewhere since (another tab, a revert) replaces the draft. */
  const draftBase = useRef<MoveFade | undefined>(value);
  const field = useRef<HTMLInputElement | null>(null);
  const focused = useRef(false);
  /** A unit was just picked: the field takes the focus once rendered, its number selected, before any key that follows. */
  const focusField = useRef(false);
  const pointerChange = useRef(false);
  const onInvalidRef = useRef(onInvalid);
  onInvalidRef.current = onInvalid;
  const errorId = useId();
  const savedMode = value === undefined ? "auto" : ("seconds" in value && value.seconds === 0) || ("beats" in value && value.beats === 0) ? "cut" : "beats" in value ? "beats" : "seconds";
  const mode = draftUnit ?? savedMode;
  const n = value === undefined ? 1 : "beats" in value ? value.beats : value.seconds;
  useEffect(() => {
    // A value read back while the operator types never wipes the draft; once the field is left, the saved value shows.
    if (draft !== null && !focused.current && !sameFade(value, draftBase.current)) {
      setDraft(null);
      setDraftUnit(null);
      setError("");
      onInvalidRef.current?.(null);
    }
  }, [value, draft]);
  useEffect(() => () => onInvalidRef.current?.(null), []);
  useLayoutEffect(() => {
    if (!focusField.current || !field.current) return;
    focusField.current = false;
    field.current.focus();
    field.current.select();
  });
  const parse = (raw: string, unit: string = mode): FadeParse => {
    const text = raw.trim();
    if (!/^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(text)) return { error: t.moveFadeInvalid };
    const next = Number(text.replace(",", "."));
    if (!Number.isFinite(next)) return { error: t.moveFadeInvalid };
    if (next === 0) return { error: t.moveFadeUseCut };
    const seconds = unit === "seconds";
    if (next < (seconds ? 0.1 : 0.25)) return { error: seconds ? t.moveFadeMinSeconds : t.moveFadeMinBeats };
    if (next > (seconds ? 30 : 64)) return { error: seconds ? t.moveFadeMaxSeconds : t.moveFadeMaxBeats };
    return { value: seconds ? { seconds: next } : { beats: next } };
  };
  const select = (nextMode: string): void => {
    setError("");
    onInvalidRef.current?.(null);
    if (nextMode === "auto" || nextMode === "cut") {
      // Automatic and Cut have no number: saved at once.
      setDraft(null);
      setDraftUnit(null);
      onChange(nextMode === "auto" ? undefined : { seconds: 0 });
      return;
    }
    const unit = nextMode === "beats" ? "beats" : "seconds";
    // Another unit is a draft, not a save: 2.5 s never silently becomes 2.5 beats. The number waits in the field,
    // which takes the focus; blur or Enter commits it in the new unit, Escape gives the saved value back.
    if (draft === null) draftBase.current = value;
    const bounded = (min: number, max: number): number => Math.min(max, Math.max(min, n || 1));
    const number = draft ?? decimal(unit === "beats" ? bounded(0.25, 64) : bounded(0.1, 30), t.decimalMark);
    setDraftUnit(unit === savedMode ? null : unit);
    setDraft(number);
    onInvalidRef.current?.("error" in parse(number, unit) ? field.current : null);
    if (pointerChange.current) focusField.current = true;
  };
  const type = (raw: string): void => {
    if (draft === null) draftBase.current = value;
    setDraft(raw);
    setError(""); // judged when the field is left: « 0, » on the way to « 0,5 » is not an error
    onInvalidRef.current?.("error" in parse(raw) ? field.current : null);
  };
  /** Commit the whole text: a valid value is saved, an invalid one shows its error and is kept for correction. */
  const commit = (): void => {
    if (draft === null) return;
    const parsed = parse(draft);
    if ("error" in parsed) {
      setError(parsed.error);
      onInvalidRef.current?.(field.current);
      return;
    }
    setError("");
    onInvalidRef.current?.(null);
    setDraft(null);
    setDraftUnit(null);
    if (sameFade(parsed.value, value)) return;
    onChange(parsed.value);
  };
  if (typingRef)
    typingRef.current = () => {
      if (draftUnit !== null) return true;
      if (draft === null) return false;
      const parsed = parse(draft);
      return "error" in parsed || !sameFade(parsed.value, value);
    };
  if (pendingRef)
    pendingRef.current = () => {
      if (draft === null) return { value };
      const parsed = parse(draft);
      if ("error" in parsed) {
        setError(parsed.error);
        field.current?.focus();
        return null;
      }
      commit();
      return { value: parsed.value };
    };
  /** Escape gives the committed value back: the draft and its error go, nothing is saved. */
  const revert = (): void => {
    setDraft(null);
    setDraftUnit(null);
    setError("");
    onInvalidRef.current?.(null);
  };
  return (
    <span
      className="row move-fade-input"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commit(); }}
    >
      <select aria-label={label} value={mode} onChange={(event) => select(event.target.value)} onPointerDown={() => { pointerChange.current = true; }} onKeyDown={(event) => {
        pointerChange.current = false;
        // a unit picked with the keyboard leaves the focus here: Escape gives the committed unit back, as in the field
        if (event.key === "Escape" && (draft !== null || draftUnit !== null)) {
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopImmediatePropagation();
          revert();
        }
      }}>
        {automatic && <option value="auto">{t.moveFadeAuto.replace("{value}", () => (automaticValue ? fadeText(automaticValue, t.beats, t.decimalMark) : "…"))}</option>}
        <option value="seconds">{t.seconds}</option>
        <option value="beats">{t.beats}</option>
        <option value="cut">{t.moveFadeCut}</option>
      </select>
      {(mode === "seconds" || mode === "beats") && (
        <>
          <input
            ref={field}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            aria-label={`${label} · ${mode === "beats" ? t.beats : t.seconds}`}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorId : undefined}
            value={draft ?? decimal(n, t.decimalMark)}
            onFocus={() => {
              focused.current = true;
            }}
            onChange={(event) => type(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && draft !== null) {
                // the draft only: a dialog or panel behind keeps its own Escape for the next press
                event.preventDefault();
                event.stopPropagation();
                event.nativeEvent.stopImmediatePropagation();
                revert();
                return;
              }
              if (event.key !== "Enter") return;
              event.preventDefault();
              commit();
            }}
            onBlur={() => {
              focused.current = false;
            }}
          />
          {error &&
            ((message) => (errorSlot ? createPortal(message, errorSlot) : message))(
              <small id={errorId} className="move-fade-error error">
                {savedHint && value !== undefined ? `${error} — ${t.moveFadeKept.replace("{value}", () => fadeText(value, t.beats, t.decimalMark))}` : error}
              </small>,
            )}
        </>
      )}
    </span>
  );
}

/**
 * Which of the look's moving heads a named position covers (T32, lot 7): all, some (the others are left to the layer
 * below), none; a point is aimed at by every head (those that cannot reach it named); a look that moves no head says
 * so. Said in words, by name, live as the look's heads change.
 */
function PositionCoverage({ position, moved, unreachable = [], heads }: { position: PositionRow | undefined; moved: string[] | undefined; unreachable?: { fixture: string; error: string }[]; heads: Named[] }): ReactElement | null {
  const t = useT();
  const w = t.positions;
  if (!position || !moved) return null;
  const nameOf = (id: string) => heads.find((h) => h.id === id)?.name ?? id;
  // nothing to place: the look itself moves no head (its group empty or unknown), whatever the position covers
  if (!moved.length)
    return (
      <p className="warning position-coverage" data-testid="position-coverage" role="status">
        {w.lookNoHeads}
      </p>
    );
  if (position.kind === "point")
    return (
      <p className={unreachable.length ? "warning position-coverage" : "hint position-coverage"} data-testid="position-coverage" role="status">
        {w.coverPoint}
        {unreachable.length > 0 && (
          <>
            {" "}
            {w.pointUnreachable.replace("{names}", () => unreachable.map((u) => `${nameOf(u.fixture)} (${u.error})`).join(", "))}
          </>
        )}
      </p>
    );
  const covered = moved.filter((h) => Object.hasOwn(position.values, h));
  const left = moved.filter((h) => !covered.includes(h));
  const first = !covered.length
    ? w.coverNone
    : !left.length
      ? covered.length === 1
        ? w.coverOne
        : w.coverAll.replace("{n}", String(covered.length))
      : w.coverSome
          .replace("{n}", String(covered.length))
          .replace("{m}", String(moved.length))
          .replace("{names}", () => covered.map(nameOf).join(", "));
  return (
    <p className={covered.length ? "hint position-coverage" : "warning position-coverage"} data-testid="position-coverage" role="status">
      {first}
      {left.length > 0 && covered.length > 0 && (
        <>
          {" "}
          {w.uncovered.replace("{names}", () => left.map(nameOf).join(", "))}
        </>
      )}
    </p>
  );
}

/** The weights typed in their field (« 1, 1, 4 »): undefined unless every one is a number of at least 0. */
const readWeights = (text: string): number[] | undefined => {
  const w = text.split(/[,; ]+/).filter(Boolean).map(Number);
  return w.length && w.every((x) => x >= 0) ? w : undefined;
};

export function LookEditor({ initial, existing, folders, onClose, movementShortcut = false, template }: { initial: LookDraft; existing: string[]; folders?: string[]; onClose: (saved?: string) => void; movementShortcut?: boolean; template?: LookTemplate }): ReactElement {
  const t = useT();
  const signal = useUnmountSignal();
  const [look, setLook] = useState<LookDraft>(initial);
  const subLookSection = useRef<HTMLDetailsElement>(null);
  const chainSection = useRef<HTMLDetailsElement>(null);
  const [movementChild, setMovementChild] = useState<LookDraft | null>(null);
  /**
   * The movement looks created from « Nouveau look de mouvement » since the last save (D10): the child editor saves its
   * look at once, but the link is only part of this draft. Discarding the draft (including after a version restore), or saving without the link,
   * deletes unlinked children. Failed deletions stay pending for the next attempt.
   */
  const madeChildren = useRef<string[]>([]);
  const deletingChildren = useRef(new Map<string, Promise<void>>());
  const dropChildren = async (keep: readonly string[] = []): Promise<void> => {
    madeChildren.current = madeChildren.current.filter((childId) => !keep.includes(childId));
    const results = await Promise.allSettled(madeChildren.current.map((childId) => {
      const pending = deletingChildren.current.get(childId);
      if (pending) return pending;
      const deletion = cmd("look.delete", { id: childId }).then(() => {
        madeChildren.current = madeChildren.current.filter((made) => made !== childId);
      }).finally(() => deletingChildren.current.delete(childId));
      deletingChildren.current.set(childId, deletion);
      return deletion;
    }));
    const failed = results.filter((result) => result.status === "rejected");
    if (failed.length) throw new Error(failed.map(({ reason }) => reason instanceof Error ? reason.message : String(reason)).join(" · "));
  };
  /** A deletion refused is said; closing again tries once more, then leaves anyway, the movement look staying in the Show. */
  const closeRefused = useRef(false);
  /** The draft given up when that deletion was refused: closing it again, unchanged, asks nothing more. */
  const refusedDraft = useRef<LookDraft | undefined>(undefined);
  /** A version of the look was restored: this draft is out of date, saving it would write over the restoration. */
  const [restored, setRestored] = useState(false);
  // a look saved meanwhile (a save with warnings keeps the editor open) is said to the caller: the parent of a movement
  // look links it, it is no orphan
  /** The id saved last, read when closing (a way out that waited for the save runs after it, before a new render). */
  const savedIdNow = useRef<string | undefined>(undefined);
  const closeDraft = (): Promise<void> =>
    dropChildren().then(() => onClose(savedIdNow.current), (e: Error) => {
      if (closeRefused.current) return onClose(savedIdNow.current);
      closeRefused.current = true;
      refusedDraft.current = look;
      setError(`${e.message} · ${t.partial.childKept}`);
    });
  /**
   * The look as it was opened, or as last saved (a save with warnings keeps the editor open): « Fermer », back and
   * Escape ask before a draft that differs from it is given up. The canvas the editor picks by itself for a new look
   * goes into it too: that is no change of the operator's. The visualizer and the sections opened are not the look.
   * Nothing is asked once a version was restored (the draft is out of date) nor after « Abandonner » was answered and
   * the movement look's deletion refused, while the draft is the one given up (closing again leaves). Tags or weights
   * typed and not yet committed (their field still has the focus), a glide being typed and a sub-look number that does
   * not read are a change; typed tags are read as their blur would read them (« rouge, » is « rouge »).
   */
  const baseline = useRef<LookDraft>(initial);
  const adaptCanvas = (picked: string): void => {
    baseline.current = { ...baseline.current, canvas: picked };
    setLook((l) => ({ ...l, canvas: picked }));
  };
  const weightsField = useRef<HTMLInputElement>(null);
  const fadeTyping = useRef<(() => boolean) | null>(null);
  const typedPending = (): boolean =>
    (tagsText !== null && !sameDraft(withoutFolderTag(tagsTyped(knowledge, splitList(tagsText), look.tags)), withoutFolderTag(look.tags))) ||
    (weightsField.current !== null && !sameDraft(readWeights(weightsField.current.value), look.timing.weights)) ||
    fadeTyping.current?.() === true ||
    Boolean(subLookSection.current?.querySelector("input:invalid") ?? chainSection.current?.querySelector("input:invalid"));
  const { requestClose, saving, track } = useDraftGuard({
    changed: () => !restored && !(refusedDraft.current && sameDraft(look, refusedDraft.current)) && (typedPending() || !sameDraft(look, baseline.current)),
    message: t.draftGuard.look,
    close: closeDraft,
  });
  const isNew = !look.id;
  const [kinds, setKinds] = useState<{ kind: string; schema: JsonSchema }[]>([]);
  const [canvases, setCanvases] = useState<CanvasNamed[]>([]);
  const [palettes, setPalettes] = useState<Named[]>([]);
  const [groups, setGroups] = useState<Named[]>([]);
  const [fixtures, setFixtures] = useState<Named[]>([]);
  /** The fixtures' channels (venue.fixture.channels): the raw channels grid and what a partial look is made of. */
  const [fixtureChannels, setFixtureChannels] = useState<FixtureChannels[]>([]);
  /** The groups as listed (members, exclusive), and the looks (brief): a partial look in an exclusive group releases the colour looks of that group. */
  const [groupRows, setGroupRows] = useState<{ id: string; name: string; exclusive?: boolean; members?: { looks: string[] } }[]>([]);
  const [looksBrief, setLooksBrief] = useState<{ id: string; technique: { kind: string } }[]>([]);
  const [moveStart, setMoveStart] = useState<"center" | "current">("center");
  const moveStartRequest = useRef(0);
  const [moveStartNote, setMoveStartNote] = useState("");
  /** The heads' positions are being read for « Position actuelle »: saving now would keep the start chosen before. */
  const [readingStart, setReadingStart] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  /** The live preview's own error: kept apart so a preview that succeeds never wipes a refused save. */
  const [previewError, setPreviewError] = useState("");
  /** The error line, brought into view when it appears: the editor is long, and a refused save must not look silent. */
  const errorEl = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const el = errorEl.current;
    if (!el || !((error && error !== t.subLooks.invalid && error !== t.chain.invalid) || previewError)) return;
    // in the footer stuck to the bottom of the window the error is in view already: scrolling would jump the whole window
    if (el.closest(".editor-actions") && getComputedStyle(el.closest(".editor-actions")!).position === "sticky") return;
    el.scrollIntoView({ block: "nearest" });
  }, [error, previewError, t.subLooks.invalid, t.chain.invalid]);
  /** The folder as typed: the tags get it at once, but it is read back normalised only by the server (typing « Mon dossier » or « A/B » must keep its space or slash). */
  const [folderText, setFolderText] = useState(() => folderOf(initial.tags) ?? "");
  /** The installed moving heads, by name: whether a move makes sense, and the coverage of a named position said by name. */
  const [heads, setHeads] = useState<Named[]>([]);
  const hasHeads = heads.length > 0;
  /** The show's 3D targets (T24): the « Cible » centre of the shape picks one. */
  const { targets, loaded: targetsLoaded } = useTargets();
  /** The show's named positions (T32): the « Position nommée » centre of the shape picks one. */
  const { positions, loaded: positionsLoaded } = usePositions();
  /**
   * The centre of the shape: its pan/tilt, a target or a named position — « Cible » or « Position nommée » chosen
   * before one is picked (none is written until then).
   */
  const [aim, setAim] = useState<"center" | "target" | "position" | "zone" | "path" | "axes">(() =>
    initial.move?.at?.target ? "target" : initial.move?.at?.position ? "position" : initial.move?.at?.zone ? "zone" : initial.move?.at?.path ? (initial.move.at.path.stops.every((stop) => stop.axes) ? "axes" : "path") : "center",
  );
  /** The venue's zones (T28): the « Zone » buttons, the stops of a path and its plan. */
  const [zones, setZones] = useState<PathZone[]>([]);
  const [zonesLoaded, setZonesLoaded] = useState(false);
  /** The zone buttons, where a Save refused for want of a zone takes the focus; the path's stops for want of a stop. */
  const zonePicker = useRef<HTMLDivElement | null>(null);
  const pathPicker = useRef<HTMLDivElement | null>(null);
  /** The path being edited, kept while another centre is tried (back to « Parcours », it comes back). */
  const lastPath = useRef<PathDraft | undefined>(initial.move?.at?.path);
  const usingPath = aim === "path" || aim === "axes";
  const lastZone = useRef(initial.move?.at?.zone);
  /** What look.put said about a saved path (T28): shown before closing, the operator closes. */
  const [savedWarnings, setSavedWarnings] = useState<string[] | null>(null);
  /** The id a look.put stored this look under (T28 review B1): a new look saved with warnings keeps it for later saves. */
  const [savedId, setSavedId] = useState<string | null>(null);
  const savedClose = useRef<HTMLButtonElement | null>(null);
  // the notice takes the focus once it is shown (after each save that brought warnings), never before it is rendered
  useEffect(() => {
    if (savedWarnings) savedClose.current?.focus();
  }, [savedWarnings]);
  const aimOnTarget = aim === "target";
  /** The position list, where a Save refused for want of a position takes the focus. */
  const positionPicker = useRef<HTMLDivElement | null>(null);
  /** The target last picked: back to « Position » and then « Cible » again, it is picked again. */
  const lastTarget = useRef(initial.move?.at?.target);
  /** The target list, where a Save refused for want of a target takes the focus. */
  const targetPicker = useRef<HTMLDivElement | null>(null);
  const aimId = useId();
  const startName = useId();
  const dimmerAloneName = useId();
  const autoWhiteHelpId = useId();
  const aimAtTarget = (): void => {
    setAim("target");
    if (look.move?.at?.target) return;
    // the last one picked, else the only one there is
    const again = lastTarget.current && targets.some((x) => x.id === lastTarget.current) ? lastTarget.current : targets.length === 1 ? targets[0]!.id : undefined;
    setMove({ at: again ? { target: again } : undefined });
  };
  /** The position last picked: back to another centre and then « Position nommée » again, it is picked again. */
  const lastPosition = useRef(initial.move?.at?.position);
  const aimAtPosition = (): void => {
    setAim("position");
    if (look.move?.at?.position) return;
    const again = lastPosition.current && positions.some((x) => x.id === lastPosition.current) ? lastPosition.current : positions.length === 1 ? positions[0]!.id : undefined;
    setMove({ at: again ? { position: again } : undefined });
  };
  const aimAtZone = (): void => {
    setAim("zone");
    if (look.move?.at?.zone) return;
    const aiming = zones.filter((z) => z.aim);
    const again = lastZone.current && aiming.some((z) => z.id === lastZone.current) ? lastZone.current : aiming.length === 1 ? aiming[0]!.id : undefined;
    setMove({ at: again ? { zone: again } : undefined });
  };
  /** The shape the move had before « Parcours » set it to « fixe » (review 2): given back when another base is chosen. */
  const shapeBeforePath = useRef<string | undefined>(undefined);
  const aimAlongPath = (mode: "path" | "axes"): void => {
    if (aim === mode) return;
    setAim(mode);
    if (look.move && look.move.shape !== "fixe") shapeBeforePath.current = look.move.shape;
    const previous = look.move?.at?.path ?? lastPath.current ?? NEW_PATH;
    const nextPath = mode === "axes" && !previous.stops.length
      ? { ...previous, stops: [{ axes: { common: look.move?.center ?? MOVE.center } }] }
      : previous;
    lastPath.current = nextPath;
    setMove({ shape: "fixe", at: { path: nextPath } });
  };
  /** Return the previous shape when leaving both path-based modes. */
  const leavingPath = (choose: () => void) => (): void => {
    if (usingPath && shapeBeforePath.current !== undefined) {
      setMove({ shape: shapeBeforePath.current });
      shapeBeforePath.current = undefined;
    }
    choose();
  };
  const setPath = (nextPath: PathDraft): void => {
    lastPath.current = nextPath;
    setMove({ at: { path: nextPath } });
    if (nextPath.stops.length) setError((e) => (e === t.paths.pickFirst ? "" : e));
  };
  const [showMoveFade, setShowMoveFade] = useState<MoveFade | undefined>(undefined);
  /** The glide field while its text is not a valid duration: Save waits for it. */
  const invalidFade = useRef<HTMLInputElement | null>(null);
  // the intentions, to show an ambiance: tag by its label (T15b)
  const [knowledge, setKnowledge] = useState<KnowledgeIntentions | null>(null);
  useEffect(() => void cmd<KnowledgeIntentions>("knowledge.get").then(setKnowledge).catch(() => undefined), []);
  /** The tags as typed, while the field has the focus (null: shown from the look, by label). */
  const [tagsText, setTagsText] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(template === "gobo" || template === "dimmer");
  const tempo = useTopic<{ bpm: number } | null>("light:tempo", null);

  useEffect(() => {
    void cmd<{ kind: string; schema: JsonSchema }[]>("look.techniques").then(setKinds);
    void cmd<CanvasNamed[]>("venue.canvas.list").then(setCanvases);
    void cmd<Named[]>("palette.list").then(setPalettes);
    void cmd<(Named & { exclusive?: boolean; members?: { looks: string[] } })[]>("group.list").then((rows) => (setGroups(rows), setGroupRows(rows)));
    void cmd<Named[]>("venue.fixture.list").then(setFixtures).catch(() => undefined);
    void cmd<FixtureChannels[]>("venue.fixture.channels").then(setFixtureChannels).catch(() => undefined);
    void cmd<{ id: string; technique: { kind: string } }[]>("look.list").then(setLooksBrief).catch(() => undefined);
    void cmd<Named[]>("position.list").then((h) => setHeads(h.map((x) => ({ id: x.id, name: x.name }))));
    void cmd<{ moveFade: MoveFade }>("show.settings").then((settings) => setShowMoveFade(settings.moveFade)).catch(() => undefined);
    void cmd<PathZone[]>("stage.zone.list")
      .then((list) => (rememberZones(list), setZones(list)))
      .catch(() => undefined)
      .finally(() => setZonesLoaded(true));
  }, []);

  // once saved (a new look whose warnings keep the editor open), its id is the one saved: saved again, it is updated,
  // never saved a second time under « nom-2 »
  const id = savedId ?? (isNew ? uniqueId(slug(look.name, "look"), existing) : look.id);
  const canvas = canvases.find((c) => c.id === look.canvas);
  // the fixtures of the canvas that have a light channel (a dimmer, a colour, a shutter): those a colour choice can turn off
  const onCanvas = useMemo(() => (canvas ? canvasFixtures(canvas.cells, canvas.render, fixtureChannels) : undefined), [canvas, fixtureChannels]);
  /** Those « Éteint » cannot turn off (no dimmer, colour or closed shutter): the choice is disabled there. */
  const cannotTurnOff = useMemo(() => new Set(fixtureChannels.filter((f) => f.turnsOff === false).map((f) => f.id)), [fixtureChannels]);
  const fixtureNames = useMemo(() => new Map(fixtures.map((f) => [f.id, f.name])), [fixtures]);
  // the colour choices go with a colour technique only, on the fixtures of the canvas chosen (another canvas drops the others)
  const draft = useMemo(() => {
    const fixtureColour = look.technique.kind === "aucune" ? undefined : keptChoices(look.fixtureColour, onCanvas);
    const { fixtureColour: _choices, ...rest } = look;
    return { ...rest, id: id || "look", ...(fixtureColour ? { fixtureColour } : {}) };
  }, [look, id, onCanvas]);
  /** Per cell, the choice every fixture it drives shares (« off », « others »): the preview marks it. */
  const choiceMarks = useMemo(() => (draft.fixtureColour && canvas ? cellChoices(draft, cellTargets(canvas.cells, canvas.render)) : []), [draft, canvas]);
  const movementGroup = look.move?.group;
  const [groupHeads, setGroupHeads] = useState<{ group: string; heads: Named[] }>();
  useEffect(() => {
    if (!usingPath || !movementGroup) return;
    let current = true;
    void cmd<Named[]>("position.list", { group: movementGroup }).then(
      (selected) => { if (current) setGroupHeads({ group: movementGroup, heads: selected }); },
      () => { if (current) setGroupHeads({ group: movementGroup, heads: [] }); },
    );
    return () => { current = false; };
  }, [usingPath, movementGroup]);
  const assignedHeads = movementGroup
    ? (groupHeads?.group === movementGroup ? groupHeads.heads : [])
    : heads.filter((head) => canvas?.render?.some((range) => range.targets.some((target) => target.fixture === head.id)));
  const cells = canvas?.cells ?? 8;
  /** The movement and its heads as last rendered, for what is answered after a wait (`chooseMoveStart`). */
  const latestMove = useRef({ path: look.move?.at?.path, heads: assignedHeads });
  latestMove.current = { path: look.move?.at?.path, heads: assignedHeads };
  // a template opens its own section (the channels, or the movement) once the editor is up, and a move starts on a canvas that has lyres
  useEffect(() => {
    if (!template) return;
    const section = template === "move" ? movementSection.current : channelsSection.current;
    const raf = window.requestAnimationFrame(() => (section?.scrollIntoView({ block: "start" }), section?.focus({ preventScroll: true })));
    return () => window.cancelAnimationFrame(raf);
  }, [template]);
  const movingCanvas = template === "move" && !movementGroup && canvases.length > 0 && heads.length > 0 && !canvas?.render?.some((r) => r.targets.some((x) => heads.some((h) => h.id === x.fixture)))
    ? canvases.find((c) => c.render?.some((r) => r.targets.some((x) => heads.some((h) => h.id === x.fixture))))
    : undefined;
  useEffect(() => {
    if (movingCanvas && isNew && !look.id) adaptCanvas(movingCanvas.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the canvases and the heads are read
  }, [movingCanvas?.id]);
  // « Gobo » and « Gradateur seul » sit on the canvas that drives the ticked fixtures: the preview reads its cells
  const ticked = (look.channels?.targets ?? []).map((x) => x.fixture).filter((f, i, all) => all.indexOf(f) === i);
  const [canvasPicked, setCanvasPicked] = useState(false); // the user chose it: no more adapting
  const partialCanvas = (template === "gobo" || template === "dimmer") && isNew && !canvasPicked ? canvasCovering(canvases, ticked, look.canvas) : look.canvas;
  useEffect(() => {
    if (partialCanvas !== look.canvas) adaptCanvas(partialCanvas);
  }, [partialCanvas, look.canvas]);
  /** « Déplacement seul »: the first stop at the centre, or where each head of the look is now (position.list, read again at the choice). */
  const chooseMoveStart = async (mode: "center" | "current"): Promise<void> => {
    const request = ++moveStartRequest.current;
    const asked = look.move?.at?.path;
    setMoveStartNote("");
    setMoveStart(mode); // at once: the positions are read next, and the choice falls back to the centre when none is known
    setReadingStart(mode === "current");
    // the editor stays usable while the positions are read: what is built below is built on the movement as it is then
    let from = asked ?? NEW_PATH;
    if (mode === "current") {
      const now = await cmd<{ id: string; sent?: { pan: number; tilt: number } | null }[]>("position.list").catch(() => []);
      if (request !== moveStartRequest.current) return;
      setReadingStart(false);
      const latest = latestMove.current.path;
      // the movement taken away meanwhile is not put back
      if (asked && !latest) {
        setMoveStart("center");
        return;
      }
      from = latest ?? NEW_PATH;
      const known = Object.fromEntries(latestMove.current.heads.flatMap((h) => { const at = now.find((x) => x.id === h.id)?.sent; return at ? [[h.id, { pan: at.pan, tilt: at.tilt }] as const] : []; }));
      if (!Object.keys(known).length) {
        setMoveStartNote(t.partial.moveStartNone);
        mode = "center";
      } else {
        setPath({ ...from, stops: [{ axes: { common: MOVE.center, fixtures: known } }, ...addedMeanwhile(from, asked)] });
        return;
      }
    }
    setMoveStart("center");
    setPath({ ...from, stops: [{ axes: { common: MOVE.center } }, ...addedMeanwhile(from, asked)] });
  };
  /** The stops added or changed after the first one while the choice waited for the heads: kept, not overwritten. */
  const addedMeanwhile = (now: PathDraft, asked: PathDraft | undefined) => (!asked || now.stops === asked.stops ? [] : now.stops.slice(1));
  /** The partial look’s light channels and the colour looks an exclusive group would release. */
  const partial = fixtureChannels.length || !look.channels ? partialSummary(look, rawClassOfTarget(fixtureChannels)) : undefined;
  const releasing = partial && look.id
    ? groupRows.flatMap((g) => {
        const peers = g.exclusive && g.members?.looks.includes(look.id) ? g.members.looks.filter((other) => other !== look.id && looksBrief.some((b) => b.id === other && b.technique.kind !== "aucune")) : [];
        return peers.length ? [{ name: g.name, peers: peers.length }] : [];
      })
    : [];
  const blocks = useMemo(() => canvasBlocks(cells, canvas?.render ?? [], fixtures), [cells, canvas, fixtures]);
  // the cells as the stage shows them (from jardin to cour), or as the canvas numbers them
  const [byStage, setByStage] = useState(false);
  const shown = useMemo(() => {
    if (!byStage) return { order: Array.from({ length: cells }, (_, k) => k), blocks };
    return stageOrder(blocks, new Map(fixtures.filter((f) => f.position).map((f) => [f.id, f.position!.x])));
  }, [byStage, blocks, cells, fixtures]);
  const starts = useMemo(() => new Set(shown.blocks.filter((b) => b.from > 0).map((b) => b.from)), [shown]);
  const [onStage, setOnStage] = useState(false);
  const frozen = useFrozenPreview(preview, look.timing, tempo?.bpm ?? 120);
  const frame = usePreviewFrame(preview, look.timing, tempo?.bpm ?? 120, frozen);
  // one grid for the strip, the names and the steps: the number, a column per cell, duplicate and delete
  const grid = { "--step-columns": `var(--step-index-width, 2em) repeat(${cells}, minmax(0.4em, 1.6em)) 2.2em 2.2em` } as CSSProperties;

  // Server-side preview, debounced: the same generator as the show.
  useEffect(() => {
    if (!look.canvas) return;
    const timer = window.setTimeout(() => {
      // a path without its first stop yet is no look the server can read: no preview until one is added
      if (!playablePath(draft.move?.at?.path)) return;
      void cmd<Preview>("look.preview", { look: draft })
        .then((p) => (setPreview(p), setPreviewError("")))
        .catch((e: Error) => setPreviewError(e.message));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [draft, look.canvas]);

  const schema = kinds.find((k) => k.kind === look.technique.kind)?.schema;
  const set = (patch: Partial<LookDraft>) => setLook((l) => ({ ...l, ...patch }));
  const setTiming = (patch: Partial<LookDraft["timing"]>) => setLook((l) => ({ ...l, timing: { ...l.timing, ...patch } }));
  const setMove = (patch: Partial<Move>) => setLook((l) => ({ ...l, move: { ...(l.move ?? MOVE), ...patch } }));
  const colorSteps = look.technique.kind === "pas" ? (look.technique.steps as string[][] | undefined) ?? [[]] : undefined;
  const path = look.move?.at?.path;
  const syncedMove = path?.syncColorSteps === true;
  const syncedRaw = look.channels?.syncColorSteps === true;
  const synced = syncedMove || syncedRaw;
  const [selectedStepIndex, setSelectedStep] = useState(0);
  const selectedStep = Math.min(selectedStepIndex, (colorSteps?.length ?? 1) - 1);
  const movementSection = useRef<HTMLHeadingElement>(null);
  const channelsSection = useRef<HTMLHeadingElement>(null);
  const [weightsRevision, setWeightsRevision] = useState(0);
  const editColorSteps = (steps: string[][], edit?: StepEdit): void => {
    const patch: Partial<LookDraft> = { technique: { ...look.technique, steps } };
    if (edit) setSelectedStep(edit.selected);
    if (edit && synced) {
      const { sources } = edit;
      if (syncedMove && look.move && path) {
        const aligned = { ...path, stops: sources.map((source) => path.stops[source ?? path.stops.length - 1]!) };
        lastPath.current = aligned;
        patch.move = { ...look.move, at: { path: aligned } };
      }
      const channels = look.channels;
      if (syncedRaw && channels) {
        patch.channels = { ...channels, steps: sources.map((source) => channels.steps[source ?? channels.steps.length - 1]!.slice()) };
      }
      const weights = look.timing.weights;
      if (weights && weights.length === colorSteps?.length) {
        patch.timing = { ...look.timing, weights: sources.map((source) => source === null ? 1 : weights[source] ?? 1) };
        setWeightsRevision((revision) => revision + 1);
      }
    }
    set(patch);
  };
  const togglePathSync = (enabled: boolean): void => {
    if (!path || !colorSteps) return;
    if (!enabled) {
      setPath({ ...path, syncColorSteps: undefined });
      return;
    }
    if (path.stops.length > colorSteps.length || colorSteps.length > PATH_STOP_LIMIT) return;
    const last = path.stops[path.stops.length - 1] ?? { axes: { common: look.move?.center ?? MOVE.center } };
    const stops = Array.from({ length: colorSteps.length }, (_, index) => path.stops[index] ?? last);
    setPath({ ...path, syncColorSteps: true, stops });
  };
  const changeKind = (kind: string) => {
    const s = kinds.find((k) => k.kind === kind)?.schema;
    if (s) set({ technique: defaultsFor(s, look.technique, cells) as LookDraft["technique"] });
  };

  /** The base of the move, in the order of its radio buttons. */
  const AIM_CHOICES: { mode: typeof aim; icon: string; label: string; choose: () => void }[] = [
    { mode: "center", icon: "", label: t.targets.aimCenter, choose: leavingPath(() => (setAim("center"), setMove({ at: undefined }))) },
    { mode: "target", icon: "◎", label: t.targets.aimTarget, choose: leavingPath(aimAtTarget) },
    { mode: "position", icon: "⌖", label: t.positions.aimPosition, choose: leavingPath(aimAtPosition) },
    { mode: "axes", icon: "", label: t.paths.aimAxes, choose: () => aimAlongPath("axes") },
    { mode: "zone", icon: "▣", label: t.paths.aimZone, choose: leavingPath(aimAtZone) },
    { mode: "path", icon: "⤳", label: t.paths.aimPath, choose: () => aimAlongPath("path") },
  ];

  const save = async (andPlay = false) => {
    if (restored || readingStart) return;
    if (!look.name.trim()) return setError(t.nameRequired);
    // a number that does not read in a folded section is never saved as the value before it
    for (const [section, message] of [[subLookSection.current, t.subLooks.invalid], [chainSection.current, t.chain.invalid]] as const) {
      const field = section?.querySelector<HTMLInputElement>("input:invalid");
      if (!section || !field) continue;
      section.open = true;
      setError(message);
      field.focus();
      field.reportValidity();
      return;
    }
    const fadeField = invalidFade.current;
    if (fadeField?.isConnected) {
      // A glide being corrected is never saved as another value: say it and take the operator back to it.
      setError(t.moveFadeFix);
      fadeField.focus();
      return;
    }
    if (look.move && look.move.enabled !== false && aimOnTarget && !look.move.at?.target) {
      // « Cible » without a target would save the pan/tilt centre instead: say it and take the operator to the list
      setError(t.targets.pickFirst);
      targetPicker.current?.querySelector<HTMLElement>('input[type="search"], button')?.focus();
      return;
    }
    if (look.move && look.move.enabled !== false && aim === "zone" && !look.move.at?.zone) {
      setError(t.paths.zonePickFirst);
      zonePicker.current?.querySelector<HTMLElement>('input[type="search"], button')?.focus();
      return;
    }
    if (look.move && usingPath && look.move.at?.path && allWeightsZero(look.move.at.path)) {
      // weighted with every weight at 0: refused by the server; the path editor already says it (its alert), the focus there
      pathPicker.current?.querySelector<HTMLElement>(".path-stop-weight")?.focus();
      return;
    }
    if (look.move && look.move.enabled !== false && usingPath && !look.move.at?.path?.stops.length) {
      setError(t.paths.pickFirst);
      pathPicker.current?.querySelector<HTMLElement>('input[type="search"], button')?.focus();
      return;
    }
    if (look.move && look.move.enabled !== false && aim === "position" && !look.move.at?.position) {
      // « Position nommée » without a position would save the pan/tilt centre instead: said, the focus on the list
      setError(t.positions.pickFirst);
      positionPicker.current?.querySelector<HTMLElement>('input[type="search"], button')?.focus();
      return;
    }
    try {
      const saved = await cmd<{ warnings?: string[] }>("look.put", { look: draft });
      baseline.current = look;
      savedIdNow.current = draft.id;
      setSavedId(draft.id);
      await dropChildren((draft.subLooks ?? []).map((link) => link.look));
      const played = andPlay ? launchMessages(await cmd<LookLaunch>("look.go", { id: draft.id }), t.subLooks) : [];
      // a path said ahead (T28): stops out of reach, a speed rule, a no-aim zone crossed — read before the editor closes
      if (saved?.warnings?.length || played.length) {
        setSavedWarnings((saved?.warnings ?? []).concat(played));
        return;
      }
      onClose(draft.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** The draft becomes a new look: the id a save stored it under stays the original's, as do the warnings that save said. */
  const duplicate = (): void => {
    setSavedId(null);
    setSavedWarnings(null);
    setLook({ ...look, id: "", name: `${look.name} (${t.copySuffix})` });
  };

  return (
    <section className="look-editor" style={grid}>
      <h2>{isNew ? t.newLook : `${t.editLook} · ${initial.name}`}</h2>
      {template && (
        <div className="partial-banner">
          <p className="hint"><span className="look-kind-pill">{t.partial.badge[template === "gobo" ? "gobo" : template === "dimmer" ? "dimmer" : "move"]}</span> {t.partial.templateHelp[template]}</p>
          {template === "move" && (
            <fieldset className="move-start">
              <legend>{t.partial.moveStart}</legend>
              <label className="inline"><input type="radio" name={`${startName}`} checked={moveStart === "center"} onChange={() => void chooseMoveStart("center")} /> {t.partial.moveStartCenter}</label>
              <label className="inline"><input type="radio" name={`${startName}`} checked={moveStart === "current"} onChange={() => void chooseMoveStart("current")} /> {t.partial.moveStartCurrent}</label>
              {moveStartNote && <small className="hint" role="status">{moveStartNote}</small>}
            </fieldset>
          )}
        </div>
      )}
      {/* also on any look where « dark » is chosen (a colour technique, other channels): the option stays visible while it acts */}
      {(partial?.dimmerWithoutColour || look.dimmerAlone === "dark") && (
        <fieldset className="dimmer-alone">
          <legend>{t.partial.dimmerAlone}</legend>
          <label className="inline"><input type="radio" name={dimmerAloneName} checked={look.dimmerAlone !== "dark"} onChange={() => set({ dimmerAlone: undefined })} /> {t.partial.dimmerAloneWhite}</label>
          <label className="inline"><input type="radio" name={dimmerAloneName} checked={look.dimmerAlone === "dark"} onChange={() => set({ dimmerAlone: "dark" })} /> {t.partial.dimmerAloneDark}</label>
          {/* after the radios: showing or hiding it never moves them under the finger */}
          {look.dimmerAlone !== "dark" && <p className="dimmer-alone-warning" role="status"><span aria-hidden="true">⚠ </span>{t.partial.dimmerWhite}</p>}
        </fieldset>
      )}
      {(partial && !partial.lights) || releasing.length > 0 ? (
        <div className="partial-warnings" role="status" aria-label={t.partial.warnings}>
          {partial && !partial.lights && <p><span aria-hidden="true">⚠ </span>{t.partial.noLight}</p>}
          {releasing.map((g) => <p key={g.name}><span aria-hidden="true">⚠ </span>{t.partial.exclusive.replace("{group}", () => g.name).replace("{n}", String(g.peers))}</p>)}
        </div>
      ) : null}
      {!movementShortcut && <SubLookEditor id={draft.id} links={look.subLooks ?? []} bpm={tempo?.bpm ?? 120} section={subLookSection} onChange={(links) => set({ subLooks: links.length ? links : undefined })} onNewMovement={() => setMovementChild(newPartialLook(look.canvas, "move"))} />}
      {!movementShortcut && <ChainEditor id={draft.id} section={chainSection} then={look.then} move={look.move && look.move.enabled !== false ? look.move : undefined} stepCount={preview?.steps.length ?? 1} timing={look.timing} bpm={tempo?.bpm ?? 120} onChange={(then) => set({ then })} />}
      {preview && (
        <div className="cells-view">
          <div className="row cells-tools">
            <label className="inline" title={t.stageOrderHelp}>
              <input type="checkbox" checked={byStage} onChange={(e) => setByStage(e.target.checked)} /> {t.stageOrder}
            </label>
            <button className={onStage ? "toggle on" : "toggle"} aria-pressed={onStage} title={t.previewOnStageHelp} onClick={() => setOnStage(!onStage)}>
              {t.previewOnStage}
            </button>
          </div>
          {preview.topology !== "grid" && <BlockNames blocks={shown.blocks} />}
          <LookPreview preview={preview} frame={frame} label={t.preview} order={shown.order} starts={starts} marks={choiceMarks} />
          {choiceMarks.some(Boolean) && (
            <p className="fixture-colour-legend hint" role="group" aria-label={t.fixtureColour.legend}>
              {choiceMarks.includes("off") && <span><span className="legend-cell choice-off" aria-hidden="true" /> {t.fixtureColour.legendOff}</span>}
              {choiceMarks.includes("others") && <span><span className="legend-cell cell free" aria-hidden="true" /> {t.fixtureColour.legendOthers}</span>}
            </p>
          )}
          {look.subLooks?.length ? <p className="hint">{t.subLooks.preview.replace("{n}", String(look.subLooks.length))}</p> : null}
          {frozen && <p className="peek-frozen" role="status">{t.previewFrozen}</p>}
          {onStage && <LookVisualizer draft={playablePath(draft.move?.at?.path) ? draft : null} steps={preview.steps.length} fixtures={fixtures} render={canvas?.render ?? []} heads={preview.heads} onError={setError} />}
        </div>
      )}
      <div className="fields">
        <label className="field">
          <span>{t.name}</span>
          <input value={look.name} onChange={(e) => set({ name: e.target.value })} />
          {isNew && look.name && <small>id{t.colon} {id}</small>}
        </label>
        <label className="field" title={t.folderHelp}>
          <span>{t.folder}</span>
          <span className="row">
            <input
              aria-label={t.folder}
              value={folderText}
              list="look-folder-suggestions"
              onChange={(e) => {
                setFolderText(e.target.value);
                set({ tags: withFolder(look.tags, e.target.value.trim() ? e.target.value : undefined) });
              }}
            />
            {/* typing names or creates one; the list picks one of the known folders, nested paths included */}
            <select
              aria-label={t.folderChoose}
              value={folderOf(look.tags) ?? ""}
              onChange={(e) => {
                setFolderText(e.target.value);
                set({ tags: withFolder(look.tags, e.target.value || undefined) });
              }}
            >
              <option value="">{t.noFolder}</option>
              {(folders ?? []).map((f) => (
                <option key={f} value={f}>
                  {folderLabel(f)}
                </option>
              ))}
              {folderOf(look.tags) && !(folders ?? []).includes(folderOf(look.tags)!) && <option value={folderOf(look.tags)!}>{folderLabel(folderOf(look.tags)!)}</option>}
            </select>
            <datalist id="look-folder-suggestions">
              {(folders ?? []).map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </span>
          <small className="hint">{t.folderHelp}</small>
        </label>
        <label className="field">
          <span>{t.canvas}</span>
          <select value={look.canvas} onChange={(e) => (setCanvasPicked(true), set({ canvas: e.target.value }))}>
            {canvases.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.cells})
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t.technique}</span>
          <select value={look.technique.kind} disabled={synced} aria-describedby={synced ? `${aimId}-sync-technique` : undefined} onChange={(e) => changeKind(e.target.value)}>
            {kinds.map((k) => (
              <option key={k.kind} value={k.kind}>
                {labelOf(t.techniqueNames, k.kind)}
              </option>
            ))}
          </select>
          {synced && <small className="hint" id={`${aimId}-sync-technique`}>{t.stepSync.technique}</small>}
        </label>
        <label className="field">
          <span>{t.palette}</span>
          <select value={look.palette ?? ""} onChange={(e) => set({ palette: e.target.value || undefined })}>
            <option value="">—</option>
            {palettes.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t.mirror}</span>
          <select value={look.mirror === undefined ? "" : String(look.mirror)} onChange={(e) => set({ mirror: e.target.value === "" ? undefined : e.target.value === "true" })}>
            <option value="">{t.auto}</option>
            <option value="true">{t.yes}</option>
            <option value="false">{t.no}</option>
          </select>
        </label>
      </div>

      {look.technique.kind !== "aucune" && (
        <div className="field">
          <label className="inline auto-white-option">
            <input type="checkbox" checked={look.autoWhite ?? false} aria-describedby={autoWhiteHelpId} onChange={(e) => set({ autoWhite: e.target.checked || undefined })} /> {t.autoWhite}
          </label>
          <small id={autoWhiteHelpId} className="hint">{t.autoWhiteHelp}</small>
        </div>
      )}
      {schema && <SchemaFields schema={schema} values={look.technique} onChange={(v) => set({ technique: v as LookDraft["technique"] })} skip={look.palette ? ["colors", "color", "base"] : []} />}
      {colorSteps && (
        <StepsEditor steps={colorSteps} cells={cells} blocks={shown.blocks} order={shown.order}
          selected={synced ? selectedStep : undefined} onSelect={synced ? setSelectedStep : undefined}
          limit={syncedMove ? PATH_STOP_LIMIT : undefined} onChange={editColorSteps}
        />
      )}
      {look.technique.kind !== "aucune" && onCanvas && (
        <FixtureColourChoices fixtures={onCanvas} names={fixtureNames} cannotTurnOff={cannotTurnOff}
          value={keptChoices(look.fixtureColour, onCanvas)} onChange={(fixtureColour) => set({ fixtureColour })} />
      )}
      {synced && (
        <div className="row sync-step-navigation">
          {syncedMove && <button type="button" onClick={() => movementSection.current?.focus()}>{t.stepSync.editMove}</button>}
          {syncedRaw && <button type="button" onClick={() => channelsSection.current?.focus()}>{t.stepSync.editRaw}</button>}
        </div>
      )}

      <h3>{t.timing}</h3>
      <div className="fields">
        <label className="field">
          <span>{t.every}</span>
          <EveryInput value={look.timing.every} onChange={(every) => setTiming({ every })} />
        </label>
        <label className="field">
          <span>
            {t.attack} · {look.timing.attack < 0.2 ? t.snap : look.timing.attack > 0.8 ? t.breathe : `${Math.round(look.timing.attack * 100)} %`}
          </span>
          <input className="attack-slider" type="range" min={0} max={1} step={0.05} value={look.timing.attack} onChange={(e) => setTiming({ attack: Number(e.target.value) })} />
        </label>
        <label className="field">
          <span>{t.order}</span>
          <select value={look.timing.order} onChange={(e) => setTiming({ order: e.target.value })}>
            {["loop", "pingpong", "random", "weighted"].map((o) => (
              <option key={o} value={o}>
                {labelOf(t.orders, o)}
              </option>
            ))}
          </select>
        </label>
        {look.timing.order === "weighted" && (
          <label className="field">
            <span>{t.weights}</span>
            <input
              key={weightsRevision}
              ref={weightsField}
              placeholder="1, 1, 4…"
              defaultValue={(look.timing.weights ?? []).join(", ")}
              onBlur={(e) => {
                // written only when it changes: a blur alone is no edit
                const w = readWeights(e.target.value);
                if (!sameDraft(w, look.timing.weights)) setTiming({ weights: w });
              }}
            />
          </label>
        )}
        <label className="field">
          <span>{t.entryFade} (s)</span>
          <input type="number" min={0} max={30} step={0.1} value={look.timing.entryFade} onChange={(e) => setTiming({ entryFade: Number(e.target.value) })} />
        </label>
        <label className="field">
          <span>{t.exitFade} (s)</span>
          <input type="number" min={0} max={30} step={0.1} value={look.timing.exitFade} onChange={(e) => setTiming({ exitFade: Number(e.target.value) })} />
        </label>
      </div>

      {(hasHeads || look.move) && (
        <>
          <h3 ref={movementSection} tabIndex={-1}>
            <label className="row">
              <input type="checkbox" checked={Boolean(look.move)} onChange={(e) => {
                set({ move: e.target.checked ? MOVE : undefined });
                if (!e.target.checked) {
                  if (lastPath.current?.syncColorSteps) lastPath.current = { ...lastPath.current, syncColorSteps: undefined };
                  setAim("center");
                }
              }} /> {t.moveFx}
            </label>
          </h3>
          {!look.move && <p className="hint">{t.moveNoneHelp}</p>}
          {look.move && (
            // « Ne pas bouger les lyres » (T26): one switch, nothing erased — unticked, the same move comes back
            <label className="row look-no-move" title={t.motionLock.lookNoMoveHelp}>
              <input type="checkbox" data-testid="look-no-move" checked={look.move.enabled === false} onChange={(e) => setMove({ enabled: e.target.checked ? false : undefined })} /> 🔒 {t.motionLock.lookNoMove}
            </label>
          )}
          {look.move?.enabled === false && <p className="hint">{t.motionLock.lookNoMoveHelp}</p>}
          {look.move && (
            <div className="fields">
              <label className="field" title={t.moveFadeHelp}>
                <span>{t.moveFade}</span>
                <MoveFadeInput automatic automaticValue={showMoveFade} label={t.moveFade} value={look.move.fade} onChange={(fade) => setMove({ fade })} onInvalid={(field) => (invalidFade.current = field)} typingRef={fadeTyping} />
              </label>
              <label className="field">
                <span>{t.shape}</span>
                <select value={usingPath ? "fixe" : look.move.shape} disabled={usingPath} title={usingPath ? t.paths.shapeFixed : undefined} onChange={(e) => setMove({ shape: e.target.value })}>
                  {["fixe", "cercle", "huit", "pan", "tilt", "tapis", "aleatoire"].map((s) => (
                    <option key={s} value={s}>
                      {labelOf(t.moveShapes, s)}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset className="move-aim field">
                <legend id={`${aimId}-legend`}>{t.targets.aimMode}</legend>
                {/* arrow keys choose, as native radios: one stop in the Tab order */}
                <SegmentedRadio
                  labelledBy={`${aimId}-legend`}
                  className="move-aim-choices"
                  buttonClassName=""
                  options={AIM_CHOICES.map((c) => ({ value: c.mode, label: c.label, ...(c.icon ? { icon: c.icon } : {}), testId: `move-aim-${c.mode}`, disabled: syncedMove && c.mode !== "path" && c.mode !== "axes" }))}
                  value={aim}
                  onChange={(mode) => AIM_CHOICES.find((c) => c.mode === mode)!.choose()}
                />
              </fieldset>
              {aimOnTarget && (
                <div className="field move-aim-target" ref={targetPicker}>
                  {/* said once the targets are read: never « supprimée » or « aucune » for a moment while they load */}
                  {targetsLoaded && look.move.at?.target && !targets.some((x) => x.id === look.move!.at!.target) && <p className="error">{t.targets.gone.replace("{name}", () => targetsStore.lastName(look.move!.at!.target!))}</p>}
                  {targets.length ? (
                    <SearchPicker
                      title={t.targets.pick}
                      currentLabel={t.targets.current}
                      items={targets.map((x) => ({ key: x.id, label: x.name, detail: x.engaged ? t.targets.engagedBadge : undefined, current: look.move?.at?.target === x.id }))}
                      onPick={(item) => {
                        lastTarget.current = item.key;
                        setMove({ at: { target: item.key } });
                      }}
                    />
                  ) : (
                    targetsLoaded && <p className="hint">{t.targets.pickNone}</p>
                  )}
                  <small className="hint">{t.targets.aimTargetHelp}</small>
                </div>
              )}
              {aim === "position" && (
                <div className="field move-aim-target" ref={positionPicker}>
                  {/* said once the positions are read: never « supprimée » for a moment while they load */}
                  {positionsLoaded && look.move.at?.position && !positions.some((x) => x.id === look.move!.at!.position) && <p className="error">{t.positions.lookGone.replace("{name}", () => positionsStore.lastName(look.move!.at!.position!))}</p>}
                  {positions.length ? (
                    <SearchPicker
                      title={t.positions.pick}
                      currentLabel={t.positions.current}
                      items={positions.map((x) => ({
                        key: x.id,
                        label: x.name,
                        ...(x.color ? { color: x.color } : {}),
                        ...(x.stale.length ? { badge: t.positions.stale } : {}),
                        detail: x.kind === "point" ? t.positions.kindPoint : x.covers.length === 1 ? t.positions.headCountOne : t.positions.headCountMany.replace("{n}", () => String(x.covers.length)),
                        current: look.move?.at?.position === x.id,
                      }))}
                      onPick={(item) => {
                        lastPosition.current = item.key;
                        setMove({ at: { position: item.key } });
                        // the refusal that asked for it is answered
                        setError((e) => (e === t.positions.pickFirst ? "" : e));
                      }}
                    />
                  ) : (
                    positionsLoaded && <p className="hint">{t.positions.pickNone}</p>
                  )}
                  <PositionCoverage position={positions.find((x) => x.id === look.move?.at?.position)} moved={preview?.heads} unreachable={preview?.unreachable} heads={heads} />
                  <small className="hint">{t.positions.aimPositionHelp}</small>
                </div>
              )}
              {aim === "zone" && (
                <div className="field move-aim-target" ref={zonePicker}>
                  {zonesLoaded && look.move.at?.zone && !zones.some((z) => z.id === look.move!.at!.zone) && <p className="error">{t.paths.zoneGone.replace("{name}", () => lastName("zone", look.move!.at!.zone!, preview?.path?.stops[0]?.gone))}</p>}
                  {zonesLoaded && (
                    <ZoneButtons
                      zones={zones}
                      current={look.move.at?.zone}
                      adding={false}
                      onPick={(z) => {
                        lastZone.current = z.id;
                        setMove({ at: { zone: z.id, ...(look.move?.at?.zone === z.id && look.move.at.height !== undefined ? { height: look.move.at.height } : {}) } });
                        setError((e) => (e === t.paths.zonePickFirst ? "" : e));
                      }}
                    />
                  )}
                  {look.move.at?.zone && (
                    <label className="field" title={t.paths.heightHelp}>
                      <span>{t.paths.height}</span>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        step={0.1}
                        data-testid="look-zone-height"
                        placeholder={zones.find((z) => z.id === look.move?.at?.zone)?.aim?.height !== undefined ? String(zones.find((z) => z.id === look.move?.at?.zone)!.aim!.height) : t.paths.heightPlaceholder}
                        value={look.move.at.height ?? ""}
                        onChange={(e) => setMove({ at: { zone: look.move!.at!.zone!, ...(e.target.value === "" || !Number.isFinite(Number(e.target.value)) ? {} : { height: Math.min(HEIGHT_MAX, Math.max(0, Number(e.target.value))) }) } })}
                      />
                    </label>
                  )}
                  {/* the heads that cannot reach it, and a no-aim zone it lands in: said before saving (look.preview) */}
                  {look.move.at?.zone && <PathWarnings report={preview?.path} />}
                  <small className="hint">{t.paths.zoneHelp}</small>
                </div>
              )}
              <label className="field">
                <span>{t.group}</span>
                <select value={look.move.group ?? ""} onChange={(e) => setMove({ group: e.target.value || undefined })}>
                  <option value="">{t.canvasHeads}</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>
              {usingPath && path && (
                <div className="field move-aim-target move-path" ref={pathPicker}>
                  {colorSteps && (
                    <label className="field">
                      <span className="row path-step-sync"><input type="checkbox" checked={syncedMove}
                        disabled={colorSteps.length > PATH_STOP_LIMIT || path.stops.length > colorSteps.length}
                        onChange={(event) => togglePathSync(event.currentTarget.checked)} />{t.stepSync.follow}</span>
                      <small className="hint">{colorSteps.length > PATH_STOP_LIMIT
                        ? t.stepSync.limit.replace("{n}", String(PATH_STOP_LIMIT))
                        : path.stops.length > colorSteps.length ? t.stepSync.pathTooMany : t.stepSync.pathHelp}</small>
                    </label>
                  )}
                  {!syncedMove && (aim !== "axes" || path.stops.length > 1) && (
                    <label className="field" title={t.paths.stepHelp}>
                      <span>{t.paths.step}</span>
                      <EveryInput value={look.move.every} onChange={(every) => setMove({ every })} />
                    </label>
                  )}
                  <PathEditor key={aim} axesOnly={aim === "axes"} assignedHeads={assignedHeads} colorStep={selectedStep}
                    colorOrder={look.timing.order as PathOrder} path={path} onChange={setPath} zones={zones}
                    positions={positions} targets={targets} fixtures={fixtures} report={preview?.path}
                    heads={heads} move={look.move} onMove={(patch) => setMove(patch)}
                  />
                </div>
              )}
              {aim === "center" &&
                (["pan", "tilt"] as const).map((axis) => (
                  <label key={axis} className="field">
                    <span>
                      {t.center} {axis}
                    </span>
                    <input type="range" min={0} max={1} step={0.01} value={look.move!.center[axis]} onChange={(e) => setMove({ center: { ...look.move!.center, [axis]: Number(e.target.value) } })} />
                  </label>
                ))}
              {look.move.shape !== "fixe" &&
                !usingPath &&
                (["pan", "tilt"] as const).map((axis) => (
                  <label key={axis} className="field">
                    <span>
                      {t.size} {axis}
                    </span>
                    <input type="range" min={0} max={0.5} step={0.01} value={look.move!.size[axis]} onChange={(e) => setMove({ size: { ...look.move!.size, [axis]: Number(e.target.value) } })} />
                  </label>
                ))}
              {look.move.shape !== "fixe" && !usingPath && (
                <>
                  <label className="field">
                    <span>{t.cycle}</span>
                    <EveryInput value={look.move.every} onChange={(every) => setMove({ every })} />
                  </label>
                  <label className="field">
                    <span>{t.fields.spread}</span>
                    <input type="number" min={0} max={4} step={0.25} placeholder={t.auto} value={look.move.spread ?? ""} onChange={(e) => setMove({ spread: e.target.value === "" ? undefined : Number(e.target.value) })} />
                  </label>
                  <label className="field">
                    <span>{t.fields.wings}</span>
                    <input type="checkbox" checked={look.move.wings} onChange={(e) => setMove({ wings: e.target.checked })} />
                  </label>
                  <label className="field">
                    <span>{t.fields.reverse}</span>
                    <input type="checkbox" checked={look.move.reverse} onChange={(e) => setMove({ reverse: e.target.checked })} />
                  </label>
                  <label className="field" title={t.shuffleHelp}>
                    <span>{t.fields.shuffle}</span>
                    <input type="checkbox" checked={Boolean(look.move.shuffle)} onChange={(e) => setMove({ shuffle: e.target.checked || undefined })} />
                  </label>
                </>
              )}
              {!usingPath && (
              <label className="field">
                <span>{t.fan}</span>
                <input type="range" min={-0.5} max={0.5} step={0.01} value={look.move.fan} onChange={(e) => setMove({ fan: Number(e.target.value) })} />
              </label>
              )}
            </div>
          )}
        </>
      )}

      <h3 ref={channelsSection} tabIndex={-1}>
        <label className="row check">
          <input type="checkbox" checked={Boolean(look.channels) || rawOpen} onChange={(e) => (setRawOpen(e.target.checked), e.target.checked || set({ channels: undefined }))} />
          <span>{t.rawChannels}</span>
        </label>
      </h3>
      {(look.channels || rawOpen) && <RawChannelsEditor value={look.channels} all={fixtureChannels} {...(template === "gobo" || template === "dimmer" ? { preset: template } : {})} selectedStep={selectedStep} colorSteps={colorSteps?.length} onChange={(channels) => set({ channels })} />}

      <h3>{t.flags}</h3>
      <div className="fields">
        {(["manualOnly", "noCut", "danger"] as const).map((f) => (
          <label key={f} className="field">
            <span>{t.flagNames[f]}</span>
            <input type="checkbox" checked={look[f]} onChange={(e) => set({ [f]: e.target.checked })} />
          </label>
        ))}
        <label className="field">
          <span>tags</span>
          {/* the folder has its own field above: a folder tag typed here is dropped on blur, the dedicated field keeps its folder */}
          {/* an ambiance: tag shown by its intention's label, given back its id on blur (T15b); read again once the intentions are known */}
          <input
            value={tagsText ?? tagsShown(knowledge, withoutFolderTag(look.tags)).join(", ")}
            onChange={(e) => setTagsText(e.target.value)}
            onBlur={(e) => {
              // written only when it changes: the folder tag would otherwise move to the end, a change for nothing
              const typed = withFolder(tagsTyped(knowledge, splitList(e.target.value), look.tags), folderOf(look.tags));
              if (!sameDraft(withoutFolderTag(typed), withoutFolderTag(look.tags))) set({ tags: typed });
              setTagsText(null);
            }}
          />
        </label>
        {/* the intentions its ambiance: tags name, and where each comes from (T15) */}
        <IntentionOrigins
          kb={knowledge}
          words={look.tags.filter((x) => x.startsWith("ambiance:")).map((x) => x.slice("ambiance:".length))}
          // a label several bear (T15b): the tag names the one picked, by its id
          onPick={(word, picked) => set({ tags: look.tags.map((x) => (x === `ambiance:${word}` ? `ambiance:${picked}` : x)) })}
        />
      </div>
      <textarea placeholder={t.notes} value={look.notes ?? ""} onChange={(e) => set({ notes: e.target.value || undefined })} />

      <EditorActions
        onSave={() => void track(save())}
        saveDisabled={restored || saving || readingStart}
        onClose={requestClose}
        closeDisabled={saving}
        onDelete={isNew ? undefined : () => void confirmDelete("look", initial.id, initial.name, t, undefined, {}, undefined, signal()).then((done) => (done ? closeDraft() : undefined), (e: Error) => setError(e.message))}
        error={error || previewError}
        onDismissError={() => (setError(""), setPreviewError(""))}
        alert
        errorRef={errorEl}
        versions={isNew ? undefined : { collection: "looks", id: initial.id, onRestored: () => (setRestored(true), void closeDraft()) }}
      >
        <button disabled={restored || saving || readingStart} onClick={() => void track(save(true))}>{t.saveAndPlay}</button>
        {!isNew && <button disabled={restored} onClick={duplicate}>{t.duplicate}</button>}
      </EditorActions>
      {savedWarnings && (
        <div className="path-warnings saved" role="alert" data-testid="look-saved-warnings">
          <strong>
            <span aria-hidden="true">⚠ </span>
            {t.paths.savedWarnings}
          </strong>
          <ul>
            {savedWarnings.map((w, k) => (
              <li key={k}>{w}</li>
            ))}
          </ul>
          <button type="button" ref={savedClose} data-testid="look-saved-close" onClick={requestClose}>
            {t.paths.close}
          </button>
        </div>
      )}
      {movementChild && (
        <Modal label={t.subLooks.newMovement}>
          <LookEditor initial={movementChild} existing={existing.concat(draft.id, (look.subLooks ?? []).map((link) => link.look))} folders={folders} movementShortcut template="move" onClose={(childId) => {
            setMovementChild(null);
            if (childId) {
              madeChildren.current.push(childId);
              set({ subLooks: (look.subLooks ?? []).concat({ look: childId, restart: "continue" }) });
            }
            subLookSection.current?.querySelector<HTMLElement>("summary")?.focus();
          }} />
        </Modal>
      )}
    </section>
  );
}
