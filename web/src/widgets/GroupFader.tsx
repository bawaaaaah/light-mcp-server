import { useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { control } from "../ws";
import { useT } from "../i18n-context";
import { useThrottledSend, type ThrottledSender } from "../hooks/useThrottledSend";
import { FaderTrack } from "../components/FaderTrack";
import { applyColour, ColourPresetPicker, releaseColour } from "../components/ColourFavorites";
import { useColoursApplied } from "../hooks/useColourPresets";
import { MissingCell, SmoothedMark } from "./marks";
import { usePressHandlers } from "./press";
import type { WidgetProps } from "./env";

/** A DCA's fader (docs/specs/groups-masters.md): its limits, its effective level, Mute, Flash, and a saved colour (T41). */
export function GroupFaderWidget({ w, env }: WidgetProps): ReactElement {
  const t = useT();
  // the colours applied by hand (T41): a group fader marks its own
  const appliedColours = useColoursApplied();
  const { edit, may, locked, run } = env;
  const g = env.groupById.get(w.target ?? "");
  // one write on the wire at a time, the latest level next: a slow one never lands after a later one
  const send: ThrottledSender<{ id: string; level: number }> = useThrottledSend(async (v: { id: string; level: number }) => void (await run("group.level", v)), {
    onSettled: () => send.idle() && env.releaseLevel(send),
  });
  const press = usePressHandlers(env);
  // Flash is a held button: on while pressed, off on release wherever the pointer is, in the edit mode and when the
  // widget leaves (usePressHandlers, « momentary »)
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
    // over the live connection while it is up: the server then releases the flash of a screen that goes
    const post = () => {
      if (on && !(flash.current?.id === id && flash.current.on)) return; // let go since: the off follows
      void latest.current.run("group.flash", { id, on });
    };
    if (!control.online) return post();
    void control.request("POST", "/api/plugins/light/commands/group.flash", { id, on }).then((r) => r.status !== 200 && post(), post);
  };
  // What a DCA's cell can hold, by the real layout rather than by sizes (decisions of 2026-11-26 and 2026-12-01): the name
  // on two lines if the rail keeps 40 px, else on one; the limits on their own line if that fits, else beside the level,
  // else only in the rail's marks and the titles (a phone always has them on their own line). Measured on the cell as it
  // is, again whenever it or what it says changes.
  const fader = useRef<HTMLDivElement>(null);
  const rangeId = useId();
  const tipId = useId();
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
  // (what changes how much the cell holds without changing its size: the level's digits, the ≈ mark, the colour button, which only the edit mode takes away: a session's rights do not change)
  const nameNow = w.label ?? g?.name;
  const limitsNow = g?.limits ? `${g.limits.min}|${g.limits.max}|${g.limits.mode}` : "";
  // (the digits of the level, not its value: 9 -> 10 and 99 -> 100 widen it, every other step of a drag changes nothing)
  const levelNow = g ? String(Math.round(shownLevel(g) * 100)).length : -1;
  const smoothedNow = Boolean(g?.master?.smoothing);
  useLayoutEffect(() => {
    if (fader.current) fitDcaCell(fader.current);
  }, [present, nameNow, limitsNow, levelNow, smoothedNow, w.w, w.h, edit]);
  if (!g) return <MissingCell target={w.target} read={env.listsRead.groups} canChoose={env.may("show:write")} />;
  // stop mode: the fader is shown where the DCA really is (on the mark when pushed past it)
  const shown = shownLevel(g);
  const sent = env.glide.groups[g.id];
  const range = g.limits && (g.limits.min !== undefined || g.limits.max !== undefined) ? `${Math.round((g.limits.min ?? 0) * 100)}–${Math.round((g.limits.max ?? 1) * 100)} %` : undefined;
  // the reduced travel, drawn « ↕ » after the range: said in words to a screen reader, in the titles, and when « ↕ » is pressed
  const scale = range !== undefined && g.limits?.mode === "scale";
  const said = range && `${t.liveWidgets.limitsRange} ${range}${scale ? `, ${t.liveWidgets.scaleTravel}` : ""}`;
  const scaleHelp = t.liveWidgets.scaleTravelHelp.replace("{min}", () => String(Math.round((g.limits?.min ?? 0) * 100))).replace("{max}", () => String(Math.round((g.limits?.max ?? 1) * 100)));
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
          env.holdLevel(send, "group", g.id, level);
          send.send({ id: g.id, level });
        }}
      >
        {g.limits?.mode !== "scale" && g.limits?.max !== undefined && <span className="mark max" style={{ bottom: `${g.limits.max * 100}%` }} title={`max ${Math.round(g.limits.max * 100)} %`} />}
        {g.limits?.mode !== "scale" && g.limits?.min !== undefined && <span className="mark min" style={{ bottom: `${g.limits.min * 100}%` }} title={`min ${Math.round(g.limits.min * 100)} %`} />}
      </FaderTrack>
      {/* the limits for a screen reader: the fader is described by them (a hidden text, read by the reference, not met in
          the reading order), whatever the cell shows; the line of limits below is then not read a second time */}
      {range && (
        <span id={rangeId} hidden>
          {said}
        </span>
      )}
      <span className="value dca" title={said || undefined}>
        <span className="level-line">
          <span className="level-num">{Math.round(shown * 100)}%</span>
          {/* the limits when their own line does not fit (see fitDcaCell) */}
          {range && (
            <small className={scale ? "limits-inline has-scale" : "limits-inline"}>
              <span aria-hidden="true">{range}</span>
              {scale && <ScaleMark label={t.liveWidgets.scaleTravel} help={scaleHelp} tip={tipId} />}
            </small>
          )}
        </span>
        {/* a line of its own, always there: while the level glides it shows the level sent, otherwise
            the effective one (a snapshot read at the last command), so the read-out never changes
            height and the track never moves under the finger */}
        <small className={sent !== undefined ? "sent" : undefined}>{sent === undefined ? `(${Math.round(g.effectiveLevel * 100)}%)` : `→ ${Math.round(sent * 100)}%`}</small>
      </span>
      {/* always there, empty without limits: on a phone the rails of a row line up (styles.css hides it elsewhere) */}
      {range ? (
        <small className={scale ? "limits has-scale" : "limits"}>
          <span aria-hidden="true">{range}</span>
          {scale && <ScaleMark label={t.liveWidgets.scaleTravel} help={scaleHelp} tip={tipId} />}
        </small>
      ) : (
        <small className="limits empty" aria-hidden="true">
          {"\u00a0"}
        </small>
      )}
      <div className="row">
        <button className={g.master?.mute ? "mute on" : "mute"} title={t.muteHelp} aria-label={`${t.muteHelp} ${w.label ?? g.name}`} {...locked("commands:level")} onClick={() => void run("group.mute", { id: g.id, mute: !g.master?.mute })}>
          M
        </button>
        <button className={flashing ? "flash on" : "flash"} aria-pressed={flashing} title={t.flashHelp} aria-label={`${t.flashHelp} ${w.label ?? g.name}`} {...locked("commands:trigger")} {...press("momentary", flashing, () => setFlash(g.id, true), () => setFlash(g.id, false))}>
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
      {/* what « ↕ » says when pressed: out of the lines of limits (not in their text), drawn in the top layer */}
      {scale && (
        <span id={tipId} ref={placeTipOnOpen} popover="auto" role="note" className="scale-tip">
          {scaleHelp}
        </span>
      )}
    </div>
  );
}

