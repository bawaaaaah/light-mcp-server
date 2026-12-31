import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ApiError, can, cmd, lightState, type Role } from "../api";
import { useT } from "../i18n-context";
import { useHoverPeek } from "../components/HoverPeek";
import { PreviewBeforeLaunch } from "../components/PreviewBeforeLaunch";
import { useFreezeFast, usePreviewFirst } from "../hooks/usePreviewSettings";
import { useDomainEvents, useTopic, useTopicRead, useTopicState } from "../hooks/useTopic";
import { useStored } from "../hooks/useStored";
import { toolsOpen, toolsStartOpen } from "../edit-tools";
import { focusOnTouch, isTouchPrimary } from "../touch";
import type { ZoneChip } from "../components/XyPad";
import type { PadFixture, PadZone } from "../components/TargetPad";
import { useTargetNames } from "../hooks/useTargets";
import { PROJECTION_CHANGES } from "../hooks/useZoneProjection";
import { usePositions } from "../hooks/usePositions";
import type { FixtureFunctions } from "../fader-functions";
import { LiveGamepad } from "../components/LiveGamepad";
import { LiveStagePanel } from "../components/LiveStagePanel";
import { AdvancedEditors } from "../components/AdvancedEditors";
import { ReadAlert } from "../components/ReadAlert";
import { putInSet, WidgetMenu, type ExclusiveSet, type TargetLists, type TargetReadStates } from "../components/WidgetMenu";
import type { LookDraft } from "../components/LookEditor";
import type { KnowledgeIntentions } from "../intentions";
import type { GroupDraft } from "../components/GroupEditor";
import type { FaderDraft } from "../components/FaderEditor";
import { GettingStarted } from "../components/GettingStarted";
import { RecentlyDeleted, Versions } from "../components/Versions";
import { textOn } from "../color";
import { pick } from "../selection";
import { quoted } from "../typography";
import { useArm } from "../hooks/useArm";
import { useKiosk } from "../hooks/useKiosk";
import { useEdgeAutoscroll } from "../hooks/useEdgeAutoscroll";
import { useSongs } from "../hooks/useSongs";
import { added, clone, colorOf, CORNERS, dragged, dropCell, holdable, holdableOffTrack, EMPTY_ROWS_BELOW, minHeight, minimal, reach, restored, settle, SUB, type Dashboard, type Drag, type Handle, type Widget, type WidgetKind } from "../dashboard-layout";
import { alertLines, cleared, dismissed, dropReads, failed, failuresTogether, latestRead, sentence, started, type ReadList, type ReadRetry, type ReadStates } from "../list-reads";
import type { ChannelFader, Glide, Group, LightState, Look, Tempo, SongState, WidgetEnv } from "../widgets/env";
import { WidgetView } from "../widgets/registry";
import { ManyEditor, WidgetEditor } from "../widgets/WidgetEditor";
import { Palette, type PaletteItem } from "../widgets/Palette";
import { usePointerCarry } from "../hooks/usePointerCarry";
import { holdTouch, useLongPresses, type TouchHold } from "../components/menu";
import { launchNotes, SubLookWarnings, type LookLaunch } from "../components/SubLookStatus";
import { askConfirm } from "../components/AskConfirm";
import { PHONE_QUERY } from "../media";
import { SHEET_GUARD_MS } from "../preview-first";
import { windowOpen } from "../hooks/useDialogBehaviour";
import { sameDraft } from "../draft-guard";
import { LevelHolds, type HeldKind } from "../level-holds";
import { changedElsewhere, drafts, emptyBook, holdBook, latest, readBook, unwritten, waiting, written, type DashboardBook } from "../dashboard-drafts";

/** How long the failed reads of one refresh wait for each other before they are said (ms). */
const FAILURES_TOGETHER_MS = 150;
/** What changes the target pads' plan and the zone chips: the fixtures, the zones (T24, T27). */
const TARGET_STAGE_CHANGES = PROJECTION_CHANGES;
/** How long « Annuler » stays offered after a widget is removed from the Live (ms). */
const REMOVED_UNDO_MS = 10_000;
/** How far a finger may slide and still have its lift followed by a click, as browsers allow a tap (px). */
const TAP_SLOP_PX = 20;

