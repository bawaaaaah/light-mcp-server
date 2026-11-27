import { useEffect, useRef, useState, type ReactElement } from "react";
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
  if (!g) return <MissingCell target={w.target} read={env.listsRead.groups} canChoose={env.may("show:write")} />;
  // stop mode: the fader is shown where the DCA really is (on the mark when pushed past it)
  const shown = g.limits?.mode === "scale" ? (g.master?.level ?? 1) : Math.min(g.limits?.max ?? 1, Math.max(g.limits?.min ?? 0, g.master?.level ?? 1));
  const sent = env.glide.groups[g.id];
  return (
    <div className={`fader fill${w.w < 2 ? " narrow" : ""}`}>
      <FaderTrack
        label={`DCA ${g.name}`}
        value={shown}
        sent={sent}
        disabled={!may("commands:level")}
        interactive={!edit}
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
      <span className="value dca">
        {Math.round(shown * 100)}%
        {/* a line of its own, always there: while the level glides it shows the level sent, otherwise
            the effective one (a snapshot read at the last command), so the read-out never changes
            height and the track never moves under the finger */}
        <small className={sent !== undefined ? "sent" : undefined}>{sent === undefined ? `(${Math.round(g.effectiveLevel * 100)}%)` : `→ ${Math.round(sent * 100)}%`}</small>
      </span>
      {g.limits && (g.limits.min !== undefined || g.limits.max !== undefined) && (
        <small className="limits">
          {Math.round((g.limits.min ?? 0) * 100)}–{Math.round((g.limits.max ?? 1) * 100)} %{g.limits.mode === "scale" ? " ↕" : ""}
        </small>
      )}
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
