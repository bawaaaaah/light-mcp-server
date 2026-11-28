import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { FaderTrack } from "../components/FaderTrack";
import { applyColour, ColourPresetPicker, releaseColour } from "../components/ColourFavorites";
import { useColoursApplied } from "../hooks/useColourPresets";
import { MissingCell, SmoothedMark } from "./marks";
import { pressHandlers } from "./press";
import type { WidgetProps } from "./env";

/** A DCA's fader (docs/specs/groups-masters.md): its limits, its effective level, Mute, Flash, and a saved colour (T41). */
export function GroupFaderWidget({ w, env }: WidgetProps): ReactElement {
  const t = useT();
  // the colours applied by hand (T41): a group fader marks its own
  const appliedColours = useColoursApplied();
  const { edit, may, locked, run } = env;
  const g = env.groupById.get(w.target ?? "");
  // Flash is a held button: on while pressed, off on release wherever the pointer is (pressHandlers, « momentary »)
  const [flashing, setFlashing] = useState(false);
  const flash = useRef<{ id: string; on: boolean } | null>(null);
  const latest = useRef({ run, allowed: may("commands:trigger") });
  latest.current = { run, allowed: may("commands:trigger") };
  const setFlash = (id: string, on: boolean) => {
    if ((flash.current?.on ?? false) === on) return;
    // a role without the right sends nothing, though a greyed button still gets the pointer's events
    if (on && !latest.current.allowed) return;
    flash.current = { id, on };
    setFlashing(on);
    void latest.current.run("group.flash", { id, on });
  };
  /** Lets go of a flash still held: the pointer was lost, the focus moved on (a key held), the widget stopped playing. */
  const release = () => flash.current && setFlash(flash.current.id, false);
  // the edit mode starts while F is held (the press handlers do not play there, so would never see the release)
  useEffect(() => {
    if (edit) release();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `release` only reads refs and the setter
  }, [edit]);
  // the widget leaves while held (another dashboard, the page): the DCA must not stay at full
  useEffect(
    () => () => {
      if (flash.current?.on) void latest.current.run("group.flash", { id: flash.current.id, on: false });
    },
    [],
  );
  // What a DCA's cell can hold, by the real layout rather than by sizes (decision of 2026-11-26): the name on two lines if
  // the rail keeps 40 px, else on one; the limits on their own line if that fits, else beside the level, else only in
  // the titles. Measured on the cell as it is, again whenever it or what it says changes.
  const fader = useRef<HTMLDivElement>(null);
  const rangeId = useId();
  const present = Boolean(g);
  // one observer for the life of the cell: it measures when the cell's size changes
  useLayoutEffect(() => {
    const el = fader.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => fitDcaCell(el));
    watch.observe(el);
    return () => watch.disconnect();
  }, [present]);
  // and when what it says changes (the name, the limits, the mode, the width in columns): not at each level of a drag
  const nameNow = w.label ?? g?.name;
  const limitsNow = g?.limits ? `${g.limits.min}|${g.limits.max}|${g.limits.mode}` : "";
  useLayoutEffect(() => {
    if (fader.current) fitDcaCell(fader.current);
  }, [present, nameNow, limitsNow, w.w, w.h, edit]);
  if (!g) return <MissingCell target={w.target} read={env.listsRead.groups} canChoose={env.may("show:write")} />;
  // stop mode: the fader is shown where the DCA really is (on the mark when pushed past it)
  const shown = g.limits?.mode === "scale" ? (g.master?.level ?? 1) : Math.min(g.limits?.max ?? 1, Math.max(g.limits?.min ?? 0, g.master?.level ?? 1));
  const sent = env.glide.groups[g.id];
  const range = g.limits && (g.limits.min !== undefined || g.limits.max !== undefined) ? `${Math.round((g.limits.min ?? 0) * 100)}–${Math.round((g.limits.max ?? 1) * 100)} %${g.limits.mode === "scale" ? " ↕" : ""}` : undefined;
  return (
    <div ref={fader} className={`fader fill${w.w < 2 ? " narrow" : ""}`}>
      <FaderTrack
        label={`DCA ${g.name}`}
        value={shown}
        sent={sent}
        disabled={!may("commands:level")}
        interactive={!edit}
        describedBy={range ? rangeId : undefined}
        onChange={(raw) => {
          // clamp mode: the fader stops at the DCA limits (position = level)
          const level = g.limits?.mode === "scale" ? raw : Math.min(g.limits?.max ?? 1, Math.max(g.limits?.min ?? 0, raw));
          env.setGroups((gs) => gs.map((x) => (x.id === g.id ? { ...x, master: { ...x.master, level, mute: x.master?.mute ?? false } } : x)));
          void run("group.level", { id: g.id, level });
        }}
      >
        {g.limits?.mode !== "scale" && g.limits?.max !== undefined && <span className="mark max" style={{ bottom: `${g.limits.max * 100}%` }} title={`max ${Math.round(g.limits.max * 100)} %`} />}
        {g.limits?.mode !== "scale" && g.limits?.min !== undefined && <span className="mark min" style={{ bottom: `${g.limits.min * 100}%` }} title={`min ${Math.round(g.limits.min * 100)} %`} />}
      </FaderTrack>
      {/* the limits, always there for a screen reader (the fader is described by them), whatever the cell shows */}
      {range && (
        <span id={rangeId} className="sr-only">
          {t.liveWidgets.limitsRange} {range}
        </span>
      )}
      <span className="value dca" title={range ? `${t.liveWidgets.limitsRange} ${range}` : undefined}>
        <span className="level-line" role={range ? "group" : undefined} aria-label={range ? `${Math.round(shown * 100)} % — ${t.liveWidgets.limitsRange} ${range}` : undefined}>
          <span className="level-num">{Math.round(shown * 100)}%</span>
          {/* the limits when their own line does not fit (see fitDcaCell) */}
          {range && (
            <small className="limits-inline" aria-hidden="true">
              {range}
            </small>
          )}
        </span>
        {/* a line of its own, always there: while the level glides it shows the level sent, otherwise
            the effective one (a snapshot read at the last command), so the read-out never changes
            height and the track never moves under the finger */}
        <small className={sent !== undefined ? "sent" : undefined}>{sent === undefined ? `(${Math.round(g.effectiveLevel * 100)}%)` : `→ ${Math.round(sent * 100)}%`}</small>
      </span>
      {range && <small className="limits">{range}</small>}
      <div className="row">
        <button className={g.master?.mute ? "mute on" : "mute"} title={t.muteHelp} aria-label={`${t.muteHelp} ${w.label ?? g.name}`} {...locked("commands:level")} onClick={() => void run("group.mute", { id: g.id, mute: !g.master?.mute })}>
          M
        </button>
        <button className={flashing ? "flash on" : "flash"} aria-pressed={flashing} title={t.flashHelp} aria-label={`${t.flashHelp} ${w.label ?? g.name}`} {...locked("commands:trigger")} {...pressHandlers(env, "momentary", flashing, () => setFlash(g.id, true), () => setFlash(g.id, false))}>
          F
        </button>
        {/* a saved colour on the group's fixtures (T41) */}
        {!edit && may("commands:trigger") && (
          <ColourPresetPicker title={t.colours.groupButton.replace("{name}", () => w.label ?? g.name)} className={`colour-group ${appliedColours.groups[g.id] ? "held" : ""}`} held={appliedColours.groups[g.id]} onRelease={() => void releaseColour(t, { group: g.id })} onPick={(p) => void applyColour(t, p, { group: g.id })}>
            <span aria-hidden="true">●</span>
          </ColourPresetPicker>
        )}
      </div>
      {/* two lines where the cell has the room, else one, cut by « … »: the whole name stays in its title and its accessible name */}
      <label className="dca-label" title={w.label ?? g.name}>
        <span className="dca-name">{w.label ?? g.name}</span>
        <SmoothedMark on={Boolean(g.master?.smoothing)} />
      </label>
    </div>
  );
}

