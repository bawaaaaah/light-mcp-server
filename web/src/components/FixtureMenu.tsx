import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { ApiError, cmd } from "../api";
import { useShowGeneration } from "../app-context";
import type { PatchMoveResult, PatchMoveScope } from "../../../src/plugins/light/commands/fixture-patch-move";
import { useT } from "../i18n-context";
import { isHex, SWATCHES } from "../color";
import { useFloatingMenu, useMenuFocus } from "./menu";
import { DmxModeSection } from "./DmxModeSection";
import { hasQxfFile, QxfExport } from "./QxfExport";
import { FixtureHeads } from "./FixtureHeads";
import { FixtureReset } from "./FixtureReset";
import type { ResetPreview } from "../../../src/plugins/light/show/runtime";
import { WheelEntry } from "./WheelEditor";
import { TracksEntry } from "./TracksEditor";
import { LockChoice } from "./MotionLockButton";
import { useMotionLock } from "../hooks/useMotionLock";
import { stricter, type LockLevel } from "../motionLock";
import { isTouchPrimary } from "../touch";

export interface MarkedFixture {
  id: string;
  name: string;
  universe: number;
  address: number;
  /** Pan or tilt channels in its definition (venue.fixture.list): the invert switches live on these only. */
  movable?: boolean;
  /** How many DMX channels it takes, as the server resolves its mode (venue.fixture.list); unknown: its end is not checked. */
  channels?: number;
  /** Reset ranges of the resolved mode, listed for present fixtures only. */
  reset?: ResetPreview;
  color?: string;
  /** Its definition and DMX mode (venue.fixture.list): the mode list comes from the definition's (T6). */
  manufacturer?: string;
  model?: string;
  mode?: string;
  /** A moving head's stored orientation; only the inversions are shown here. */
  orientation?: { invertPan?: boolean; invertTilt?: boolean };
}

/**
 * Why a new place in the patch cannot be taken, in words; empty when it can. `universes`: how many the
 * output has (a fixture already beyond them may stay there); `channels`: the fixture's footprint.
 */
export function placeProblem(universe: string, address: string, current: { universe: number }, t: ReturnType<typeof useT>, universes?: number, channels?: number): string {
  return placeIssue(universe, address, current, t, universes, channels)?.message ?? "";
}

/** The same check, with the field at fault: the universe, or the address (also when the fixture would end past 512). */
export function placeIssue(universe: string, address: string, current: { universe: number }, t: ReturnType<typeof useT>, universes?: number, channels?: number): { field: "universe" | "address"; message: string } | undefined {
  const u = Number(universe);
  const a = Number(address);
  // the output's universes unknown: the sentence cannot give the bound, the server still checks
  if (universe.trim() === "" || !Number.isInteger(u) || u < 1 || (universes !== undefined && u > universes && u !== current.universe)) return { field: "universe", message: universes === undefined ? t.fixtureUniverseBadNoMax : t.fixtureUniverseBad.replace("{max}", String(universes)) };
  if (address.trim() === "" || !Number.isInteger(a) || a < 1 || a > 512) return { field: "address", message: t.fixtureAddressBad };
  if (channels !== undefined && a + channels - 1 > 512) return { field: "address", message: t.fixturePastEnd.replace("{n}", String(channels)).replace("{end}", String(a + channels - 1)) };
  return undefined;
}

/**
 * Right-click (or a long press, or Shift+F10 on a focused row) on a patched fixture: its name, a colour
 * to tell it at a glance (venue.fixture.mark), the pan/tilt inversions of a moving head
 * (venue.fixture.orient), its place in the patch (universe and address, checked here first, then
 * planned and applied by venue.fixture.move), and, apart, its deletion (`onDelete`,
 * the page's confirmation). Every change is saved at once; the colour is never sent to the fixture.
 * `overlaps`: the sentences naming the other fixture sharing its DMX channels. `onGone`: the fixture
 * was deleted meanwhile. Focus stays inside while it is open and goes back where it was on close.
 */