/** The level a DCA's fader shows: where it really is (clamp mode stops it on the limits, scale mode maps the whole travel). */
function shownLevel(g: { master?: { level: number }; limits?: { min?: number; max?: number; mode?: string } }): number {
  return g.limits?.mode === "scale" ? (g.master?.level ?? 1) : Math.min(g.limits?.max ?? 1, Math.max(g.limits?.min ?? 0, g.master?.level ?? 1));
}

/**
 * « ↕ », the reduced travel (« course réduite »): a button named by the words, that shows them in a bubble when pressed,
 * a title being out of a finger's reach.
 */
function ScaleMark({ label, help, tip }: { label: string; help: string; tip: string }): ReactElement {
  return (
    <>
      {" "}
      <button
        type="button"
        className="scale-mark"
        aria-label={label}
        title={help}
        popoverTarget={tip}
        onClick={(e) => {
          // the bubble opens from the arrow pressed (a DCA has two, one shown): placed once open and measured
          const el = document.getElementById(tip);
          if (el) tipAnchors.set(el, e.currentTarget);
        }}
      >
        ↕
      </button>
    </>
  );
}

/** The arrow each bubble was last opened from. */
const tipAnchors = new WeakMap<HTMLElement, HTMLElement>();

/** A gap between the bubble and its arrow, and between the bubble and the window's edges (px). */
const TIP_GAP = 6;
const TIP_MARGIN = 8;

