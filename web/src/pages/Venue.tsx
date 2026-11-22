import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { can, cmd, lightState } from "../api";
import { useMe, useNav, useShowSession } from "../app-context";
import { useT } from "../i18n-context";
import { useDomainEvents } from "../hooks/useTopic";
import { useMotionLock } from "../hooks/useMotionLock";
import { stricter } from "../motionLock";
import { jumpTo, labelOf, slug, uniqueId } from "../util";
import { AIM_COLOR, StagePlan, type DrawnZone, type PlanFixture, type PlanZone } from "../components/StagePlan";
import { Calibration } from "../components/Calibration";
import { SharedSights } from "../components/SharedSights";
import { RulesPanel } from "../components/RulesPanel";
import { FixtureMenu, type MarkedFixture } from "../components/FixtureMenu";
import { EditFixtureDefinition, type FixtureDefinitionTarget } from "../components/EditFixtureDefinition";
import { FixtureModePreview } from "../components/FixtureModePreview";
import { PhysicalModeDialog, PhysicalModeStatus, type PhysicalModeFixture, type PhysicalModeReview } from "../components/PhysicalMode";
import { hasQxfFile, QxfExport } from "../components/QxfExport";
import { ZoneMenu } from "../components/ZoneMenu";
import { confirmDelete } from "../components/confirmDelete";
import { CanvasEditor } from "../components/CanvasEditor";
import { TargetsPanel } from "../components/TargetsPanel";
import { useTargets } from "../hooks/useTargets";
import { RecentlyDeleted } from "../components/Versions";
import { rectPolygon } from "../zone-shape";
import { useContextMenu } from "../components/menu";
import { APPROXIMATE_POSITION_METRES } from "../../../src/plugins/light/venue/placement-uncertainty";
import { metresText } from "../target-status";

interface Def {
  manufacturer: string;
  model: string;
  type: string;
  modes: { name: string; channels: number; heads: number }[];
}
interface Fixture extends PhysicalModeFixture, Pick<MarkedFixture, "reset"> {
  manufacturer: string;
  model: string;
  /** Patched under a model that is an alias (T20b): the definition and mode it really plays. */
  resolvesAs?: { manufacturer: string; model: string; mode: string };
  mode: string;
  definition?: FixtureDefinitionTarget;
  role?: string;
  target?: string;
  mount?: string;
  position?: PlanFixture["position"];
  /** Pan or tilt channels in its definition: the invert switches live on these only. */
  movable?: boolean;
  /** A moving head's orientation (venue.fixture.list); the inversions show as badges in the patch. */
  orientation?: { yaw: number; pitch?: number; roll?: number; invertPan?: boolean; invertTilt?: boolean };
  color?: string;
  /** Its own corrections (venue/overrides.ts): enabled fadeable tracks (T5) show as a badge in the patch. */
  overrides?: { tracks?: { enabled?: boolean } };
  /** Its DMX footprint, as the server resolves its mode; missing without its definition or mode. */
  channels?: number;
}
interface Canvas {
  id: string;
  name: string;
  topology: string;
  cells: number;
}
type Zone = PlanZone;

interface VenueRow {
  id: string;
  fixtures: number;
  shows: string[];
  shared: boolean;
  active: boolean;
  /** Shows whose show.json cannot be read, left out of every venue (they may play on this one). */
  warning?: string;
}
interface ShowRow {
  id: string;
  name: string;
  active: boolean;
}