export function FixtureMenu({
  fixture,
  overlaps,
  at,
  universes,
  onSaved,
  onDelete,
  onGone,
  onClose,
}: {
  fixture: MarkedFixture;
  overlaps: string[];
  at: { x: number; y: number };
  /** How many universes the output has (lightState); unknown: not checked here, the server still is. */
  universes?: number;
  onSaved: () => void;
  onDelete: () => Promise<boolean>;
  onGone: () => void;
  onClose: () => void;
}): ReactElement {
  const t = useT();
  const generation = useShowGeneration();
  const { box, style } = useFloatingMenu(at, onClose, undefined, true, { fitVisualViewport: true });
  // Tab stays inside; the focus goes back to the row or the plan's fixture on close
  const trap = useMenuFocus(box);
  // the name takes the focus with a keyboard; with a finger the menu itself does (the name's would open the on-screen keyboard over it)
  const nameFirst = !isTouchPrimary();
  useEffect(() => {
    if (!nameFirst) box.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as the menu opens; `box` is a stable ref
  }, []);
  const [name, setName] = useState(fixture.name);
  const [color, setColor] = useState(fixture.color);
  const o = fixture.orientation ?? {}; // a fixture that was never oriented has no orientation object
  // « Figer les lyres » (T26): this head's own lock level (the global one is said apart)
  const lockView = useMotionLock();
  const ownLock: LockLevel = lockView?.lock.heads[fixture.id] ?? "off";
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [movePlan, setMovePlan] = useState<(PatchMoveResult & { generation?: string }) | null>(null);
  const [moving, setMoving] = useState(false);
  const [moveNote, setMoveNote] = useState("");
  const copyMoveButton = useRef<HTMLButtonElement>(null);
  const moveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (movePlan) copyMoveButton.current?.focus(); }, [movePlan]);
  const [place, setPlace] = useState({ generation, universe: String(fixture.universe), address: String(fixture.address) });
  const currentEdit = generation !== undefined && place.generation === generation;
  const universe = currentEdit ? place.universe : String(fixture.universe);
  const address = currentEdit ? place.address : String(fixture.address);
  const editPlace = (field: "universe" | "address", value: string) => {
    setPlace({ generation, universe, address, [field]: value });
    setMovePlan(null);
  };
  const moved = Number(universe) !== fixture.universe || Number(address) !== fixture.address;
  const issue = placeIssue(universe, address, fixture, t, universes, fixture.channels);
  const problem = issue?.message ?? "";
  /** The sentence saying what is wrong with the place: described by the faulty field and the move button. */
  const placeHint = `fixture-place-${fixture.id}`;
  const mark = (args: { name?: string; color?: string | null }) => {
    setError("");
    void cmd("venue.fixture.mark", { id: fixture.id, ...args }).then(onSaved, (e: Error) => setError(e.message));
  };
  const invert = (axis: "invertPan" | "invertTilt", next: boolean) => {
    setError("");
    void cmd("venue.fixture.orient", { id: fixture.id, [axis]: next }).then(onSaved, (e: Error) => setError(e.message));
  };
  const move = async (shared?: PatchMoveScope) => {
    if (!generation || !currentEdit || !moved || problem || moving) return;
    setError("");
    setWarning("");
    setMoveNote("");
    setMoving(true);
    try {
      const scope = { showGeneration: generation };
      const args = { id: fixture.id, universe: Number(universe), address: Number(address) };
      if (shared && movePlan?.generation !== generation) {
        setMovePlan(null);
        return;
      }
      const plan = shared ? movePlan : await cmd<PatchMoveResult>("venue.fixture.move", { ...args, dryRun: true }, scope);
      if (plan?.gone) return onGone();
      if (!plan) return;
      if (plan.sharedWith.length && !shared) {
        setMovePlan({ ...plan, generation });
        return;
      }
      const revision = shared === "copy" ? plan.copyRevision : plan.revision;
      const result = await cmd<PatchMoveResult>("venue.fixture.move", { ...args, revision, ...(shared ? { shared } : {}) }, scope);
      if (result.gone) return onGone();
      setMovePlan(null);
      setWarning(result.warnings.join(" ; "));
      if (result.detached) setMoveNote(t.fixtureMode.doneCopy);
      onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.detail?.plan) setMovePlan(null);
      setError((e as Error).message);
    } finally {
      setMoving(false);
    }
  };
  const cancelMove = () => {
    setMovePlan(null);
    requestAnimationFrame(() => moveButton.current?.focus());
  };
  const remove = () => {
    setError("");
    onDelete().then(
      (done) => done && onClose(),
      (e: Error) => setError(e.message),
    );
  };
  const rename = () => {
    const next = name.trim();
    if (next && next !== fixture.name) mark({ name: next });
  };
  const paint = (hex: string | null) => {
    setColor(hex ?? undefined);
    mark({ color: hex });
  };
  /** The colour radios, « none » first: one Tab stop (the checked one), the arrows move and choose. */
  const choices: (string | null)[] = [null, ...SWATCHES.map(([, hex]) => hex)];
  const checked = choices.indexOf(color ?? null);
  const radios = useRef<(HTMLButtonElement | null)[]>([]);
  const onSwatchKey = (e: ReactKeyboardEvent, i: number) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const to = step !== undefined ? (i + step + choices.length) % choices.length : e.key === "Home" ? 0 : e.key === "End" ? choices.length - 1 : undefined;
    if (to === undefined) return;
    e.preventDefault();
    radios.current[to]?.focus();
    paint(choices[to]!);
  };
  const onPlaceKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter") void move();
  };
  return (
    <div ref={box} className="widget-menu fixture-menu" role="dialog" aria-modal="true" tabIndex={-1} aria-label={t.fixtureSettings} style={style} onContextMenu={(e) => e.preventDefault()} onKeyDown={trap}>
      <h3>
        {fixture.name} · U{fixture.universe}.{fixture.address}
      </h3>
      <label className="field">
        <span>{t.name}</span>
        <input value={name} autoFocus={nameFirst} onChange={(e) => setName(e.target.value)} onBlur={rename} onKeyDown={(e) => e.key === "Enter" && (rename(), onClose())} />
      </label>
      <div className="field">
        <span id={`fixture-color-${fixture.id}`}>{t.fixtureColor}</span>
        <div className="swatches" role="radiogroup" aria-labelledby={`fixture-color-${fixture.id}`}>
          {choices.map((hex, i) => {
            const label = hex === null ? t.noColor : t.swatchNames[SWATCHES[i - 1]![0] as keyof typeof t.swatchNames];
            return (
              <button
                key={hex ?? "none"}
                ref={(el) => void (radios.current[i] = el)}
                className={`swatch${hex === null ? " none" : ""}${i === checked ? " chosen" : ""}`}
                role="radio"
                aria-checked={i === checked}
                tabIndex={i === (checked < 0 ? 0 : checked) ? 0 : -1}
                title={label}
                aria-label={label}
                style={hex === null ? undefined : { background: hex }}
                onClick={() => paint(hex)}
                onKeyDown={(e) => onSwatchKey(e, i)}
              />
            );
          })}
          <input type="color" aria-label={t.customColor} title={t.customColor} value={isHex(color) ? color : "#ffffff"} onChange={(e) => paint(e.target.value)} />
        </div>
        <small className="hint">{t.fixtureColorHelp}</small>
      </div>
      {/* The app's switches are ghost buttons with aria-pressed (the Live's toggles): a row of
          « label left, switch right » — the menu's .field grid would strand a native checkbox on
          its own line. Inversions only make sense on a fixture that carries pan or tilt. */}
      {fixture.movable && (
        <>
          <div className="invert-row" title={t.invertAxisHelp}>
            {/* the words toggle too, as a label does (the switch is a button, not a native checkbox) */}
            <span className="invert-label" onClick={() => invert("invertPan", !o.invertPan)}>
              {t.invertPanLabel}
            </span>
            <button
              className={`ghost${o.invertPan ? " on" : ""}`}
              aria-pressed={Boolean(o.invertPan)}
              aria-label={t.invertPanLabel}
              title={t.invertAxisHelp}
              onClick={() => invert("invertPan", !o.invertPan)}
            >
              {o.invertPan ? "◉" : "○"}
            </button>
          </div>
          <div className="invert-row" title={t.invertAxisHelp}>
            {/* the words toggle too, as a label does (the switch is a button, not a native checkbox) */}
            <span className="invert-label" onClick={() => invert("invertTilt", !o.invertTilt)}>
              {t.invertTiltLabel}
            </span>
            <button
              className={`ghost${o.invertTilt ? " on" : ""}`}
              aria-pressed={Boolean(o.invertTilt)}
              aria-label={t.invertTiltLabel}
              title={t.invertAxisHelp}
              onClick={() => invert("invertTilt", !o.invertTilt)}
            >
              {o.invertTilt ? "◉" : "○"}
            </button>
          </div>
          <small className="hint">{t.invertAxisHelp}</small>
          {lockView && (
            <div className="field" data-testid="fixture-lock">
              <span>{t.motionLock.fixture}</span>
              <LockChoice
                label={`${t.motionLock.fixture} · ${fixture.name}`}
                names={t.motionLock.fixtureLevels}
                levels={{ base: ownLock, top: ownLock }}
                checked={stricter(ownLock, lockView.lock.level)}
                target={{ fixtures: [fixture.id] }}
                globalHolds={t.motionLock.stillGlobalOne.replace("{names}", () => fixture.name)}
                onDone={onSaved}
                onError={setError}
              />
              <small className="hint">{stricter(ownLock, lockView.lock.level) !== ownLock ? t.motionLock.fixtureGlobal.replace("{level}", t.motionLock.fixtureLevels[lockView.lock.level]) : t.motionLock.fixtureHelp}</small>
            </div>
          )}
        </>
      )}
      <FixtureHeads fixture={fixture.id} onSaved={onSaved} />
      <WheelEntry fixtureId={fixture.id} onSaved={onSaved} />
      <TracksEntry fixtureId={fixture.id} mode={fixture.mode} onSaved={onSaved} />
      <fieldset className="fixture-place">
        <legend>{t.fixtureMove}</legend>
        <div className="row">
          <label>
            <span>{t.universe}</span>
            <input type="number" min={1} max={universes} step={1} value={universe} aria-invalid={issue?.field === "universe"} aria-describedby={issue?.field === "universe" ? placeHint : undefined} disabled={moving} onChange={(e) => editPlace("universe", e.target.value)} onKeyDown={onPlaceKey} />
          </label>
          <label>
            <span>{t.address}</span>
            <input type="number" min={1} max={512} step={1} value={address} aria-invalid={issue?.field === "address"} aria-describedby={issue?.field === "address" ? placeHint : undefined} disabled={moving} onChange={(e) => editPlace("address", e.target.value)} onKeyDown={onPlaceKey} />
          </label>
          <button ref={moveButton} disabled={!currentEdit || !moved || Boolean(problem) || moving} aria-describedby={problem ? placeHint : undefined} onClick={() => void move()}>
            {t.fixtureMoveDo}
          </button>
        </div>
        {problem && (
          <small className="warn" id={placeHint}>
            {problem}
          </small>
        )}
        {movePlan && movePlan.generation === generation && (
          <div className="mode-plan" role="region" aria-label={t.fixtureMoveScope}>
            <small className="warn">{t.fixtureMoveShared.replace("{list}", movePlan.sharedWith.join(", "))}</small>
            {movePlan.warnings.map((message) => <small className="warn" key={message}>{message}</small>)}
            <small className="hint">{t.fixtureMoveCopy.replace("{stopped}", movePlan.stopped.length ? ` (${movePlan.stopped.join(", ")})` : "")}</small>
            <div className="mode-actions">
              <button ref={copyMoveButton} disabled={moving} onClick={() => void move("copy")}>{t.fixtureMode.sharedCopy}</button>
              <button disabled={moving} onClick={() => void move("all")}>{t.fixtureMode.sharedAll}</button>
              <button className="ghost" disabled={moving} onClick={cancelMove}>{t.fixtureMode.cancel}</button>
            </div>
          </div>
        )}
        {moveNote && <small role="status">{moveNote}</small>}
        {warning && <small className="warn">{warning}</small>}
      </fieldset>
      <DmxModeSection fixture={fixture} onSaved={onSaved} />
      {/* QLC+'s built-in generic dimmer has no file to export */}
      {hasQxfFile(fixture.manufacturer, fixture.model) && (
        <fieldset className="fixture-qxf">
          <legend>{t.qxfLegend}</legend>
          <QxfExport target={{ fixture: fixture.id }} />
        </fieldset>
      )}
      {overlaps.length > 0 && (
        <div role="alert" className="overlap-alert">
          <strong>⚠ {t.fixtureOverlapTitle}</strong>
          <ul>
            {overlaps.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}
      {fixture.reset && (
        <div className="fixture-reset">
          <FixtureReset fixture={fixture} preview={fixture.reset} onError={setError} />
        </div>
      )}
      <div className="menu-danger">
        <button className="danger" onClick={remove}>
          {t.delete}
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