export function DashboardsPage({ role, gamepadGeneration, gamepadShow }: { role: Role; gamepadGeneration?: string; gamepadShow?: string }): ReactElement {
  const t = useT();
  /** A control whose command the role may not run is shown, greyed, rather than refused on use. */
  const may = (right: string) => can(role, right);
  const locked = (right: string) => (may(right) ? {} : { disabled: true, title: t.noRight });
  // A phone, upright or sideways, gets its own columns and the widgets in reading order (a 12-column layout would crush them).
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(PHONE_QUERY).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(PHONE_QUERY);
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const editor = may("show:write");
  /** The dashboards this role sees (role.dashboards), all when it names none. */
  const mine = (list: Dashboard[]) => (role.dashboards?.length ? list.filter((d) => role.dashboards!.includes(d.id)) : list).map(minimal);
  /** The tabs, and what each was last read or written as (dashboard-drafts.ts). */
  const [book, setBook] = useState<DashboardBook<Dashboard>>(emptyBook);
  const dashboards = book.list;
  const setDashboards = (fn: (ds: Dashboard[]) => Dashboard[]) => setBook((b) => ({ ...b, list: fn(b.list) }));
  const bookRef = useRef(book);
  bookRef.current = book;
  /** The tab chosen, by id: dashboards read again may come, go or move. */
  const [currentId, setCurrentId] = useState<string>();
  const current = Math.max(0, dashboards.findIndex((d) => d.id === currentId));
  const [looks, setLooks] = useState<Look[]>([]);
  // the intentions, to say a look's ambiance: tags by label (T15b)
  const [knowledge, setKnowledge] = useState<KnowledgeIntentions | null>(null);
  const readKnowledge = useCallback(() => void cmd<KnowledgeIntentions>("knowledge.get").then(setKnowledge).catch(() => undefined), []);
  useEffect(readKnowledge, [readKnowledge]);
  useDomainEvents(["intentions", "show"], readKnowledge);
  const [groups, setGroups] = useState<Group[]>([]);
  const [faders, setFaders] = useState<ChannelFader[]>([]);
  /** The patch's channels and their named ranges: a channel fader on a channel cut into functions shows them beside its track (T6). */
  const [fixtureChannels, setFixtureChannels] = useState<FixtureFunctions[]>([]);
  const readChannels = useCallback(() => void cmd<FixtureFunctions[]>("venue.fixture.channels").then(setFixtureChannels, () => undefined), []);
  useEffect(readChannels, [readChannels]);
  useDomainEvents(["patch", "show"], readChannels);
  const [snapshots, setSnapshots] = useState<{ id: string; name: string }[]>([]);
  /** The show's 3D targets (T24), their names only: the menus (each pad reads its own target). */
  const { names: targets, loaded: targetsLoaded } = useTargetNames();
  /** The show's named positions (T32): their buttons, menus and colours. */
  const { positions, loaded: positionsLoaded } = usePositions();
  const positionColor = (id: string | undefined) => positions.find((x) => x.id === id)?.color;
  /** Folders named ahead (show.folder.create): offered in the look editor like the Show page does. */
  const [namedFolders, setNamedFolders] = useState<string[]>([]);
  const [edit, setEditState] = useState(false);
  /** `edit` as of now, for a read that answers later. */
  const editRef = useRef(edit);
  /**
   * Where the page was when edit mode was entered or left. WebKit (Safari, the iPad) sends the page back to the top when
   * the grid's scroller changes its layout for editing (display: flex, styles.css): it is put back before the first
   * paint. Leaving, what comes under the grid (« Pour commencer ») may come a moment later: until the page is tall
   * enough again (a second at most), it is put back as it grows, unless the user meanwhile scrolls or presses something.
   */
  const scrollAtSwitch = useRef<number | null>(null);
  const setEdit = (on: boolean) => {
    scrollAtSwitch.current = window.scrollY;
    editRef.current = on;
    setEditState(on);
  };
  const [paletteSearch, setPaletteSearch] = useState("");
  const { kiosk, toggleKiosk } = useKiosk();
  /** The show on the stage plan above the buttons, as it goes out (rehearsing without the kit): remembered by this browser. */
  const [stageShown, setStageShown] = useState<boolean>(() => {
    try {
      return localStorage.getItem("liveStage") === "1";
    } catch {
      return false;
    }
  });
  const toggleStage = () => {
    setStageShown(!stageShown);
    try {
      localStorage.setItem("liveStage", stageShown ? "0" : "1");
    } catch {
      /* per-browser comfort only */
    }
  };
  // The bar always stays in view while the page scrolls; pinned, the stage (Live) or the edit tools
  // stay with it, both remembered by this browser.
  const [stagePinned, setStagePinned] = useStored("liveStagePinned", false);
  const [toolsPinned, setToolsPinned] = useStored("dashboardToolsPinned", !narrow);
  /**
   * The edit tools (the dashboard's name, settings and palette) open or folded under « Outils »: the choice kept on this
   * device, null until one is made; then a computer opens them, and a touch screen's window decides each time edit mode
   * opens (edit-tools.ts), measured open.
   */
  const [toolsChoice, setToolsChoice] = useStored<boolean | null>("dashboardToolsOpen", null);
  const [toolsAuto, setToolsAuto] = useState<boolean | null>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  /**
   * A finger points here (tablet, phone): the tools may start folded, and the dashboard's settings fold with them. Read
   * again as each edit starts (a tablet docked to a mouse meanwhile), never while editing: nothing moves mid-edit.
   */
  const [touch, setTouch] = useState(() => isTouchPrimary());
  const editStarted = useRef(false);
  /**
   * The fingers down on the grid while editing, wherever they landed (an empty cell, the scroll strip, a widget), each
   * until it lifts: « Outils » waits for them, as it waits for a held widget. A set by pointer, so a widget's press is
   * never counted twice.
   */
  const gridFingers = useRef(new Set<number>());
  const onGridFinger = (e: React.PointerEvent) => {
    if (!edit || e.pointerType !== "touch") return;
    const id = e.pointerId;
    gridFingers.current.add(id);
    const lifted = (u: PointerEvent) => {
      if (u.pointerId !== id) return;
      gridFingers.current.delete(id);
      window.removeEventListener("pointerup", lifted, true);
      window.removeEventListener("pointercancel", lifted, true);
    };
    window.addEventListener("pointerup", lifted, true);
    window.addEventListener("pointercancel", lifted, true);
  };
  /** « Outils » just opened them: shown where they are when they scroll with the page (not pinned). */
  const revealTools = useRef(false);
  /** The beams on the Live's stage, and a look's colours on hovering its button: both can be left out. */
  const [stageBeams, setStageBeams] = useStored("liveStageBeams", true);
  const [hoverPeekOn, setHoverPeekOn] = useStored("lookHoverPeek", true);
  /** A press on a look button opens its preview first (on by default on a touch screen), and the previews of fast-flashing looks can be frozen. */
  const [previewFirst, setPreviewFirst] = usePreviewFirst();
  const [freezeFast, setFreezeFast] = useFreezeFast();
  /** The look whose preview is open before its launch: what to show, and what starting it runs. */
  const [previewing, setPreviewing] = useState<{ id: string; name: string; fire: () => void } | null>(null);
  /** A mouse to hover with: a touch screen has no hover preview, nor its switch. */
  const [mouse] = useState(() => window.matchMedia?.("(hover: hover)").matches ?? true);
  const pinned = edit ? toolsPinned : stageShown && stagePinned;
  // what stays in view (the bar, or all that is pinned) is left out when the page brings something
  // into view (keyboard focus, find in page), so nothing lands under it (--live-top)
  const topRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const stuck = pinned ? topRef.current : topRef.current?.querySelector<HTMLElement>(".bar");
    if (!stuck || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const watch = new ResizeObserver(() => root.style.setProperty("--live-top", `${stuck.offsetHeight}px`));
    watch.observe(stuck);
    return () => {
      watch.disconnect();
      root.style.removeProperty("--live-top");
    };
  }, [pinned]);
  /** Layout undo / redo while editing (⌘Z, ⇧⌘Z), a stack per dashboard; a whole drag is one step. */
  const past = useRef(new Map<string, Dashboard[]>());
  const future = useRef(new Map<string, Dashboard[]>());
  const stackOf = (stacks: Map<string, Dashboard[]>, id: string): Dashboard[] => {
    let stack = stacks.get(id);
    if (!stack) stacks.set(id, (stack = []));
    return stack;
  };
  const forget = (id?: string) => {
    for (const stacks of [past.current, future.current]) {
      if (id === undefined) stacks.clear();
      else stacks.delete(id);
    }
  };
  /** A step to undo: `before`, as its dashboard was; what was undone can no longer be redone. */
  const push = (before: Dashboard) => {
    const stack = stackOf(past.current, before.id);
    stack.push(before);
    if (stack.length > 100) stack.shift();
    future.current.delete(before.id);
  };
  const dragging = useRef(false);
  /** The widgets selected while editing: one gets the full panel, several the panel for all of them. */
  const [selection, setSelection] = useState<string[]>([]);
  const setSelected = (id: string | null) => setSelection(id ? [id] : []);
  /**
   * How many fingers are down on widgets while editing (each until it lifts and its click has come, `holdTouch`). The
   * panel of the selected widget stays as it was while there is one: put in above the grid at a press, it would push the
   * grid down and come under a finger, and iOS would select its words or hand it the finger's click (its label focused).
   */
  const [fingers, setFingers] = useState(0);
  const fingerDown = fingers > 0;
  /**
   * The presses of the fingers on widgets while editing, by pointer (a move or a selecting tap): the one a browser's own
   * menu opens from is marked, and the dragging finger's drop far away ends its own at once (no click follows a move).
   */
  const [editHolds] = useState(() => new Map<number, TouchHold>());
  /** The selection the panel shows: the selection itself, held as it was while a finger is down. */
  const [panelSelection, setPanelSelection] = useState<string[]>(selection);
  if (!fingerDown && panelSelection !== selection) setPanelSelection(selection);
  /** The last widget clicked: the corner a Shift+click frames from. */
  const anchor = useRef<string | undefined>(undefined);
  /** A tablet has no Ctrl nor Shift: each tap adds (add) or frames from the last one (frame). */
  const [touchPick, setTouchPick] = useState<"add" | "frame" | null>(null);
  /** The widget whose right-click menu is open, and where. */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** A look opened for editing from its button's menu, over the dashboard. */
  const [editingLook, setEditingLook] = useState<LookDraft | null>(null);
  // a DCA's or a channel fader's whole editor, from the « Advanced » of a widget's menu
  const [editingGroup, setEditingGroup] = useState<GroupDraft | null>(null);
  const [editingFader, setEditingFader] = useState<FaderDraft | null>(null);
  /** The widget whose menu opened an editor (« Avancé »): the menu is gone by then, so the focus goes back to the widget. */
  const advancedFrom = useRef<string | null>(null);
  /**
   * A finger has no right button: a long press opens the same menu on a tablet. Not on what one
   * holds or drags anyway (momentary buttons, faders, the XY pad); each finger on its own, the click that ends it eaten
   * wherever it lands (useLongPresses, holdTouch: the menu opens under the finger).
   */
  const presses = useLongPresses();

  // ---- layout editing: drag to move, corners to resize, on a grid of quarter cells
  /** Magnetic grid: moves and sizes go by whole cells; off, by quarters. Remembered by this browser. */
  const [snap, setSnap] = useState<boolean>(() => {
    try {
      return localStorage.getItem("dashboardSnap") !== "0";
    } catch {
      return true;
    }
  });
  const toggleSnap = () => {
    setSnap(!snap);
    try {
      localStorage.setItem("dashboardSnap", snap ? "0" : "1");
    } catch {
      /* per-browser comfort only */
    }
  };
  const step = snap ? 1 : 1 / SUB;
  const gridRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  /**
   * The layout when the held widget was taken: what Escape (or a lost release) gives back, and the one step a drop
   * leaves to undo. Nothing goes into the history before the drop: a drag called off leaves undo and redo as they were.
   */
  const dragBefore = useRef<Dashboard | null>(null);
  /**
   * Where the grid was on screen at the drag's first move: the page scrolling under a still pointer moves the widget
   * too. Not at the press: choosing a widget opens its panel in the pinned tools, and the page follows them.
   */
  const gridAt = useRef<{ left: number; top: number } | null>(null);
  /** A widget is held (moved or resized): near an edge, what holds the grid scrolls (edge-autoscroll.ts). */
  const [holding, setHolding] = useState(false);
  /**
   * The grid's height while a widget is held, in rows: as at rest (the lowest widget and the 8 rows under it), fixed.
   * The rows shown under the widgets would otherwise follow the held one down, and the page would scroll 8 rows past it.
   */
  const [heldRows, setHeldRows] = useState(0);
  /** The pointer that pressed the held widget: the one the scroll follows. */
  const heldPointer = useRef<number | undefined>(undefined);
  useEdgeAutoscroll(gridRef, holding, { onCancel: () => cancelDrag(), pointerId: heldPointer.current });
  /** The held pointer went farther than a tap's tolerance from where it pressed: no click will follow its lift. */
  const dragFar = useRef(false);
  const startDrag = (e: React.PointerEvent, w: Widget, mode: Handle) => {
    const grid = gridRef.current;
    if (!edit || !grid || !dash || e.button !== 0) return;
    if (e.pointerType === "touch") {
      // every finger, a selecting tap (« ＋ Sélection ») too: the panel waits for them all to lift, and nothing is
      // selected nor offered under them (holdTouch)
      const id = e.pointerId;
      setFingers((n) => n + 1);
      const hold = holdTouch(id, () => {
        setFingers((n) => Math.max(0, n - 1));
        if (editHolds.get(id) === hold) editHolds.delete(id);
      });
      editHolds.set(id, hold);
    }
    if (mode === "move" && (e.shiftKey || e.metaKey || e.ctrlKey || touchPick)) return; // a selecting click, not a move
    e.stopPropagation();
    if (drag.current) return; // another pointer holds a widget: this one does not take it over
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    const cw = grid.getBoundingClientRect().width / dash.columns;
    const rh = Number.parseFloat(getComputedStyle(grid).gridAutoRows) * SUB;
    drag.current = { id: w.id, mode, x0: w.x, y0: w.y, w0: w.w, h0: w.h, px: e.clientX, py: e.clientY, cw, rh, minH: minHeight(w.kind), ...reach(dash.widgets, w.id) };
    dragBefore.current = clone(dash);
    heldPointer.current = e.pointerId;
    dragFar.current = false;
    gridAt.current = null; // measured at the first move
    setHeldRows(dash.widgets.reduce((m, c) => Math.max(m, c.y + c.h), 0) + EMPTY_ROWS_BELOW);
    setHolding(true);
    dragging.current = true; // no undo step while held: one at the drop, if the widget moved
    setSelected(w.id);
  };
  /** Whether a pointer event is not the held pointer's (another finger on the grid moves nothing, ends nothing). */
  const notHolder = (e: React.PointerEvent) => drag.current !== null && e.pointerId !== heldPointer.current;
  const moveDrag = (e: React.PointerEvent) => {
    const g = drag.current;
    const grid = gridRef.current;
    if (!g || !dash || !grid || notHolder(e)) return;
    if (Math.hypot(e.clientX - g.px, e.clientY - g.py) > TAP_SLOP_PX) dragFar.current = true;
    // read against the grid where it is now: scrolled since the press, the pointer stands over another cell
    const at = grid.getBoundingClientRect();
    const from = (gridAt.current ??= { left: at.left, top: at.top });
    const { x, y, w, h } = dragged(g, e.clientX - (at.left - from.left), e.clientY - (at.top - from.top), step, dash.columns);
    const cur = dash.widgets.find((c) => c.id === g.id);
    if (cur && (cur.x !== x || cur.y !== y || cur.w !== w || cur.h !== h)) updateWidget(g.id, { x, y, w, h });
  };
  const endDrag = (e: React.PointerEvent) => {
    if (notHolder(e)) return;
    const g = drag.current;
    const before = dragBefore.current;
    drag.current = null;
    dragBefore.current = null;
    setHolding(false);
    if (g) update((d) => ({ ...d, widgets: settle(d.widgets, g.id) }));
    // the whole drag, one step to undo, kept at the drop: and only if the widget moved
    const cur = g && dash?.widgets.find((c) => c.id === g.id);
    if (g && before && cur && (cur.x !== g.x0 || cur.y !== g.y0 || cur.w !== g.w0 || cur.h !== g.h0)) push(before);
    // dropped by the finger that held it, far from where it pressed: no click follows, the panel need not wait for one.
    // A small slide (within a tap's tolerance) is followed by a click: the panel waits for it, or it would take it
    if (g && e.type === "pointerup" && dragFar.current) editHolds.get(e.pointerId)?.end();
    dragging.current = false;
    readAfterDrag();
  };
  /** Escape, a lost release or ⌘Z while a widget is held: it goes back where it was; undo and redo stay as they were. */
  const cancelDrag = () => {
    const before = dragBefore.current;
    drag.current = null;
    dragBefore.current = null;
    setHolding(false);
    dragging.current = false;
    if (before) replaceCurrent(before);
    readAfterDrag();
  };
  const [error, setError] = useState("");
  // ---- the dashboards as the server has them: read when the page opens; a change made elsewhere is only signalled,
  // and shown when asked for (nothing moves under the fingers during a show)
  const dashboardsRead = useRef(0);
  const readPutOff = useRef(false);
  /** Writes of this page not answered yet: a read made meanwhile may show one of them and not the next. */
  const writing = useRef(0);
  /** A read asked for here (an action of this page, « Recharger »): it, or the newer one overtaking it, is shown. */
  const showRead = useRef(false);
  const readDashboards = useCallback((show = false) => {
    if (show) showRead.current = true;
    const stamp = ++dashboardsRead.current;
    void cmd<Dashboard[]>("dashboard.list").then(
      (list) => {
        if (stamp !== dashboardsRead.current) return; // a newer read is on its way
        if (drag.current) return void (readPutOff.current = true); // nothing moves under a held widget: read at its drop
        const fetched = mine(list);
        const shown = bookRef.current;
        if (writing.current) return; // read again once they are answered, and shown then if it was asked for
        // nothing on screen yet: there is nothing to move
        if (!showRead.current && shown.list.length) return setBook((b) => holdBook(b, fetched));
        showRead.current = false;
        // a tab replaced by a change made elsewhere: its undo steps led to what it was before
        const kept = new Set(editRef.current ? drafts(shown).map((d) => d.id) : []);
        for (const f of fetched) if (!kept.has(f.id) && shown.saved[f.id] && !sameDraft(f, shown.saved[f.id])) forget(f.id);
        setBook((b) => readBook(b, fetched, editRef.current));
      },
      (e: Error) => {
        if (stamp === dashboardsRead.current) showRead.current = false; // not shown later, unasked
        setError(e.message);
      },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `mine` and `forget` only read the role (it does not change under the page) and refs
  }, []);
  const readAfterDrag = () => {
    if (!readPutOff.current) return;
    readPutOff.current = false;
    readDashboards();
  };
  const hearDashboards = useCallback(() => readDashboards(), [readDashboards]);
  useDomainEvents(["dashboards", "show"], hearDashboards);
  /** The widget removed by « Retirer du dashboard », and where: the removal is said, and the widget can be given back. */
  const [removed, setRemoved] = useState<{ dashboard: string; widget: Widget } | null>(null);
  /** The pointer is on the message, or the user put the focus on it: its time does not run down under the finger. */
  const [messageHeld, setMessageHeld] = useState(false);
  /** What a launch said (not an error), shown in the status line for a while. */
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!note || messageHeld) return;
    const timer = window.setTimeout(() => setNote(""), 8000);
    return () => window.clearTimeout(timer);
  }, [note, messageHeld]);
  /** « Annuler » took the focus by itself: that is not the user holding the message. */
  const focusGiven = useRef(false);
  const undoButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!removed || messageHeld) return;
    const timer = window.setTimeout(() => setRemoved(null), REMOVED_UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [removed, messageHeld]);
  const state = useTopicRead<LightState | null>("light:state", lightState, null);
  // the grand master as dragged, until the server says it (a fader must not jump back mid-gesture)
  /** The faders' levels still being written: a read answering meanwhile does not put the older one back. */
  const [holds] = useState(() => new LevelHolds());
  const [gm, setGm] = useState<number | null>(null);
  /** Changes of the grand master heard, and reads of it asked: a read is applied only if nothing newer came since. */
  const gmHeard = useRef(0);
  const gmAsked = useRef(0);
  useEffect(() => {
    gmHeard.current++;
    if (!holds.has("gm", "gm")) setGm(null);
  }, [holds, state?.grandMaster]);
  const tempo = useTopic<Tempo | null>("light:tempo", null);
  // smoothed faders on their way: the level really sent, drawn as a ghost bar (groups-masters.md, « Lissage »)
  const glide = useTopic<Glide>("light:glide", { groups: {}, faders: {} });
  const song = useTopicState<SongState>("light:song", "song.state", {});
  const songsRead = useSongs();
  const songs = songsRead.songs;

  // a late answer arriving after a newer read of the same list must not rewrite the widgets with a
  // mid-glide snapshot (a thumb left at 20 % while the fader sits at 80 %): per list, only the last read wins
  const reads = useRef({ looks: 0, groups: 0, faders: 0, snapshots: 0, folders: 0 });
  /** The lists read at least once: before, a widget's target is not said « introuvable » (the list is only empty). */
  const [listsRead, setListsRead] = useState({ looks: false, groups: false, faders: false, snapshots: false });
  /**
   * Each list's read under way, and its failure (twice) said until it is read: its own, not the page's other errors
   * (list-reads.ts: `started`, `failed`, `cleared`, `dismissed`).
   */
  const [readStates, setReadStates] = useState<ReadStates>({});
  /** The one way a read list is written: kept, and marked read. */
  const [applyRead] = useState(() => {
    const done = (list: ReadList) => setReadStates((s) => cleared(s, list));
    const readOnce = (list: keyof typeof listsRead) => (setListsRead((r) => (r[list] ? r : { ...r, [list]: true })), done(list));
    return {
      folders: (s: { folders: string[] }) => (setNamedFolders(s.folders ?? []), done("folders")),
      looks: (v: Look[]) => (setLooks(v), readOnce("looks")),
      groups: (v: Group[]) => (setGroups(holds.keep("group", v, (g, level) => ({ ...g, master: { ...g.master, level, mute: g.master?.mute ?? false } }))), readOnce("groups")),
      faders: (v: ChannelFader[]) => (setFaders(holds.keep("fader", v, (f, level) => ({ ...f, level }))), readOnce("faders")),
      snapshots: (v: { id: string; name: string }[]) => (setSnapshots(v), readOnce("snapshots")),
    };
  });
  /**
   * A read that fails twice is said, per list (and the list stays as it was). The failures of one refresh come one by
   * one: they are said together, once the others have had a moment to fail too, so the alert is announced once.
   */
  const [together] = useState(() => failuresTogether((batch) => setReadStates((s) => batch.reduce((next, [l, message]) => failed(next, l, message), s)), { delayMs: FAILURES_TOGETHER_MS }));
  useEffect(() => () => together.cancel(), [together]);
  const [retry] = useState<ReadRetry>(() => ({ failures: together }));
  // the page leaving (a logout, another page): no read applied, retried or said after it, nor started by a late refresh
  const gone = useRef(false);
  useEffect(() => {
    const counters = reads.current; // one object for the page's life, its counts change
    gone.current = false;
    return () => {
      gone.current = true;
      dropReads(counters);
    };
  }, []);
  /** Reads one list: under way until it is read or said failed (a read overtaken by a newer one leaves it to that one). */
  const [readList] = useState(() =>
    function readOne<T>(list: ReadList, read: () => Promise<T>, apply: (v: T) => void): void {
      if (gone.current) return;
      setReadStates((s) => started(s, list));
      latestRead(reads.current, list, read, apply, retry);
    });
  const readGroups = useCallback(() => readList("groups", () => cmd<Group[]>("group.list"), applyRead.groups), [applyRead, readList]);
  const readGrandMaster = () => {
    const stamp = ++gmAsked.current;
    const heard = gmHeard.current;
    const still = () => !gone.current && stamp === gmAsked.current && heard === gmHeard.current && !holds.has("gm", "gm");
    void lightState().then(
      (s) => still() && setGm(s.grandMaster ?? null),
      () => still() && setGm(null),
    );
  };
  const holdLevel = (owner: object, kind: HeldKind, id: string, level: number) => holds.hold(owner, kind, id, level);
  // the last write is through: read what the server made of it (a refused or bounded level differs from the one held,
  // and a change from elsewhere may have been passed over meanwhile)
  const releaseLevel = (owner: object) => {
    for (const kind of holds.release(owner)) {
      if (kind === "group") readGroups();
      else if (kind === "fader") readList("faders", () => cmd<ChannelFader[]>("fader.list"), applyRead.faders);
      else readGrandMaster();
    }
  };
  const refresh = useCallback(() => {
    readList("looks", () => cmd<Look[]>("look.list", { brief: true }), applyRead.looks);
    readGroups();
    readList("faders", () => cmd<ChannelFader[]>("fader.list"), applyRead.faders);
    readList("snapshots", () => cmd<{ id: string; name: string }[]>("snapshot.list"), applyRead.snapshots);
    readList("folders", () => cmd<{ folders: string[] }>("show.settings"), applyRead.folders);
  }, [applyRead, readGroups, readList]);
  useEffect(() => {
    refresh();
    readDashboards();
  }, [refresh, readDashboards]);
  useDomainEvents(["looks", "playback", "canvases", "groups", "faders", "settings", "snapshots", "songs", "show"], refresh);
  // an effective level read while the group still glided is stale (a fader left at 5 % kept showing
  // the 43 % it had half-way there): the topic announces the gliders still running, so a group that
  // leaves it has landed — read its effective level then, not once the last glide of the page ended
  const glided = useRef<string[]>([]);
  useEffect(() => {
    const now = Object.keys(glide.groups);
    if (glided.current.some((id) => !now.includes(id))) readGroups();
    glided.current = now;
  }, [glide.groups, readGroups]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // a window over the page (an editor, a question) has the keys, and so has a field being typed in
      if (windowOpen()) return;
      if (e.target instanceof HTMLElement && (e.target.matches("input, select, textarea") || e.target.isContentEditable)) return;
      if (edit && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (edit && e.key === "Escape") {
        setSelection([]);
        setTouchPick(null);
        return;
      }
      const n = Number(e.key);
      if (n >= 1 && n <= 9 && n <= dashboards.length && !drag.current) setCurrentId(dashboards[n - 1]!.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // a rule may ask before a look is launched (onViolation: confirm): the question, then again with the yes
  const run = (name: string, args: unknown = {}): Promise<unknown> => {
    return cmd(name, args).then(
      // what the server says of a launch (a partial look that nothing lights, a conflict): information, not an error
      (done) => (name === "look.go" && setNote(launchNotes(done as LookLaunch, t.subLooks).join(" · ")), done),
      async (e: ApiError | Error) => {
        if (e instanceof ApiError && e.detail?.confirm && (await askConfirm(t, e.message))) return run(name, { ...(args as object), confirm: true });
        setError(e.message);
      },
    );
  };
  const dash = dashboards[current];
  // the first tab read is the one chosen: one sorting before it, created elsewhere, does not take its place
  useEffect(() => {
    if (currentId === undefined && dash) setCurrentId(dash.id);
  }, [currentId, dash]);
  const canUndo = Boolean(dash && past.current.get(dash.id)?.length);
  const canRedo = Boolean(dash && future.current.get(dash.id)?.length);
  // the target pads' plan (T24): the venue's fixtures and zones, read once for all of them, only when there is one; the
  // XY pads' zone chips (T27, lot 4) read the same zones
  const hasTargetPad = Boolean(dash?.widgets.some((w) => w.kind === "target" || w.kind === "xy" || w.kind === "zones"));
  const [targetStage, setTargetStage] = useState<{ fixtures: PadFixture[]; zones: PadZone[] }>({ fixtures: [], zones: [] });
  const hasTargetPadRef = useRef(hasTargetPad);
  hasTargetPadRef.current = hasTargetPad;
  // stable: useDomainEvents keeps the function it was first given
  const readTargetStage = useCallback(() => {
    if (!hasTargetPadRef.current) return;
    void Promise.all([cmd<PadFixture[]>("venue.fixture.list"), cmd<PadZone[]>("stage.zone.list")]).then(([fixtures, zones]) => setTargetStage({ fixtures, zones }), () => undefined);
  }, []);
  useEffect(readTargetStage, [readTargetStage, hasTargetPad]);
  // what changes the fixtures or the zones (the same as a head's projected zones, stage.zone.project)
  useDomainEvents(TARGET_STAGE_CHANGES, readTargetStage);
  /** The aiming zones, as chips under the group pads (T27, lot 4). */
  const zoneChips = useMemo<ZoneChip[]>(() => targetStage.zones.flatMap((z) => (z.aim ? [{ id: z.id, name: z.name, color: z.aim.color }] : [])), [targetStage.zones]);
  const lookById = useMemo(() => new Map(looks.map((l) => [l.id, l])), [looks]);
  // a look deleted while its sheet is open: forget it, or a look put back under the same id would bring the sheet back
  useEffect(() => {
    if (previewing && !lookById.has(previewing.id)) setPreviewing(null);
  }, [previewing, lookById]);
  /** The exclusive sets (radio buttons): a look started releases the others of its set only. */
  const sets = useMemo<ExclusiveSet[]>(() => groups.filter((g) => g.exclusive).map((g) => ({ id: g.id, name: g.name, looks: g.members?.looks ?? [] })), [groups]);
  const setOf = (look: string | undefined) => sets.find((g) => look !== undefined && g.looks.includes(look));
  const groupById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

  /** Keeps the layout as it is, before a change (undo); a drag remembers once, at its first change of geometry. */
  const remember = () => {
    if (dash) push(clone(dash));
  };
  const replaceCurrent = (next: Dashboard) => setDashboards((ds) => ds.map((d) => (d.id === next.id ? next : d)));
  const undo = () => {
    if (drag.current) return cancelDrag(); // ⌘Z while a widget is held undoes that gesture, no earlier step
    if (!dash) return;
    const prev = past.current.get(dash.id)?.pop();
    if (!prev) return;
    stackOf(future.current, dash.id).push(clone(dash));
    replaceCurrent(prev);
  };
  const redo = () => {
    if (drag.current) return; // nothing to redo over a gesture under way
    if (!dash) return;
    const next = future.current.get(dash.id)?.pop();
    if (!next) return;
    stackOf(past.current, dash.id).push(clone(dash));
    replaceCurrent(next);
  };
  const update = (fn: (d: Dashboard) => Dashboard) => {
    if (edit && !dragging.current) remember();
    setDashboards((ds) => ds.map((d, i) => (i === current ? fn(d) : d)));
  };
  /**
   * A change made from the panel: always a step of its own to undo. Made while a finger holds a widget, it goes into what
   * that gesture would go back to as well: calling the gesture off then undoes only the gesture, and its drop, if the
   * widget moved, is the next step to undo after this one.
   */
  const updateFromPanel = (fn: (d: Dashboard) => Dashboard) => {
    const before = dragBefore.current;
    if (!edit || !before) return update(fn);
    push(before);
    dragBefore.current = fn(before);
    setDashboards((ds) => ds.map((d, i) => (i === current ? fn(d) : d)));
  };
  const updateWidget = (id: string, patch: Partial<Widget>) => {
    // nothing changes (an arrow at its limit): no step to undo
    const now = dash?.widgets.find((w) => w.id === id);
    if (now && (Object.keys(patch) as (keyof Widget)[]).every((k) => now[k] === patch[k])) return;
    updateWidgetNow(id, patch);
  };
  const updateWidgetNow = (id: string, patch: Partial<Widget>) => update((d) => ({ ...d, widgets: d.widgets.map((w) => (w.id === id ? { ...w, ...patch } : w)) }));
  /** A change from the right-click menu: applied and saved at once (no edit mode needed). */
  /** `on`: the widget the change is about. False when it could not be made (said). */
  const persist = (fn: (d: Dashboard) => Dashboard, on?: string): boolean => {
    if (!dash) return false;
    const base = latest(bookRef.current, dash, edit);
    if (!base) {
      setError(t.liveWidgets.deletedElsewhere);
      return false;
    }
    if (base !== dash) forget(dash.id); // its undo steps led to the version behind the server's: they would write it back
    if (on && !base.widgets.some((w) => w.id === on)) {
      replaceCurrent(base);
      setBook((b) => written(b, base)); // the server's own version, shown: nothing to write, and no draft
      setMenu(null);
      setError(t.liveWidgets.widgetDeletedElsewhere);
      return false;
    }
    const next = fn(base);
    replaceCurrent(next);
    void write(next);
    return true;
  };
  /** Writes one dashboard; false when refused (said), the tab a draft again. */
  const write = async (next: Dashboard): Promise<boolean> => {
    const before = bookRef.current;
    setBook((b) => written(b, next));
    writing.current++;
    try {
      await cmd("dashboard.put", { dashboard: next });
      return true;
    } catch (e) {
      setBook((b) => unwritten(b, next, before));
      setError((e as Error).message);
      if (!editRef.current) showRead.current = true; // no draft to keep: the screen goes back to what the server has
      return false;
    } finally {
      if (--writing.current === 0) readDashboards();
    }
  };
  /** Every tab edited is written, not only the one shown; editing ends once all are. */
  const save = async () => {
    for (const d of drafts(bookRef.current)) if (!(await write(d))) return;
    setEdit(false);
    setSelected(null);
    forget();
    readDashboards(true);
  };
  /** A new widget: where it is dropped (what is under it goes down), or under the others. */
  const addWidget = (kind: WidgetKind, at?: { x: number; y: number }, target?: string) => {
    if (!dash) return;
    const id = `${kind}-${Date.now().toString(36)}`;
    update((d) => ({ ...d, widgets: added(d, kind, id, at, target) }));
    setSelected(id);
  };
  /** The grid cell under a drop at (`x`, `y`) in client pixels, snapped. */
  const dropAt = (grid: HTMLElement, x: number, y: number) => {
    const r = grid.getBoundingClientRect();
    const rh = Number.parseFloat(getComputedStyle(grid).gridAutoRows) * SUB;
    return dropCell(x - r.left, y - r.top, r.width / (dash?.columns ?? 12), rh, step);
  };
  // a palette chip carried onto the grid: near an edge the page scrolls, progressively (usePointerCarry); dropped only
  // on the grid itself, not on what sticks over it once scrolled (the header, the pinned tools)
  const chip = usePointerCarry<PaletteItem>(gridRef, {
    drop: (x, y, item) => {
      const grid = gridRef.current;
      if (!grid || !edit || !grid.contains(document.elementFromPoint(x, y))) return;
      addWidget(item.kind, dropAt(grid, x, y), item.target);
    },
  });
  // ---- the edit tools, open or folded (« Outils »): measured open as edit mode opens, before the first paint, until a
  // choice is kept; never again while editing (folded, they would measure smaller and open again)
  const hasDash = dash !== undefined;
  const showTools = toolsOpen(toolsChoice, toolsAuto ?? true);
  useLayoutEffect(() => {
    if (!edit) {
      editStarted.current = false;
      return setToolsAuto(null);
    }
    if (!editStarted.current) {
      // the pointer read again as the edit starts, before the first paint: the settings' place and the measure follow it
      editStarted.current = true;
      const now = isTouchPrimary();
      if (now !== touch) return setTouch(now);
    }
    if (toolsChoice !== null || toolsAuto !== null) return;
    const bar = topRef.current?.querySelector<HTMLElement>(".bar");
    const tools = toolsRef.current;
    if (!bar || !tools) return; // the dashboard not read yet: measured once it is
    // their heights, not where they sit: the page may be scrolled, and unpinned they scroll with it
    setToolsAuto(toolsStartOpen(touch, bar.offsetHeight + tools.offsetHeight, window.innerHeight));
  }, [edit, toolsChoice, toolsAuto, hasDash, touch]);
  useLayoutEffect(() => {
    const at = scrollAtSwitch.current;
    // entering, the tools are first laid out open to be measured, then maybe folded: put back once they are settled
    if (at === null || (edit && toolsChoice === null && toolsAuto === null)) return;
    scrollAtSwitch.current = null;
    if (window.scrollY === at) return;
    window.scrollTo(window.scrollX, at);
    if (window.scrollY >= at || typeof ResizeObserver === "undefined") return;
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const stop = () => {
      grow.disconnect();
      window.clearTimeout(deadline);
      for (const type of inputs) window.removeEventListener(type, stop, true);
    };
    const grow = new ResizeObserver(() => {
      window.scrollTo(window.scrollX, at);
      if (window.scrollY >= at) stop();
    });
    grow.observe(document.documentElement);
    const deadline = window.setTimeout(stop, 1000);
    for (const type of inputs) window.addEventListener(type, stop, true);
    // no cleanup: the tools settling right after (a state change) must not end it; it ends by itself within a second
  }, [edit, toolsChoice, toolsAuto]);
  /** Open or fold the tools, kept on this device; not while a widget or a chip is held: nothing moves under the finger. */
  const toggleTools = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (holding || chip.carried || fingerDown || gridFingers.current.size > 0) return;
    // Safari gives a tapped button no focus: folded, a focused « Nom » would drop it to the page; it stays on the toggle
    focusOnTouch(e);
    revealTools.current = !showTools;
    setToolsChoice(!showTools);
  };
  // opened in a page scrolled down, unpinned tools would open above the window, out of sight: brought into view
  useEffect(() => {
    if (!revealTools.current || !showTools) return;
    revealTools.current = false;
    // their beginning, under what sticks at the top (scroll-padding-top): on a phone they are taller than the window
    if (!toolsPinned) toolsRef.current?.scrollIntoView({ block: "start" });
  }, [showTools, toolsPinned]);
  // ---- dashboards themselves: the current one is saved first, then the action applies
  const reloadDashboards = (select?: string) => {
    setCurrentId(select);
    readDashboards(true);
  };
  /** A dashboard put back from a former version: its draft gives way to it (the other tabs keep theirs). */
  const restoredVersion = (id: string) => {
    forget(id);
    setBook((b) => {
      const tab = b.list.find((d) => d.id === id);
      return tab ? written(b, tab) : b;
    });
    reloadDashboards(id);
  };
  const freeId = (base: string) => {
    let id = base;
    for (let i = 2; dashboards.some((d) => d.id === id); i++) id = `${base}-${i}`;
    return id;
  };
  const manage = async (action: "new" | "duplicate" | "generate" | "delete") => {
    if (!dash) return;
    try {
      // the tab shown is saved first, unless it changed elsewhere and was not edited here: it would be written over
      const b = bookRef.current;
      const server = latest(b, dash, true); // undefined: deleted elsewhere, writing it would bring it back
      const base = server ?? dash;
      if (server === dash && !(await write(dash))) return;
      if (action === "delete") {
        if (dashboards.length < 2 || !(await askConfirm(t, `${t.deleteDashboardConfirm} ${quoted(t, dash.name)}`, { danger: true, yes: t.delete }))) return;
        showRead.current = true; // this page's own change: shown, even if heard before it answers
        await cmd("dashboard.delete", { id: dash.id });
        forget(dash.id); // its id may be given to the next one, which has no past
        return reloadDashboards();
      }
      const id = freeId(action === "duplicate" ? `${dash.id}-copie` : action === "generate" ? "genere" : "dashboard");
      showRead.current = true;
      if (action === "new") await cmd("dashboard.put", { dashboard: { id, name: t.newDashboardName, columns: 12, widgets: [] } });
      if (action === "duplicate") await cmd("dashboard.put", { dashboard: { ...clone(base), id, name: `${base.name} (${t.copySuffix})` } });
      if (action === "generate") await cmd("dashboard.generate", { id, name: t.generatedDashboardName });
      reloadDashboards(id);
    } catch (e) {
      showRead.current = false;
      setError((e as Error).message);
    }
  };

  // « À confirmer » buttons (widgets/press.tsx): one button armed at a time on the page; a second press sooner than
  // CONFIRM_MIN_MS (a double click, a double tap, a held key) does not confirm
  const { armed, press: armPress } = useArm<() => void>();
  const confirmed = (id: string | undefined, fire: () => void) => {
    if (!id) return fire();
    armPress(id, fire)?.payload();
  };
  // a look's colours in a tooltip, under the mouse; not while arranging the widgets
  const hoverPeek = useHoverPeek(!edit && hoverPeekOn);
  /** What the widgets read and run: read once here for all of them. */
  const env: WidgetEnv = {
    edit,
    may,
    locked,
    run,
    onError: setError,
    state,
    tempo,
    song,
    songs,
    listsRead,
    glide,
    gm,
    setGm,
    holdLevel,
    releaseLevel,
    lookById,
    groupById,
    groupsRead: listsRead.groups,
    setGroups,
    faders,
    setFaders,
    snapshots,
    fixtureChannels,
    zoneChips,
    targetStage,
    stageBeams,
    knowledge,
    setOf,
    hoverPeek,
    previewFirst,
    preview: setPreviewing,
    armed,
    confirmed,
  };

  const tint = (w: Widget) => {
    const c = colorOf(w, (id) => lookById.get(id)?.swatch, positionColor);
    return c ? { className: " tinted", style: { "--wc": c, "--wc-text": textOn(c) } as React.CSSProperties } : { className: "", style: {} };
  };
  // the panel's widget, or its widgets: as selected, or as they were when a finger came down on the grid (fingerDown)
  const panelOf = fingerDown ? panelSelection : selection;
  const sel = panelOf.length === 1 ? dash?.widgets.find((w) => w.id === panelOf[0]) : undefined;
  // several selected: what they share is set for all of them at once (one step to undo)
  const many = panelOf.length > 1 ? (dash?.widgets.filter((w) => panelOf.includes(w.id)) ?? []) : [];
  /** What a widget can drive, per list; a list not read yet is null. */
  const targetLists: TargetLists = {
    looks: listsRead.looks ? looks : null,
    groups: listsRead.groups ? groups : null,
    faders: listsRead.faders ? faders : null,
    snapshots: listsRead.snapshots ? snapshots : null,
    sections: songs ? songs.flatMap((sg) => sg.sections.map((x) => ({ id: `${sg.id}:${x.id}`, name: t.liveWidgets.sectionOf.replace("{song}", () => sg.title).replace("{section}", () => x.name) }))) : null,
    targets: targetsLoaded ? targets : null,
    positions: positionsLoaded ? positions : null,
  };
  /** « Looks, Groupes illisibles : … . » */
  const readFailed = (lists: readonly ReadList[], message: string) => t.readFailed.replace("{lists}", () => lists.map((l) => t.readLists[l]).join(", ")).replace("{message}", () => sentence(message));
  const readStateOf = (list: ReadList) => {
    const read = readStates[list];
    return read && { reading: read.reading, why: read.failure && readFailed([list], read.failure.message) };
  };
  const listReadStates: TargetReadStates = {
    looks: readStateOf("looks"),
    groups: readStateOf("groups"),
    faders: readStateOf("faders"),
    snapshots: readStateOf("snapshots"),
    sections: { reading: songsRead.reading, why: songsRead.failure && t.liveWidgets.songsUnreadable.replace("{message}", () => sentence(songsRead.failure!)) },
  };
  /** « Relire » under a picker: every list again, the songs too. */
  const rereadAll = () => {
    refresh();
    songsRead.read();
  };
  const alert = alertLines(readStates);
  // not under a held widget: the warning takes a line above the grid, which would move under the finger
  const elsewhereShown = useRef<Dashboard[]>([]);
  if (!holding) elsewhereShown.current = edit ? changedElsewhere(book) : [];
  const elsewhere = elsewhereShown.current;
  const newer = waiting(book, edit);
  /**
   * When the signal showed and when it went: it lands on a setting, so for a moment a press aimed at that setting must
   * not reload, and the second press of a double one on « Recharger » must not flip the setting.
   */
  const newerSince = useRef(0);
  const newerGone = useRef(-SHEET_GUARD_MS);
  useLayoutEffect(() => {
    if (!newer) return;
    newerSince.current = performance.now();
    return () => void (newerGone.current = performance.now());
  }, [newer]);
  /**
   * A change made elsewhere is signalled on top of a display setting of the bar, which gives it its box: nothing is
   * reserved for it, and nothing moves nor wraps when it shows.
   */
  const underSignal = (setting: ReactElement) => (
    <span
      className={newer ? "dash-newer waiting" : "dash-newer"}
      onClickCapture={(e) => {
        if (!newer && performance.now() - newerGone.current < SHEET_GUARD_MS) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      {setting}
      {/* always there, empty: a live region must exist before what it says */}
      <span className="sr-only" role="status">
        {newer && t.liveWidgets.newerElsewhere}
      </span>
      {newer && (
        <button
          className="reload"
          title={t.liveWidgets.newerElsewhere}
          onClick={() => {
            if (performance.now() - newerSince.current < SHEET_GUARD_MS) return;
            focusBar();
            setError(""); // what was said about the version behind no longer holds
            readDashboards(true);
          }}
        >
          <span aria-hidden>⟳</span> {t.reload}
        </button>
      )}
    </span>
  );
  /** The removal offered back only on the dashboard it was made on. */
  const removedShown = Boolean(removed && dash && removed.dashboard === dash.id);
  // the removal said: « Annuler » takes the focus (the menu that had it is gone), so it is one key away
  useEffect(() => {
    if (!removedShown) return;
    focusGiven.current = true;
    undoButton.current?.focus();
    focusGiven.current = false;
  }, [removedShown]);
  /** Puts back the widget that was removed, and only it: what was changed since stays. The focus follows it. */
  const undoRemove = () => {
    const back = removed;
    setRemoved(null);
    setMessageHeld(false);
    if (!back || !dash || dash.id !== back.dashboard) return;
    persist((d) => restored(d, back.widget));
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-widget="${back.widget.id}"] button, [data-widget="${back.widget.id}"] input`)?.focus());
  };
  /** The bar's active tab (or its first button) gets the focus when what had it in the bar goes. */
  const focusBar = () => {
    const bar = topRef.current;
    (bar?.querySelector<HTMLElement>(".bar .tab.active") ?? bar?.querySelector<HTMLElement>(".bar button"))?.focus();
  };
  /** The alert has the focus (its « Relire »): once the lists are read it goes, and the focus stays in the bar. */
  const alertFocused = useRef(false);
  const alertShown = alert.length > 0;
  /** A read of a list the alert names is under way: its « Relire » waits for it. */
  const alertBusy = alert.some((line) => line.lists.some((l) => readStates[l]?.reading));
  useEffect(() => {
    if (alertShown || !alertFocused.current) return;
    alertFocused.current = false;
    focusBar();
  });
  // on the widgets the panel shows (`panelOf`), not a selection a finger changed meanwhile
  const patchMany = (fn: (w: Widget) => Partial<Widget> | undefined) => updateFromPanel((d) => ({ ...d, widgets: d.widgets.map((w) => (panelOf.includes(w.id) ? { ...w, ...fn(w) } : w)) }));
  /** The tab shown, changed without a step to undo of its own (a number still being typed). */
  const setCurrentDashboard = (fn: (d: Dashboard) => Dashboard) => setDashboards((ds) => ds.map((d, i) => (i === current ? fn(d) : d)));
  // the dashboard's settings: in the bar on a computer, where they have the room; folded with the tools on a touch screen,
  // whose bar must keep one row on an iPad upright. Kept together, so that one never sits alone on a line.
  const settings = dash && (
    <span className="dash-settings">
      <label className="inline" title={t.columnsHelp}>
        {t.columns}
        <ColumnsInput
          key={dash.id}
          value={dash.columns}
          onColumns={(columns, first) => (first ? update : setCurrentDashboard)((d) => ({ ...d, columns }))}
        />
      </label>
      <button
        title={t.autoColorsHelp}
        onClick={() => update((d) => ({ ...d, widgets: d.widgets.map((w) => (w.kind === "look" && !w.color ? { ...w, color: "auto" } : w)) }))}
      >
        {t.autoColors}
      </button>
    </span>
  );
  return (
    <div className="dashboards">
      <div ref={topRef} className={`dash-top${pinned ? " pinned" : ""}${edit ? " editing" : ""}`}>
      <section className="bar">
        {dashboards.map((d, i) => (
          <button key={d.id} className={i === current ? "tab active" : "tab"} data-draft={drafts(book).some((x) => x.id === d.id) || undefined} onClick={() => setCurrentId(d.id)}>
            {i < 9 ? `${i + 1}. ` : ""}
            {d.name}
          </button>
        ))}
        <span className="grow" />
        {edit ? (
          <>
            {dash && (
              <button className="tools-toggle" aria-expanded={showTools} aria-controls="dash-edit-tools" title={t.editToolsHelp} onClick={toggleTools}>
                <span aria-hidden>{showTools ? "▾" : "▸"}</span> {t.editTools}
              </button>
            )}
            <button className="icon" title={`${t.liveWidgets.undoLayout} (⌘Z)`} aria-label={t.liveWidgets.undoLayout} disabled={!canUndo} onClick={undo}>
              ↶
            </button>
            <button className="icon" title={`${t.redo} (⇧⌘Z)`} aria-label={t.redo} disabled={!canRedo} onClick={redo}>
              ↷
            </button>
            <button className={touchPick === "add" ? "toggle on" : "toggle"} aria-pressed={touchPick === "add"} title={t.pickAddHelp} onClick={() => setTouchPick(touchPick === "add" ? null : "add")}>
              {t.pickAdd}
            </button>
            <button className={touchPick === "frame" ? "toggle on" : "toggle"} aria-pressed={touchPick === "frame"} title={t.pickFrameHelp} onClick={() => setTouchPick(touchPick === "frame" ? null : "frame")}>
              {t.pickFrame}
            </button>
            {underSignal(
              <button className={snap ? "toggle on" : "toggle"} aria-pressed={snap} title={t.snapHelp} onClick={toggleSnap}>
                {t.snapGrid}
              </button>,
            )}
            {!touch && settings}
            <button className={toolsPinned ? "toggle pin icon on" : "toggle pin icon"} aria-pressed={toolsPinned} aria-label={t.pinTools} title={t.pinToolsHelp} onClick={() => setToolsPinned(!toolsPinned)}>
              📌
            </button>
            <button className="primary icon" title={t.liveWidgets.saveHelp} aria-label={t.liveWidgets.save} onClick={() => void save()}>
              ✔
            </button>
            <button
              className="icon"
              title={t.liveWidgets.leaveHelp}
              aria-label={t.liveWidgets.leave}
              onClick={() => void (async () => {
                // changes made since the last save are lost: asked first
                if (drafts(bookRef.current).length && !(await askConfirm(t, t.liveWidgets.leaveConfirm))) return;
                setEdit(false);
                setSelected(null);
                forget();
                readDashboards(true);
              })()}
            >
              ✕
            </button>
          </>
        ) : (
          <>
            {mouse && (
              <button className={hoverPeekOn ? "ghost on" : "ghost"} aria-pressed={hoverPeekOn} title={t.hoverPeekHelp} onClick={() => setHoverPeekOn(!hoverPeekOn)}>
                {t.hoverPeekToggle}
              </button>
            )}
            {may("commands:trigger") && (
              <button className={previewFirst ? "ghost on" : "ghost"} aria-pressed={previewFirst} title={t.previewFirstHelp} onClick={() => setPreviewFirst(!previewFirst)}>
                {t.previewFirstToggle}
              </button>
            )}
            {underSignal(
              <button className={freezeFast ? "ghost on" : "ghost"} aria-pressed={freezeFast} title={t.freezeFastHelp} onClick={() => setFreezeFast(!freezeFast)}>
                {t.freezeFastToggle}
              </button>,
            )}
            <button className={stageShown ? "ghost on" : "ghost"} title={t.liveStageHelp} aria-pressed={stageShown} onClick={toggleStage}>
              {t.liveStageToggle}
            </button>
            {stageShown && (
              <button className={stagePinned ? "ghost pin on" : "ghost pin"} aria-pressed={stagePinned} aria-label={t.pinStage} title={t.pinStageHelp} onClick={() => setStagePinned(!stagePinned)}>
                {stagePinned ? `📌 ${t.pinned}` : "📌"}
              </button>
            )}
            <button className={kiosk ? "ghost exit-kiosk" : "ghost icon"} title={kiosk ? t.liveWidgets.fullScreenExitHelp : t.fullScreenHelp} aria-label={kiosk ? t.liveWidgets.fullScreenExit : t.fullScreen} onClick={toggleKiosk}>
              {kiosk ? `⤡ ${t.liveWidgets.fullScreenExit}` : "⛶"}
            </button>
            {editor && (
              <button
                className="ghost icon"
                title={t.editLayoutHelp}
                aria-label={t.liveWidgets.editLayout}
                onClick={() => {
                  refresh(); // the lists the editor offers (looks, groups, faders) are read afresh
                  if (newer) readDashboards(true); // a draft starts from the server's version, not from one behind it
                  setEdit(true);
                }}
              >
                ✎
              </button>
            )}
          </>
        )}
        {!edit && !may("commands:trigger") && <span className="read-only-note">{t.liveWidgets.readOnly}</span>}
        {/* a draft whose dashboard changed elsewhere: kept, and said (always there while editing, a live region) */}
        {edit && (
          <div className="live-status" role="status">
            {elsewhere.length > 0 && <span className="warn">{t.liveWidgets.changedElsewhere.replace("{names}", () => elsewhere.map((d) => quoted(t, d.name)).join(", "))}</span>}
          </div>
        )}
        {/* what a command or a read said, and a removal that can be given back: on a line of its own, under the buttons,
            read out as it comes, and closed by its ✕ */}
        {/* always there, empty: a live region must exist before what it says */}
        <div
          className="live-status"
          role="status"
          onMouseEnter={() => setMessageHeld(true)}
          onMouseLeave={() => setMessageHeld(false)}
          onFocus={() => !focusGiven.current && setMessageHeld(true)}
          onBlur={() => setMessageHeld(false)}
        >
          {(error || note || removedShown) && (
            <>
              {error ? <span className="error">{error}</span> : (
                <>
                  {note && <span>{note}</span>}
                  {removedShown && <span>{t.liveWidgets.widgetRemoved}</span>}
                </>
              )}
              {!error && removedShown && (
                <button ref={undoButton} onClick={undoRemove}>
                  {t.liveWidgets.undoRemove}
                </button>
              )}
              <button className="ghost" aria-label={t.liveWidgets.closeMessage} title={t.liveWidgets.closeMessage} onClick={() => (error ? setError("") : (setNote(""), setRemoved(null)))}>
                ✕
              </button>
            </>
          )}
        </div>
        {/* the lists that could not be read: one alert, a line per message (a server away says it once for all), gone
            once they are read; closed by ✕, it comes back only if the failure changes */}
        {alertShown && (
          <ReadAlert
            lines={alert.map((line) => ({ key: line.lists.join(), text: readFailed(line.lists, line.message) }))}
            busy={alertBusy}
            onRetry={refresh}
            onClose={() => {
              // the focus stays in the bar, on its current tab, rather than falling to the page
              focusBar(); // leaving the alert, the focus resets `alertFocused` (its blur)
              setReadStates((s) => dismissed(s, alert.flatMap((line) => line.lists)));
            }}
            onFocus={() => (alertFocused.current = true)}
            // the focus left the alert; not when the window lost it (another app)
            onBlur={(e) => !e.currentTarget.contains(document.activeElement) && (alertFocused.current = false)}
          />
        )}
        {!edit && gamepadGeneration && gamepadShow && may("commands:position") && <LiveGamepad key={gamepadShow} role={role} generation={gamepadGeneration} show={gamepadShow} />}
      </section>

      {edit && dash && (
        <div ref={toolsRef} id="dash-edit-tools" className="edit-tools" hidden={!showTools}>
        <section className="dash-manage">
          <label className="inline">
            {t.dashboardName}
            <input aria-label={t.dashboardName} value={dash.name} onChange={(e) => update((d) => ({ ...d, name: e.target.value }))} />
          </label>
          <button onClick={() => void manage("new")}>+ {t.newDashboard}</button>
          <button onClick={() => void manage("duplicate")}>{t.duplicate}</button>
          <button title={t.generateDashboardHelp} onClick={() => void manage("generate")}>
            {t.generateDashboard}
          </button>
          <button className="ghost" disabled={dashboards.length < 2} onClick={() => void manage("delete")}>
            {t.delete}
          </button>
          {touch && settings}
          <div className="dash-history">
            <Versions key={dash.id} collection="dashboards" id={dash.id} onRestored={() => restoredVersion(dash.id)} />
            <RecentlyDeleted collections={["dashboards"]} onRestored={() => reloadDashboards(dash.id)} />
          </div>
        </section>
        <Palette looks={looks} snapshots={snapshots} positions={positions} search={paletteSearch} onSearch={setPaletteSearch} onAdd={(kind, target) => addWidget(kind, undefined, target)} carry={(item) => chip.source(item, { hold: true })} />
        </div>
      )}
      {chip.carried && (
        <div ref={chip.ghost} className="drag-ghost" aria-hidden>
          {chip.carried.name}
        </div>
      )}

      {edit && many.length > 1 && (
        <ManyEditor
          many={many}
          sets={editor ? sets : undefined}
          setOf={setOf}
          onPatch={patchMany}
          onSetPick={(ids, v) => void putInSet(ids, v).then(refresh, (e: Error) => setError(e.message))}
          onDeselect={() => setSelection([])}
          onRemove={() => {
            updateFromPanel((d) => ({ ...d, widgets: d.widgets.filter((w) => !panelOf.includes(w.id)) }));
            setSelection((s) => s.filter((id) => !panelOf.includes(id))); // a widget a finger holds meanwhile stays selected
          }}
        />
      )}
      {edit && sel && (
        <WidgetEditor
          w={sel}
          columns={dash?.columns ?? 12}
          step={step}
          reach={reach(dash?.widgets ?? [], sel.id)}
          lists={targetLists}
          readStates={listReadStates}
          onRetry={rereadAll}
          onPatch={(patch) => {
            if ((Object.keys(patch) as (keyof Widget)[]).every((k) => sel[k] === patch[k])) return; // nothing changes (an arrow at its limit): no step to undo
            updateFromPanel((d) => ({ ...d, widgets: d.widgets.map((w) => (w.id === sel.id ? { ...w, ...patch } : w)) }));
          }}
          onRemove={() => {
            updateFromPanel((d) => ({ ...d, widgets: d.widgets.filter((w) => w.id !== sel.id) }));
            setSelection((s) => s.filter((id) => id !== sel.id));
          }}
        />
      )}

      {stageShown && !edit && <LiveStagePanel pinned={stagePinned} beams={stageBeams} onBeams={setStageBeams} onError={setError} />}
      </div>
      <SubLookWarnings looks={looks} />
      {dash && (
        <div className={`dgrid-scroll${edit ? " editing" : ""}`} onPointerDownCapture={onGridFinger}>
        <div
          ref={gridRef}
          className={narrow && !edit ? "dgrid" : `dgrid fine${edit ? " editing" : ""}${edit && !snap ? " free" : ""}${edit && holding ? " holding" : ""}`}
          style={
            narrow && !edit
              ? undefined // the phone's columns are in styles.css: 4 upright, as many as fit sideways
              : ({ "--cols": dash.columns, gridTemplateColumns: `repeat(${dash.columns * SUB}, minmax(calc(var(--colmin) / ${SUB}), 1fr))`, minWidth: `calc(${dash.columns} * var(--colmin))`, ...(edit && holding ? { minHeight: `calc(var(--row) * ${heldRows})` } : {}) } as React.CSSProperties)
          }
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag} // the capture taken away (the system, a pen out of range): the drag is over
        >
          {(narrow && !edit ? [...dash.widgets].sort((a, b) => a.y - b.y || a.x - b.x) : dash.widgets).map((w) => (
            <div
              key={w.id}
              data-widget={w.id}
              className={`cell ${edit ? "editing" : ""} ${selection.includes(w.id) ? "selected" : ""}${tint(w).className}`}
              style={{
                ...tint(w).style,
                ...(narrow && !edit
                  ? ({ "--span4": `span ${Math.min(Math.ceil(w.w), 4)}`, "--spanfew": Math.ceil(w.w) >= 4 ? "1 / -1" : `span ${Math.ceil(w.w)}`, "--span8": `span ${Math.min(Math.ceil(w.w), 8)}`, gridRow: `span ${Math.ceil(w.h)}` } as React.CSSProperties) // the columns it takes: styles.css, by the phone's columns
                  : { gridColumn: `${Math.round(w.x * SUB) + 1} / span ${Math.round(w.w * SUB)}`, gridRow: `${Math.round(w.y * SUB) + 1} / span ${Math.round(w.h * SUB)}` }),
              }}
              onClickCapture={(e) => {
                // (the click that ends a finger's long press never comes here: holdTouch eats it at the window)
                if (!edit) return;
                e.stopPropagation();
                e.preventDefault();
                const next = pick(dash.widgets, selection, anchor.current, w, { add: e.metaKey || e.ctrlKey || touchPick === "add", frame: e.shiftKey || touchPick === "frame" });
                anchor.current = next.anchor;
                setSelection(next.selection);
              }}
              onContextMenu={(e) => {
                if (!editor) return;
                e.preventDefault();
                // a browser that opens the menu on a long press itself (Chrome): the finger's press opened it, its click is a ghost
                if (!presses.browserMenu(e) && edit) {
                  // in edit mode, the finger it names (or the only one down when it names none): never another finger's
                  const id = (e.nativeEvent as Partial<PointerEvent>).pointerId;
                  (typeof id === "number" ? editHolds.get(id) : editHolds.size === 1 ? [...editHolds.values()][0] : undefined)?.fired();
                }
                refresh();
                setMenu({ id: w.id, x: e.clientX, y: e.clientY });
              }}
              onPointerDown={(e) => {
                if (edit) return startDrag(e, w, "move");
                if (!editor || e.pointerType !== "touch" || !(holdable(w) || (holdableOffTrack(w) && !(e.target as Element).closest(".track, button, input")))) return;
                presses.start(e, (at) => {
                  refresh();
                  setMenu({ id: w.id, ...at });
                });
              }}
              onPointerMove={presses.move}
              onPointerUp={presses.end}
              onPointerCancel={presses.end}
            >
              <WidgetView w={w} env={env} />
              {edit && CORNERS.map((c) => <span key={c} className={`handle ${c}`} aria-hidden onPointerDown={(e) => startDrag(e, w, c)} />)}
            </div>
          ))}
        </div>
        {/* while editing, a finger on a widget moves it: this strip, kept on the right, scrolls */}
        {edit && <div className="scroll-gutter" title={t.scrollGutter} aria-hidden />}
        </div>
      )}
      {/* under the grid: the safety bar stays at the top, where the hand looks for it */}
      {!edit && !kiosk && <GettingStarted role={role} looks={looks.length} dashboards={dashboards} current={dash} onDashboard={() => readDashboards(true)} />}
      {hoverPeek.node}
      {previewing && lookById.get(previewing.id) && (
        <PreviewBeforeLaunch
          lookId={previewing.id}
          name={previewing.name}
          danger={lookById.get(previewing.id)!.danger}
          manualOnly={lookById.get(previewing.id)!.manualOnly}
          onCancel={() => setPreviewing(null)}
          onLaunch={() => {
            // the sheet goes first, so the rule dialog of the browser does not pile onto it
            const { fire } = previewing;
            setPreviewing(null);
            fire();
          }}
        />
      )}
      {menu && dash?.widgets.some((w) => w.id === menu.id) && (
        <WidgetMenu
          key={menu.id}
          widget={dash.widgets.find((w) => w.id === menu.id)!}
          at={menu}
          lists={targetLists}
          smoothed={{ groups: listsRead.groups ? groups : null, faders: listsRead.faders ? faders : null }}
          readStates={listReadStates}
          onRetry={rereadAll}
          exclusives={editor ? sets : undefined}
          onGroupsChange={refresh}
          onChange={(patch) => void persist((d) => ({ ...d, widgets: d.widgets.map((w) => (w.id === menu.id ? { ...w, ...patch } : w)) }), menu.id)}
          onRemove={() => {
            const removedWidget = dash?.widgets.find((w) => w.id === menu.id);
            const done = persist((d) => ({ ...d, widgets: d.widgets.filter((w) => w.id !== menu.id) }), menu.id);
            if (done && dash && removedWidget) setRemoved({ dashboard: dash.id, widget: removedWidget });
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
          onAdvanced={(kind, id) => {
            advancedFrom.current = menu.id; // the widget it was opened from: the focus comes back to it
            setMenu(null);
            const fail = (e: Error) => setError(e.message);
            if (kind === "look") void cmd<LookDraft>("look.get", { id }).then(setEditingLook, fail); // the list is brief: the editor needs the whole look
            else if (kind === "group") void cmd<GroupDraft[]>("group.list").then((l) => setEditingGroup(l.find((g) => g.id === id) ?? null), fail);
            else void cmd<FaderDraft[]>("fader.list").then((l) => setEditingFader(l.find((f) => f.id === id) ?? null), fail);
          }}
        />
      )}
      <AdvancedEditors
        look={editingLook}
        group={editingGroup}
        fader={editingFader}
        looks={looks}
        groups={groups}
        faders={faders}
        namedFolders={namedFolders}
        returnFocus={() => (advancedFrom.current ? document.querySelector<HTMLElement>(`[data-widget="${CSS.escape(advancedFrom.current)}"] :is(button:not(:disabled), input, select)`) : null)}
        onClose={(kind) => {
          if (kind === "look") setEditingLook(null);
          else if (kind === "group") setEditingGroup(null);
          else setEditingFader(null);
          refresh();
        }}
      />
    </div>
  );
}

/**
 * The number of columns as typed: kept as text, applied as soon as it reads as 4 to 64, brought into those bounds when
 * the field is left (or Enter pressed); an emptied field changes nothing. `first`: the first change of this typing (one
 * step to undo for the whole of it).
 */
function ColumnsInput({ value, onColumns }: { value: number; onColumns: (columns: number, first: boolean) => void }): ReactElement {
  const [text, setText] = useState<string | null>(null);
  const applied = useRef(false);
  const apply = (columns: number) => {
    if (columns === value) return;
    onColumns(columns, !applied.current);
    applied.current = true;
  };
  const commit = () => {
    const n = Math.round(Number(text));
    if (text !== null && text.trim() !== "" && Number.isFinite(n)) apply(Math.max(4, Math.min(64, n)));
    setText(null);
    applied.current = false;
  };
  return (
    <input
      type="number"
      min={4}
      max={64}
      value={text ?? value}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (Number.isInteger(n) && n >= 4 && n <= 64) apply(n);
      }}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}