/**
 * Sets the classes of a DCA's cell from what it really holds, trying in this order: the name on two lines (« two-lines »)
 * with the limits on their own line; the name on one; the limits beside the level (« limits-inline-only »); the limits
 * only in the titles, and shown in place of the level when it is focused or touched (« limits-quiet », the last resort).
 * A presentation is kept when nothing visible goes past the cell's left, right or bottom edge and the rail keeps 40 px.
 */
function fitDcaCell(fader: HTMLElement): void {
  const cell = fader.closest(".cell");
  const label = fader.querySelector(".dca-label");
  const track = fader.querySelector(".track");
  const level = fader.querySelector<HTMLElement>(".level-line");
  if (!cell || !label || !track || !level) return;
  const parts = [label, level, fader.querySelector(".limits"), fader.querySelector(".limits-inline")];
  const inside = (el: Element | null) => {
    if (!el || getComputedStyle(el).display === "none") return true;
    const [r, c] = [el.getBoundingClientRect(), cell.getBoundingClientRect()];
    return r.left >= c.left && r.right <= c.right && r.bottom <= c.bottom;
  };
  const fits = () => parts.every(inside) && track.getBoundingClientRect().height >= 40;
  const choices: [boolean, boolean, boolean][] = [
    [true, false, false],
    [false, false, false],
    [false, true, false],
    [false, true, true],
  ];
  for (const [i, [two, inline, quiet]] of choices.entries()) {
    fader.classList.toggle("two-lines", two);
    fader.classList.toggle("limits-inline-only", inline);
    fader.classList.toggle("limits-quiet", quiet);
    if (fits() || i === choices.length - 1) break;
  }
  // the last resort says the range when the level is focused: it is then a stop of the keyboard, and takes a touch
  if (fader.classList.contains("limits-quiet")) level.tabIndex = 0;
  else level.removeAttribute("tabindex");
}