/**
 * Places a bubble once it is open and can be measured: under its arrow, or above it when it would leave the window by the
 * bottom; centred on the arrow and kept inside the window's sides. Hidden from its opening until it is placed (the bubble
 * is in the top layer, out of the cell's clipping). Closed when the window is resized.
 */
function placeTipOnOpen(tip: HTMLSpanElement | null): (() => void) | undefined {
  if (!tip) return undefined;
  const before = (e: Event) => {
    if ((e as ToggleEvent).newState === "open") tip.style.visibility = "hidden";
  };
  const opened = (e: Event) => {
    if ((e as ToggleEvent).newState !== "open") return;
    const anchor = tipAnchors.get(tip);
    if (anchor) {
      const at = anchor.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const left = Math.min(Math.max(TIP_MARGIN, at.left + at.width / 2 - width / 2), window.innerWidth - TIP_MARGIN - width);
      const below = at.bottom + TIP_GAP;
      const top = below + height <= window.innerHeight - TIP_MARGIN ? below : Math.max(TIP_MARGIN, at.top - TIP_GAP - height);
      tip.style.left = `${Math.round(Math.max(TIP_MARGIN, left))}px`;
      tip.style.top = `${Math.round(top)}px`;
    }
    tip.style.visibility = "";
  };
  // a phone turned (or any resize) moves the arrow under a bubble placed for the old window: it closes, pressed again it is placed anew
  const resized = () => {
    if (tip.matches(":popover-open")) tip.hidePopover();
  };
  tip.addEventListener("beforetoggle", before);
  tip.addEventListener("toggle", opened);
  window.addEventListener("resize", resized);
  return () => {
    tip.removeEventListener("beforetoggle", before);
    tip.removeEventListener("toggle", opened);
    window.removeEventListener("resize", resized);
  };
}

/**
 * Sets the classes of a DCA's cell from what it really holds, trying in this order: the name on two lines (« two-lines »)
 * with the limits on their own line; the name on one; the limits beside the level (« limits-inline-only »); the limits
 * only in the rail's marks, the level's title and the fader's description (« limits-quiet »): the level is always shown,
 * never swapped for them (decision of 2026-12-01). A presentation is kept when nothing visible goes past the cell's left,
 * right or bottom edge and the rail keeps 40 px. A phone (the grid in reading order, not « fine ») always has the first:
 * its cells grow with their content.
 */
function fitDcaCell(fader: HTMLElement): void {
  const cell = fader.closest(".cell");
  const label = fader.querySelector(".dca-label");
  const track = fader.querySelector(".track");
  const level = fader.querySelector<HTMLElement>(".level-line");
  if (!cell || !label || !track || !level) return;
  fader.dataset.fits = String(Number(fader.dataset.fits ?? 0) + 1); // how many times this cell was measured (the tests count them)
  const range = fader.querySelector(".limits-inline") !== null;
  const choices: [boolean, boolean, boolean][] = [
    [true, false, false],
    [false, false, false],
    // without a range there are only two presentations to try: the limits' ones would be the same as the second
    ...(range ? ([[false, true, false], [false, true, true]] as [boolean, boolean, boolean][]) : []), // the last: the narrowest there is, kept when none fits
  ];
  const show = ([two, inline, quiet]: [boolean, boolean, boolean]) => {
    fader.classList.toggle("two-lines", two);
    fader.classList.toggle("limits-inline-only", inline);
    fader.classList.toggle("limits-quiet", quiet);
  };
  if (!cell.closest(".dgrid.fine")) {
    show(choices[0]!);
    fader.removeAttribute("data-overflow");
    return;
  }
  const parts = [label, level, fader.querySelector(".limits"), fader.querySelector(".limits-inline")];
  const inside = (el: Element | null) => {
    if (!el || getComputedStyle(el).display === "none") return true;
    const [r, c] = [el.getBoundingClientRect(), cell.getBoundingClientRect()];
    return r.left >= c.left && r.right <= c.right && r.bottom <= c.bottom;
  };
  /** The whole rule on the cell as it is drawn: nothing visible past its left, right or bottom edge, a rail of 40 px. */
  const whole = () => parts.every(inside) && track.getBoundingClientRect().height >= 40;
  for (const [i, choice] of choices.entries()) {
    show(choice);
    if (whole() || i === choices.length - 1) break;
  }
  // when even the narrowest presentation goes past the edges it stays, and says so
  fader.toggleAttribute("data-overflow", !whole());
}