export function VenuePage(): ReactElement {
  const t = useT();
  const nav = useNav();
  const me = useMe();
  const showSession = useShowSession();
  const activeSession = useRef(showSession);
  // A save can finish after changing the venue. Read the active session when it asks to refresh.
  useLayoutEffect(() => { activeSession.current = showSession; }, [showSession]);
  const [fixturesSession, setFixturesSession] = useState<string>();
  const currentSession = fixturesSession === showSession ? fixturesSession : undefined;
  const canWrite = me !== null && can(me, "show:write");
  const [surveyOpened, setSurveyOpened] = useState(false);
  const lockView = useMotionLock();
  const [library, setLibrary] = useState<Def[]>([]);
  const [fixtures, setFixtures] = useState<Fixture[]>([]);
  const [physicalReview, setPhysicalReview] = useState<PhysicalModeReview | null>(null);
  const [definitionTarget, setDefinitionTarget] = useState<{ target: FixtureDefinitionTarget; showSession: string }>();
  const patchHeading = useRef<HTMLHeadingElement>(null);
  const [canvases, setCanvases] = useState<Canvas[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  /** The show's 3D targets (T24): drawn on the plan, managed in « Cibles » under it. */
  const { targets, refresh: refreshTargets } = useTargets();
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState({ name: "", def: "", mode: "", universe: 1, address: 1, role: "" });
  const [canvasDraft, setCanvasDraft] = useState({ name: "", topology: "line", fixtures: [] as string[] });
  /** The canvas open in its editor (T13). */
  const [editingCanvas, setEditingCanvas] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** The zone whose right-click menu is open, and where. */
  const [zoneMenu, setZoneMenu] = useState<{ id: string; x: number; y: number; before?: number } | null>(null);
  /** A zone just drawn on the plan (T27), asking its name and settings before it is created, and where. */
  const [newZone, setNewZone] = useState<(DrawnZone & { x: number; y: number; before?: number; reopen: () => void }) | null>(null);
  /** Said after a forced delete: what named the zone now names nothing (a rule, a mapping). */
  const [notice, setNotice] = useState("");
  const rowMenu = useContextMenu<string>((at, id) => setMenu({ id, ...at }));
  /** Shift+F10 or the context-menu key on a focused row (or a fixture of the plan): the same menu, by the element. */
  const keyMenu = (id: string) => (e: ReactKeyboardEvent<Element>) => {
    if (!((e.shiftKey && e.key === "F10") || e.key === "ContextMenu")) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ id, x: r.left + 16, y: r.bottom });
  };
  /** How many universes the output has: the menu refuses a move beyond them before the server does. */
  const [universes, setUniverses] = useState<number | undefined>(undefined);
  useEffect(() => void lightState().then((s) => setUniverses(s.universes), () => undefined), []);
  /** « Placer la sélection »: the checked fixtures, in the order they were checked, along a zone edge. */
  const [arrangeDraft, setArrangeDraft] = useState({ zone: "", edge: "front", height: "", facing: "" });
  /** A rectangular zone: width × depth, centred on x, its front edge at y (metres; x towards cour, y upstage). */
  const [zoneDraft, setZoneDraft] = useState({ name: "", type: "stage", width: "", depth: "", x: "0", y: "0", floor: "0", protected: false, noAim: false });
  const addZone = () => {
    const [w, d, x, y] = [Number(zoneDraft.width), Number(zoneDraft.depth), Number(zoneDraft.x) || 0, Number(zoneDraft.y) || 0];
    const polygon = rectPolygon(w, d, x, y);
    const zone = { id: uniqueId(slug(zoneDraft.name, "zone"), zones.map((z) => z.id)), name: zoneDraft.name, type: zoneDraft.type, polygon, floorHeight: Number(zoneDraft.floor) || 0, protected: zoneDraft.protected, noAim: zoneDraft.noAim };
    void run("stage.zone.put", { zone }).then(() => (setZoneDraft({ ...zoneDraft, name: "" }), refresh()));
  };
  /** « Zone n »: the first number no zone of that name takes yet. */
  const nextZoneName = () => {
    const names = new Set(zones.map((z) => z.name));
    let n = 1;
    while (names.has(`${t.zoneDraw.defaultName} ${n}`)) n++;
    return `${t.zoneDraw.defaultName} ${n}`;
  };
  const size = (z: Zone) => {
    const xs = z.polygon.map((p) => p[0]);
    const ys = z.polygon.map((p) => p[1]);
    const m = (v: number) => Math.round(v * 10) / 10;
    return `${m(Math.max(...xs) - Math.min(...xs))} × ${m(Math.max(...ys) - Math.min(...ys))} m${z.floorHeight ? `, ${t.floorAt} ${z.floorHeight} m` : ""}`;
  };
  /** The fixture held on the plan: the calibration box opens it. */
  const [heldId, setHeldId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [venueRows, setVenueRows] = useState<VenueRow[]>([]);
  const [showRows, setShowRows] = useState<ShowRow[]>([]);
  /** The show's looks, for those allowed into a zone closed to moving heads. */
  const [lookNames, setLookNames] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => void cmd<{ id: string; name: string }[]>("look.list").then(setLookNames, () => undefined), []);
  /** Fixtures sharing DMX channels (venue.patch.check), by fixture id: the others' messages. */
  const [overlaps, setOverlaps] = useState<Record<string, string[]>>({});
  /** Fixtures whose .qxf is not in the library (their channels are not decoded). */
  const [undefinedFixtures, setUndefinedFixtures] = useState<Set<string>>(new Set());

  const fixtureRead = useRef(0);
  const refresh = useCallback(() => {
    const requestSession = activeSession.current;
    const request = ++fixtureRead.current;
    if (requestSession) {
      void cmd<Fixture[]>("venue.fixture.list", {}, { showSession: requestSession }).then((list) => {
        if (request !== fixtureRead.current) return;
        setFixtures(list);
        setFixturesSession(requestSession);
      }, (e: Error) => {
        if (request === fixtureRead.current) setError(e.message);
      });
    }
    void cmd<{ overlaps: { a: string; b: string; message: string }[]; missingDefinitions: { id: string }[] }>("venue.patch.check")
      .then(({ overlaps: list, missingDefinitions }) => {
        setUndefinedFixtures(new Set(missingDefinitions.map((m) => m.id)));
        const by: Record<string, string[]> = {};
        for (const o of list) for (const id of [o.a, o.b]) (by[id] ??= []).push(o.message);
        setOverlaps(by);
      })
      .catch(() => undefined);
    void cmd<Canvas[]>("venue.canvas.list").then(setCanvases).catch(() => undefined);
    void cmd<Zone[]>("stage.zone.list").then(setZones).catch(() => undefined);
    void cmd<VenueRow[]>("venue.list").then(setVenueRows).catch((e: Error) => setError(e.message));
    void cmd<ShowRow[]>("show.list").then(setShowRows).catch(() => undefined);
  }, []);
  const libraryRead = useRef(0);
  const loadLibrary = useCallback(() => {
    const request = ++libraryRead.current;
    void cmd<Def[]>("venue.library", { forPatch: true }).then((defs) => {
      if (request === libraryRead.current) setLibrary(defs);
    }, () => undefined);
  }, []);
  useEffect(() => {
    refresh();
    loadLibrary();
  }, [refresh, loadLibrary, showSession]);
  useDomainEvents(["patch", "canvases", "zones", "show", "shows", "definitions", "machine"], refresh);
  useDomainEvents(["definitions", "show"], loadLibrary);
  const run = (name: string, args: unknown) => cmd(name, args).catch((e: Error) => setError(e.message));
  /** The open venue's row (venue.list), and the other shows that play on it. */
  const openVenue = useMemo(() => venueRows.find((v) => v.active), [venueRows]);
  const sharedShows = useMemo(
    () =>
      openVenue?.shared
        ? openVenue.shows
            .filter((id) => !showRows.find((s) => s.id === id)?.active)
            .map((id) => showRows.find((s) => s.id === id)?.name ?? id)
        : [],
    [openVenue, showRows],
  );
  /** The shared-venue warning for a delete (other shows lose the fixture too); empty when the venue is the open show's alone. */
  const sharedWarning = (question = t.deleteSharedConfirm) => (openVenue?.shared ? `${t.sharedVenue} ${sharedShows.join(", ")}\n${question}` : undefined);
  /** Deleting a zone says what still uses it (a fixture aiming at it, a rule, a mapping) and is forced only on that yes (T27, Q4). */
  const deleteZone = (z: Zone) =>
    confirmDelete("zone", z.id, z.name, t, sharedWarning(t.zoneAim.deleteShared), { usedBy: t.zoneAim.usedBy, anyway: t.zoneAim.deleteAnyway, forced: t.zoneAim.deleteUnchecked }, (r) => setNotice((r as { warning?: string }).warning ?? "")).then(
      (done) => {
        if (done) refresh();
        return done;
      },
      (e: Error) => (setError(e.message), false),
    );
  /** Rejects with the server's refusal: the menu shows it inside, the ✕ on the page. */
  const deleteFixture = (f: Fixture) => confirmDelete("fixture", f.id, f.name, t, sharedWarning()).then((done) => { if (done) refresh(); return done; });
  // the fixture of the open menu deleted meanwhile (another device, the AI): said, and the menu closed
  useEffect(() => {
    if (menu && !fixtures.some((f) => f.id === menu.id)) {
      setMenu(null);
      setError(t.fixtureGone);
    }
  }, [fixtures, menu, t]);

  const shown = useMemo(() => library.filter((d) => `${d.manufacturer} ${d.model}`.toLowerCase().includes(search.toLowerCase())).slice(0, 50), [library, search]);
  const def = library.find((d) => `${d.manufacturer}|${d.model}` === draft.def);
  const mode = def?.modes.find((m) => m.name === draft.mode)?.name ?? "";
  const reviewedFixture = physicalReview && fixtures.find((fixture) => fixture.id === physicalReview.id);
  const nextAddress = (universe: number) => {
    const used = fixtures.filter((f) => f.universe === universe);
    return used.reduce((m, f) => Math.max(m, f.address + (f.channels ?? 1)), 1);
  };

  return (
    <div className="venue">
      {error && (
        <p className="error" onClick={() => setError("")}>
          {error}
        </p>
      )}
      {notice && (
        <p className="warn" role="status" onClick={() => setNotice("")}>
          {notice}
        </p>
      )}
      {openVenue?.warning && (
        <p className="warn" role="status">
          {openVenue.warning}
        </p>
      )}
      {openVenue?.shared && (
        <p className="hint">
          {t.sharedVenue} {sharedShows.join(", ")}{" "}
          <button
            className="ghost"
            onClick={() => confirm(t.detachConfirm) && void run("show.venue.detach", {}).then(refresh)}
          >
            {t.detach}
          </button>
        </p>
      )}
      <nav className="jump" aria-label={t.onThisPage}>
        <a href="#venue-patch" onClick={(e) => jumpTo(e, "venue-patch")}>{t.patch}</a>
        <a href="#venue-stage" onClick={(e) => jumpTo(e, "venue-stage")}>{t.stagePreview}</a>
        <a href="#venue-targets" onClick={(e) => jumpTo(e, "venue-targets")}>{t.targets.title}</a>
        <a href="#venue-rules" onClick={(e) => jumpTo(e, "venue-rules")}>{t.rulesTitle}</a>
      </nav>
      <div className="cols" id="venue-patch">
        <section>
          <h2 ref={patchHeading} tabIndex={-1}>{t.patch} ({fixtures.length})</h2>
          {fixtures.length === 0 && <p className="hint">{t.noPatchYet}</p>}
          <table className="listing">
            <thead>
              <tr>
                <th title={t.inNewCanvas} />
                <th>{t.cols.patchName}</th>
                <th>{t.cols.patchMode}</th>
                <th>{t.cols.patchAddress}</th>
                <th>{t.cols.patchRole}</th>
                <th>{t.cols.patchInstalled}</th>
                <th>{t.cols.patchDelete}</th>
              </tr>
            </thead>
            <tbody>
              {[...fixtures]
                .sort((a, b) => a.universe - b.universe || a.address - b.address || a.name.localeCompare(b.name)) /* as on a console: by address */
                .map((f) => (
                <tr key={f.id} className={[overlaps[f.id] ? "conflict" : "", f.absent ? "absent" : ""].filter(Boolean).join(" ") || undefined} title={t.fixtureMenuHint} tabIndex={0} onKeyDown={keyMenu(f.id)} {...rowMenu(f.id)}>
                  <td>
                    <input type="checkbox" aria-label={`${t.inNewCanvas} ${f.name}`} checked={canvasDraft.fixtures.includes(f.id)} onChange={(e) => setCanvasDraft((c) => ({ ...c, fixtures: e.target.checked ? [...c.fixtures, f.id] : c.fixtures.filter((x) => x !== f.id) }))} />
                  </td>
                  <td>
                    {f.color && <span className="swatch-dot" style={{ background: f.color }} aria-hidden />}
                    {f.name}
                    {(() => {
                      const o = f.orientation;
                      const axes = [o?.invertPan ? "X" : "", o?.invertTilt ? "Y" : ""].filter(Boolean).join("·");
                      if (!axes) return null;
                      return (
                        <span className="badge invert" title={[o?.invertPan ? t.invertPanLabel : "", o?.invertTilt ? t.invertTiltLabel : ""].filter(Boolean).join(" + ")}>
                          ⇄ {axes}
                        </span>
                      );
                    })()}
                    {(() => {
                      // « Figer les lyres » (T26): its effective level, the stricter of its own and the global lock
                      if (!f.movable || f.absent || !lockView) return null;
                      const level = stricter(lockView.lock.heads[f.id] ?? "off", lockView.lock.level);
                      if (level === "off") return null;
                      return (
                        <span className="badge lock" data-level={level} data-testid="patch-lock" role="img" title={t.motionLock.patchBadge[level]} aria-label={t.motionLock.patchBadge[level]}>
                          {level === "hard" ? "🔒🔒" : "🔒"}
                        </span>
                      );
                    })()}
                    {f.position?.uncertainty && Math.max(f.position.uncertainty.xy, f.position.uncertainty.z) > APPROXIMATE_POSITION_METRES && (
                      <span className="badge approximate" data-testid="patch-approximate">
                        {t.sharedSights.quickApprox.replace("{value}", metresText(Math.hypot(f.position.uncertainty.xy, f.position.uncertainty.z), t.decimalMark))}
                      </span>
                    )}
                    {f.overrides?.tracks?.enabled && (
                      <span className="badge tracks" role="img" title={t.tracksBadge} aria-label={t.tracksBadge}>
                        ∿
                      </span>
                    )}
                  </td>
                  <td>
                    <small>
                      {f.manufacturer} {f.model} · {f.mode}
                      {f.resolvesAs && <span className="aliased"> {t.libraryPage.patchedAs.replace("{model}", `${f.resolvesAs.manufacturer} ${f.resolvesAs.model}`)}</span>}
                    </small>
                    {undefinedFixtures.has(f.id) && (
                      <span className="badge conflict" title={t.noDefinitionHelp}>
                        {" "}
                        {t.noDefinition}
                      </span>
                    )}
                    <PhysicalModeStatus fixture={f} canWrite={canWrite} onOpen={setPhysicalReview} />
                    {canWrite && f.definition && (
                      <button type="button" className="ghost fixture-definition-action" aria-haspopup="dialog"
                        aria-label={t.definitionEditor.editDefinitionOf.replace("{name}", () => f.name)}
                        disabled={!currentSession}
                        onClick={() => {
                          if (f.definition && currentSession) setDefinitionTarget({ target: f.definition, showSession: currentSession });
                        }}>
                        {t.definitionEditor.editDefinition}
                      </button>
                    )}
                  </td>
                  <td className="nowrap" title={overlaps[f.id]?.join("\n")}>
                    U{f.universe}.{f.address}
                    {overlaps[f.id] && <span className="badge conflict"> ⚠ {t.overlapBadge}</span>}
                  </td>
                  <td>{f.role}</td>
                  <td>
                    <input type="checkbox" title={t.installedHelp} aria-label={`${t.installed} ${f.name}`} checked={!f.absent} onChange={(e) => void run("venue.fixture.presence", { fixtures: [f.id], present: e.target.checked })} />
                  </td>
                  <td>
                    <button className="ghost" title={t.delete} aria-label={`${t.delete} ${f.name}`} onClick={() => void deleteFixture(f).catch((e: Error) => setError(e.message))}>
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {definitionTarget && (
            <EditFixtureDefinition {...definitionTarget} onClose={() => setDefinitionTarget(undefined)} onSaved={refresh} />
          )}
          {physicalReview && (
            <PhysicalModeDialog
              review={physicalReview}
              current={reviewedFixture ?? undefined}
              canWrite={canWrite}
              onClose={() => {
                setPhysicalReview(null);
                if (!canWrite || !reviewedFixture?.physicalMode || reviewedFixture.physicalMode.status === "unavailable" || reviewedFixture.absent) {
                  requestAnimationFrame(() => patchHeading.current?.focus());
                }
              }}
              onRefresh={refresh}
              onSaved={(physicalMode) => {
                setFixtures((list) => list.map((fixture) =>
                  fixture.id === physicalReview.id && fixture.physicalMode?.status !== "unavailable" && fixture.physicalMode?.signature === physicalReview.physicalMode.signature
                    ? { ...fixture, physicalMode }
                    : fixture,
                ));
                refresh();
              }}
            />
          )}
          {menu &&
            (() => {
              const f = fixtures.find((x) => x.id === menu.id);
              return f ? (
                <FixtureMenu
                  key={f.id}
                  fixture={f}
                  overlaps={overlaps[f.id] ?? []}
                  at={menu}
                  universes={universes}
                  onSaved={refresh}
                  onDelete={() => deleteFixture(f)}
                  onGone={() => (setMenu(null), setError(t.fixtureGone), refresh())}
                  onClose={() => setMenu(null)}
                />
              ) : null;
            })()}
          <div className="editor">
            <input placeholder={t.name} value={canvasDraft.name} onChange={(e) => setCanvasDraft({ ...canvasDraft, name: e.target.value })} />
            <select aria-label={t.canvasShape} value={canvasDraft.topology} onChange={(e) => setCanvasDraft({ ...canvasDraft, topology: e.target.value })}>
              {(["line", "line-mirror", "ring"] as const).map((k) => (
                <option key={k} value={k}>
                  {t.topologies[k]}
                </option>
              ))}
            </select>
            <button
              disabled={!canvasDraft.name || canvasDraft.fixtures.length === 0}
              onClick={() =>
                // a canvas of that name is edited, never rebuilt over: looks may play on its cells
                canvases.some((c) => c.id === slug(canvasDraft.name))
                  ? setError(t.canvasEditor.exists)
                  : void run("venue.canvas.auto", { id: slug(canvasDraft.name), name: canvasDraft.name, topology: canvasDraft.topology, fixtures: canvasDraft.fixtures })
              }
            >
              {t.makeCanvas} ({canvasDraft.fixtures.length})
            </button>
          </div>
          {zones.length > 0 && (
            <div className="editor arrange" title={t.arrangeHelp}>
              <span className="hint">{t.arrangeTitle}</span>
              <select aria-label={t.zones} value={arrangeDraft.zone} onChange={(e) => setArrangeDraft({ ...arrangeDraft, zone: e.target.value })}>
                <option value="">{t.zones}…</option>
                {zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name}
                  </option>
                ))}
              </select>
              <select aria-label={t.arrangeEdge} value={arrangeDraft.edge} onChange={(e) => setArrangeDraft({ ...arrangeDraft, edge: e.target.value })}>
                {(["front", "back", "houseLeft", "houseRight", "middle"] as const).map((k) => (
                  <option key={k} value={k}>
                    {t.edges[k]}
                  </option>
                ))}
              </select>
              <input type="number" min={0} max={30} step={0.1} aria-label={t.arrangeHeight} placeholder={t.arrangeHeight} value={arrangeDraft.height} onChange={(e) => setArrangeDraft({ ...arrangeDraft, height: e.target.value })} />
              <select aria-label={t.facingLabel} value={arrangeDraft.facing} onChange={(e) => setArrangeDraft({ ...arrangeDraft, facing: e.target.value })}>
                <option value="">{t.facingKeep}</option>
                {(["audience", "upstage", "houseLeft", "houseRight", "ceiling", "floor"] as const).map((k) => (
                  <option key={k} value={k}>
                    {t.facingLabel}{t.colon} {t.facings[k]}
                  </option>
                ))}
              </select>
              <button
                disabled={!arrangeDraft.zone || canvasDraft.fixtures.length === 0}
                onClick={() =>
                  void run("venue.fixture.arrange", {
                    fixtures: canvasDraft.fixtures,
                    zone: arrangeDraft.zone,
                    edge: arrangeDraft.edge,
                    ...(arrangeDraft.height !== "" ? { height: Number(arrangeDraft.height) } : {}),
                    ...(arrangeDraft.facing ? { facing: arrangeDraft.facing } : {}),
                  }).then(refresh)
                }
              >
                {t.arrange} ({canvasDraft.fixtures.length})
              </button>
            </div>
          )}
          <h2>{t.canvases}</h2>
          <ul>
            {canvases.map((c) => (
              <li key={c.id} className="canvas-row">
                {c.name} <small>({labelOf(t.topologies, c.topology)}, {c.cells})</small>{" "}
                <button className="ghost" aria-label={`${t.canvasEditor.open} ${c.name}`} onClick={() => setEditingCanvas(c.id)}>
                  ✎ {t.canvasEditor.open}
                </button>
                <button className="ghost" title={`${t.delete} ${c.name}`} aria-label={`${t.delete} ${c.name}`} onClick={() => void confirmDelete("canvas", c.id, c.name, t).then((done) => done && refresh(), (e: Error) => setError(e.message))}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
          <RecentlyDeleted collections={["canvases"]} onRestored={refresh} />
          {editingCanvas && (
            <CanvasEditor
              id={editingCanvas}
              fixtures={fixtures}
              onClose={() => {
                setEditingCanvas(null);
                refresh();
              }}
            />
          )}
          <h2>{t.zones}</h2>
          <ul>
            {zones.map((z) => (
              <li key={z.id}>
                {z.name} <small>({labelOf(t.zoneTypes, z.type)} · {size(z)})</small> {z.protected ? <span className="badge conflict">{t.protectedZone}</span> : ""}{" "}
                {z.aim && (
                  <span className="badge zone-aim-badge" style={{ "--zone-color": z.aim.color ?? AIM_COLOR } as React.CSSProperties}>
                    ◎ {t.zoneAim.badge}
                  </span>
                )}{" "}
                <label className="inline" title={t.noAimHelp}>
                  <input type="checkbox" checked={Boolean(z.noAim)} onChange={(e) => void run("stage.zone.put", { zone: { ...z, noAim: e.target.checked } }).then(refresh)} /> {t.noAimZone}
                </label>
                {z.noAim && (
                  <span className="allow-looks" title={t.allowLooksHelp}>
                    {" "}
                    {t.allowLooks}
                    {(z.allowLooks ?? []).map((id) => (
                      <button key={id} className="ghost chip" aria-label={`${t.delete} ${id}`} onClick={() => void run("stage.zone.put", { zone: { ...z, allowLooks: (z.allowLooks ?? []).filter((x) => x !== id) } }).then(refresh)}>
                        {lookNames.find((l) => l.id === id)?.name ?? id} ✕
                      </button>
                    ))}
                    <select aria-label={`${t.allowLooks} ${z.name}`} value="" onChange={(e) => e.target.value && void run("stage.zone.put", { zone: { ...z, allowLooks: [...(z.allowLooks ?? []), e.target.value] } }).then(refresh)}>
                      <option value="">+</option>
                      {lookNames
                        .filter((l) => !(z.allowLooks ?? []).includes(l.id))
                        .map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.name}
                          </option>
                        ))}
                    </select>
                  </span>
                )}
                <button className="ghost zone-delete" title={`${t.delete} ${z.name}`} aria-label={`${t.delete} ${z.name}`} onClick={() => void deleteZone(z)}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
          <div className="editor zone-editor" title={t.zoneHelp}>
            <input placeholder={t.name} aria-label={t.zoneName} value={zoneDraft.name} onChange={(e) => setZoneDraft({ ...zoneDraft, name: e.target.value })} />
            <select aria-label={t.zoneType} value={zoneDraft.type} onChange={(e) => setZoneDraft({ ...zoneDraft, type: e.target.value })}>
              {Object.entries(t.zoneTypes).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            {(
              [
                ["width", t.zoneWidth],
                ["depth", t.zoneDepth],
                ["x", t.zoneCentreX],
                ["y", t.zoneFrontY],
                ["floor", t.zoneFloor],
              ] as const
            ).map(([k, label]) => (
              <label key={k} className="field">
                <span>{label}</span>
                <input type="number" step={0.1} aria-label={label} value={zoneDraft[k]} onChange={(e) => setZoneDraft({ ...zoneDraft, [k]: e.target.value })} />
              </label>
            ))}
            <label className="row">
              <input type="checkbox" checked={zoneDraft.protected} onChange={(e) => setZoneDraft({ ...zoneDraft, protected: e.target.checked })} /> {t.protectedZone}
            </label>
            <label className="row" title={t.noAimHelp}>
              <input type="checkbox" checked={zoneDraft.noAim} onChange={(e) => setZoneDraft({ ...zoneDraft, noAim: e.target.checked })} /> {t.noAimZone}
            </label>
            <button disabled={!zoneDraft.name || !(Number(zoneDraft.width) > 0) || !(Number(zoneDraft.depth) > 0)} onClick={addZone}>
              + {t.addZone}
            </button>
          </div>
        </section>
        <section>
          <h2>
            {t.library} ({library.length}){" "}
            <button type="button" className="ghost link-like" onClick={() => nav("library")}>
              {t.libraryPage.manageLibrary} <span aria-hidden="true">→</span>
            </button>
          </h2>
          <h3>{t.modePreview.addFixture}</h3>
          <input className="search" type="search" aria-label={t.search} placeholder={t.search} value={search} onChange={(e) => setSearch(e.target.value)} />
          <select className="fixture-definition" aria-label={t.definition} value={draft.def} onChange={(e) => setDraft({ ...draft, def: e.target.value, mode: "" })}>
            <option value="">—</option>
            {(def && !shown.includes(def) ? [def, ...shown] : shown).map((d) => (
              <option key={`${d.manufacturer}|${d.model}`} value={`${d.manufacturer}|${d.model}`}>
                {d.manufacturer} {d.model}
              </option>
            ))}
          </select>
          {def && <FixtureModePreview key={`preview:${draft.def}`} definition={def} mode={mode} universe={draft.universe} address={draft.address} onPick={(selectedMode) => setDraft((d) => ({ ...d, mode: selectedMode }))} />}
          <div className="editor">
            <input placeholder={t.name} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <label className="inline">
              U
              <input type="number" min={1} max={16} value={draft.universe} onChange={(e) => setDraft({ ...draft, universe: Number(e.target.value) })} aria-label={t.universe} />
            </label>
            <label className="inline">
              @
              <input type="number" min={1} max={512} value={draft.address} onChange={(e) => setDraft({ ...draft, address: Number(e.target.value) })} aria-label={t.address} />
            </label>
            <button className="ghost" title={t.firstFreeAddress} onClick={() => setDraft({ ...draft, address: nextAddress(draft.universe) })}>
              {t.auto}
            </button>
            <input placeholder={t.rolePlaceholder} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
            <button
              className="primary"
              disabled={!def || !mode || !draft.name}
              onClick={() =>
                void run("venue.fixture.put", {
                  fixture: { id: slug(draft.name), name: draft.name, manufacturer: def!.manufacturer, model: def!.model, mode, universe: draft.universe, address: draft.address, ...(draft.role ? { role: draft.role } : {}) },
                }).then((r) => {
                  setDraft((d) => d.name === draft.name ? { ...d, name: "" } : d);
                  const warning = (r as { warning?: string } | undefined)?.warning;
                  if (warning) setError(warning); // patched, but said: channels already used, definition missing…
                })
              }
            >
              {t.patchIt}
            </button>
          </div>
          {/* QLC+'s built-in generic dimmer has no file to export */}
          {def && hasQxfFile(def.manufacturer, def.model) && <QxfExport key={draft.def} target={{ manufacturer: def.manufacturer, model: def.model }} />}
        </section>
      </div>
      <section id="venue-stage">
        <h2>{t.stagePreview}</h2>
        <StagePlan
          fixtures={fixtures}
          zones={zones}
          onError={setError}
          onMove={(moves) =>
            void (async () => {
              for (const { fixture, position } of moves) await run("venue.fixture.put", { fixture: { ...fixture, position } });
              refresh();
            })()
          }
          onOrient={(f, change) => void run("venue.fixture.orient", { id: f.id, ...change }).then(refresh)}
          onSelect={setHeldId}
          onZoneMenu={(z, at) => setZoneMenu({ id: z.id, ...at })}
          onFixtureMenu={(f, at) => setMenu({ id: f.id, ...at })}
          onZoneMove={(_z, moved) => void run("stage.zone.put", { zone: moved }).then(refresh)}
          onZoneDraw={(shape, at, reopen) => (setZoneMenu(null), setNewZone({ ...shape, ...at, reopen }))}
          pending={newZone}
          targets={targets}
        />
        <p className="hint">{t.zoneHint}</p>
        {zoneMenu &&
          (() => {
            const z = zones.find((x) => x.id === zoneMenu.id);
            return z ? (
              <ZoneMenu
                key={z.id}
                zone={z}
                at={zoneMenu}
                onSave={(zone) => void run("stage.zone.put", { zone }).then(refresh)}
                onDelete={() => void deleteZone(z).then((done) => done && setZoneMenu(null))}
                onClose={() => setZoneMenu(null)}
              />
            ) : null;
          })()}
        {newZone && (
          <ZoneMenu
            key={`new-${newZone.x}-${newZone.y}`}
            creating
            zone={{ id: "", name: nextZoneName(), type: "stage", polygon: newZone.polygon, outline: newZone.outline, floorHeight: 0, protected: false, noAim: false }}
            at={newZone}
            onSave={(zone) => void run("stage.zone.put", { zone: { ...zone, id: uniqueId(slug(zone.name, "zone"), zones.map((z) => z.id)) } }).then(refresh)}
            onClose={() => setNewZone(null)}
            // cancelled: a polygon goes back open on the plan, to be fixed
            onCancel={() => (newZone.reopen(), setNewZone(null))}
          />
        )}
        <details className="calibration-box">
          <summary>{t.calibrationTitle}</summary>
          <Calibration zones={zones} placed={new Set(fixtures.filter((f) => f.position).map((f) => f.id))} follow={heldId ?? undefined} onError={setError} onApplied={refresh} />
        </details>
        {me && can(me, "show:write") && (
          <details className="calibration-box survey-box" onToggle={(event) => {
            if (event.currentTarget.open) setSurveyOpened(true);
          }}>
            <summary>{t.sharedSights.title}</summary>
            {surveyOpened && <SharedSights fixtures={fixtures} zones={zones} showName={(id) => showRows.find((show) => show.id === id)?.name ?? id} onApplied={refresh} />}
          </details>
        )}
      </section>
      <section id="venue-targets">
        <h2>
          {t.targets.title} ({targets.length})
        </h2>
        <TargetsPanel targets={targets} onError={setError} onChanged={refreshTargets} />
      </section>
      <section id="venue-rules">
        <h2>{t.rulesTitle}</h2>
        <RulesPanel fixtures={fixtures} zones={zones} onError={setError} />
      </section>
    </div>
  );
}
