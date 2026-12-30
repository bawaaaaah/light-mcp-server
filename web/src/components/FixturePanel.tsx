import { wholeChannelOf } from "../../../src/plugins/light/show/fader-channel.js";
/**
 * Control panel of a fixture held on the stage plan (docs/specs/venue-fixtures-stage.md, « Lyres »):
 * it moves its head with the XY pad (`position.set`, a manual position that wins over the looks), and
 * drives its light's channels as channel faders — at the first touch of a channel, `fader.channel`
 * creates a fader for this one channel (at the gesture's level, dosed by the DCAs like any other
 * fader), then `fader.level` follows the gesture. Mounted per fixture (keyed by its id). The sections close themselves
 * by right: « Mouvement » only shows itself with `commands:position` (and a head to move), « Lumière »
 * with `show:write` and `commands:level` (else a line says what is missing). Lives on the Venue
 * page's plan only, where the selection is.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { can, cmd, type Role } from "../api";
import { useMe } from "../app-context";
import { useT } from "../i18n-context";
import { useDomainEvents, useTopic } from "../hooks/useTopic";
import { useThrottledSend, type ThrottledSender } from "../hooks/useThrottledSend";
import { rangeAt, type NamedRange } from "../fader-functions";
import { quoted } from "../typography";
import { stream } from "../ws";
import { LevelHolds } from "../level-holds";
import { FaderTrack } from "./FaderTrack";
import { FloatingSearchPicker } from "./SearchPicker";
import type { SearchItem } from "../search-picker";
import { XyPad } from "./XyPad";
import { FixtureMidiAxes } from "./FixtureMidiAxes";
import { FixturePositions } from "./FixturePositions";
import { useMotionHeads } from "../hooks/useMotionHeads";
import { openManualCalibration } from "../calibrationLink";
import { applyColour, ColourFavoriteButtons, ColourPresetPicker, releaseColour } from "./ColourFavorites";
import { useColoursApplied } from "../hooks/useColourPresets";

interface ChannelMode {
  name: string;
  min: number;
  max: number;
  variants: NamedRange[];
  continuous: boolean;
}
interface ChannelRow {
  offset: number;
  name: string;
  attribute: string;
  color?: string;
  /** A colour channel cut into functions: looks paint it up to here only. */
  ceiling?: number;
  /** A channel cut into functions (venue.fixture.channels): its flat ranges, and the same read as modes (T6). */
  ranges?: NamedRange[];
  modes?: ChannelMode[];
}
/** What fixture.channel.mode answers: the look or faders holding the channel higher, when they do. */
interface ModeSet {
  heldBy?: { looks: { name: string }[]; faders: { name: string }[] };
  below?: true;
  blackout?: true;
  clamps?: { rule: string; name?: string }[];
  dcas?: string[];
  grandMaster?: number;
}

interface FaderRow {
  id: string;
  name: string;
  channels: { fixture: string; offset: number }[];
  level: number;
  /** Set on a fader narrowed to part of the travel (a function, T12): not this panel's. */
  range?: { min: number; max: number };
}
/** Levels of the smoothed faders still on their way (topic light:glide). */
interface Glide {
  faders: Record<string, number>;
}

export function FixturePanel({ fixture, onError, onClose }: { fixture: { id: string; name: string; absent?: boolean }; onError: (msg: string) => void; onClose: () => void }): ReactElement {
  const t = useT();
  const me = useMe() as Role | null;
  const { heads } = useMotionHeads({ fixtures: [fixture.id] });
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  const [faders, setFaders] = useState<FaderRow[]>([]);
  const [patch, setPatch] = useState<{ universe: number; address: number } | null>(null);
  /** The panel’s levels before the channels have their own faders. */
  const [levels, setLevels] = useState<Record<number, number>>({});
  /** Channels whose fader is being created (the gesture's level rides along until it is saved). */
  const working = useRef(new Map<number, { pending?: number }>());
  const [creating, setCreating] = useState<ReadonlySet<number>>(() => new Set());
  /** Channel values read once (a channel shown before its fader exists starts at what the fixture has). */
  const explained = useRef(new Set<string>());
  /** A DMX frame for the active universe and watched slots. */
  const [out, setOut] = useState<{ universe: number; slots: string; values: Uint8Array } | null>(null);
  /** The channel whose mode list is open, by offset. */
  const [picking, setPicking] = useState<{ offset: number; anchor: HTMLButtonElement } | null>(null);
  /** Each channel's mode button, by offset: the focus goes back there when its list closes. */
  const modeButtons = useRef<Record<number, HTMLButtonElement | null>>({});
  const closePicker = () => {
    const back = picking ? modeButtons.current[picking.offset] : undefined;
    setPicking(null);
    back?.focus();
  };
  /** By offset: the range last asked from the panel, and who held the channel higher then (or the blackout). */
  const [asked, setAsked] = useState<Record<number, { min: number; max: number; above: string; below: string }>>({});

  /** The levels still being written: a read answering meanwhile does not put the older one back. */
  const [holds] = useState(() => new LevelHolds());
  /** The latest fader.list asked: an older one answering after it is dropped. */
  const fadersAsked = useRef(0);
  const read = useCallback(() => {
    const stamp = ++fadersAsked.current;
    void cmd<FaderRow[]>("fader.list")
      .then((rows) => {
        if (stamp !== fadersAsked.current) return;
        // a fader still being created has its gesture's level in `working`, not yet in the holds
        const creatingLevel = (f: FaderRow) => {
          const offset = wholeChannelOf(f, fixture.id);
          const pending = offset === undefined ? undefined : working.current.get(offset)?.pending;
          return pending === undefined ? f : { ...f, level: pending };
        };
        setFaders(holds.keep("fader", rows, (f, level) => ({ ...f, level })).map(creatingLevel));
      })
      .catch(() => undefined);
    // channels that can be dosed: everything but the pan and tilt of a moving head, whatever the rest does
    void cmd<{ id: string; channels: ChannelRow[] }[]>("venue.fixture.channels")
      .then((rows) => setChannels((rows.find((r) => r.id === fixture.id)?.channels ?? []).filter((c) => c.attribute !== "pan" && c.attribute !== "tilt")))
      .catch(() => undefined);
    void cmd<{ id: string; universe: number; address: number }[]>("venue.fixture.list")
      .then((rows) => {
        const row = rows.find((r) => r.id === fixture.id);
        setPatch(row ? { universe: row.universe, address: row.address } : null);
      })
      .catch(() => undefined);
  }, [fixture.id, holds]);
  useEffect(read, [read]);
  // The shared motion store follows positions itself; this read concerns the light faders and patch.
  useDomainEvents(["patch", "faders", "playback", "colours", "settings", "show"], read);
  const glide = useTopic<Glide>("light:glide", { faders: {} });
  // Follow the channels whose mode or colour-wheel position is shown. Only their byte changes redraw the panel.
  const universe = patch?.universe;
  const watchedKey = patch ? channels
    .filter((c) => c.modes?.length || c.attribute === "colorWheel")
    .map((c) => patch.address - 1 + c.offset)
    .join(",") : "";
  useEffect(() => {
    if (!watchedKey || universe === undefined) return;
    const slots = watchedKey.split(",").map(Number);
    let lastSeen = "";
    return stream.subscribe(
      "light:dmx",
      (d) => {
        const mine = (d as { universes: [number, Uint8Array][] }).universes.find(([u]) => u === universe);
        if (!mine) return;
        const seen = slots.map((i) => mine[1][i] ?? 0).join(",");
        if (seen === lastSeen) return;
        lastSeen = seen;
        setOut({ universe, slots: watchedKey, values: mine[1] });
      },
      { universes: [universe] },
    );
  }, [universe, watchedKey]);

  /** The channel faders that drive one channel of this fixture over its whole travel, by channel offset (as fader.channel finds them). */
  const byOffset = new Map<number, FaderRow>();
  for (const fader of faders) {
    const offset = wholeChannelOf(fader, fixture.id);
    if (offset !== undefined) byOffset.set(offset, fader);
  }
  const head = heads.find((h) => h.id === fixture.id);
  // the colour applied by hand to this fixture (T41): marked, and its wheel said held by it
  const heldColour = useColoursApplied().fixtures[fixture.id];
  const may = (right: string) => (me ? can(me, right) : false);

  // A channel without a fader shows what the fixture has now: its future fader starts there.
  useEffect(() => {
    if (!patch) return;
    for (const c of channels) {
      const key = `${fixture.id}:${c.offset}`;
      if (byOffset.has(c.offset) || explained.current.has(key)) continue;
      explained.current.add(key);
      void cmd<{ value: number }>("dmx.explain", { universe: patch.universe, channel: patch.address + c.offset })
        .then((e) => {
          if (!working.current.has(c.offset)) setLevels((l) => ({ ...l, [c.offset]: Math.round(((e.value ?? 0) / 255) * 1000) / 1000 }));
        })
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channels, patch, byOffset]);

  /** The levels on their way, by fader: one write on the wire at a time, so that a slow one never lands after a later one. */
  const levelSend: ThrottledSender<Record<string, number>> = useThrottledSend<Record<string, number>>(
    async (pending) => {
      for (const [id, level] of Object.entries(pending)) await cmd("fader.level", { id, level }).catch((e: Error) => onError(e.message));
    },
    {
      merge: (pending, next) => ({ ...pending, ...next }),
      onSettled: () => {
        if (!levelSend.idle()) return;
        // read what the server made of the levels held (a refused write differs)
        if (holds.release(levelSend).size) read();
      },
    },
  );

  /** A channel's level: creates its fader on the first touch, from the level the fixture has now. */
  const setChannelLevel = (c: ChannelRow, level: number) => {
    if (fixture.absent || !patch) return;
    setLevels((l) => ({ ...l, [c.offset]: level }));
    // moved by hand: the mode asked from the list no longer is, nothing to say about who holds it
    setAsked((a) => {
      if (!(c.offset in a)) return a;
      const { [c.offset]: _gone, ...rest } = a;
      return rest;
    });
    // the gesture shows at once on this channel's fader, like the dashboards
    setFaders((fs) => fs.map((x) => (wholeChannelOf(x, fixture.id) === c.offset ? { ...x, level } : x)));
    const created = working.current.get(c.offset);
    if (created) {
      created.pending = level;
      return;
    }
    const existing = byOffset.get(c.offset);
    if (existing) {
      holds.hold(levelSend, "fader", existing.id, level);
      levelSend.send({ [existing.id]: level });
      return;
    }
    const wait: { pending?: number } = { pending: level };
    working.current.set(c.offset, wait);
    setCreating((offsets) => new Set(offsets).add(c.offset));
    void (async () => {
      // the server finds or creates the fader of exactly this channel (docs/specs/venue-fixtures-stage.md, « Lyres »)
      const name = `${t.panelFaderPrefix} ${fixture.name} · ${c.name}`;
      const saved = await cmd<FaderRow & { created: boolean }>("fader.channel", { fixture: fixture.id, offset: c.offset, name, level });
      let sent = saved.created ? level : saved.level;
      setFaders((fs) => [...fs.filter((f) => f.id !== saved.id), { ...saved, level: wait.pending ?? sent }]);
      // what the gesture asked while a request was out goes too, until the last value has been sent
      while (wait.pending !== undefined && wait.pending !== sent) {
        sent = wait.pending;
        await cmd("fader.level", { id: saved.id, level: sent });
      }
    })()
      .catch((e: Error) => onError(e.message))
      .finally(() => {
        working.current.delete(c.offset);
        read();
        setCreating((offsets) => {
          const rest = new Set(offsets);
          rest.delete(c.offset);
          return rest;
        });
      });
  };

  /** What goes out on a channel now (light:dmx), once the stream has spoken. */
  const outOf = (c: ChannelRow) => (out && patch && out.universe === patch.universe && out.slots === watchedKey ? out.values[patch.address - 1 + c.offset] : undefined);
  /** The mode and variant a value is in, by their ranges. */
  const modeOf = (c: ChannelRow, value: number | undefined) => {
    if (value === undefined) return undefined;
    for (const m of c.modes ?? []) {
      const v = rangeAt(m.variants, value);
      if (v) return { mode: m, variant: v };
    }
    return undefined;
  };
  /** A channel's mode by name (fixture.channel.mode), through its own fader; who holds it higher is kept to be said. */
  const pickMode = (c: ChannelRow, mode: ChannelMode, variant?: NamedRange) => {
    closePicker();
    // `min` tells two modes of one name apart (« No function » at both ends of a channel)
    void cmd<ModeSet>("fixture.channel.mode", { fixture: fixture.id, offset: c.offset, mode: mode.name, min: mode.min, ...(variant ? { variant: variant.name, variantMin: variant.min } : {}) })
      .then((r) => {
        const v = variant ?? mode.variants[0]!;
        const heldBy = [...(r.heldBy?.looks ?? []), ...(r.heldBy?.faders ?? [])].map((x) => quoted(t, x.name)).join(", ");
        // below the range: a blackout, the DCA dosing this fader, or a rule bounding the channel says why
        const below = r.blackout
          ? t.fixtureMode.blackout
          : [
              r.dcas?.length === 1 ? t.fixtureMode.dosedBy.replace("{dca}", () => r.dcas![0]!) : r.dcas?.length ? t.fixtureMode.dosedByMany.replace("{list}", () => r.dcas!.map((d) => quoted(t, d)).join(", ")) : "",
              r.grandMaster !== undefined ? t.fixtureMode.grandMasterBelow.replace("{n}", String(Math.round(r.grandMaster * 100))) : "",
              r.clamps?.length ? t.fixtureMode.boundBy.replace("{rules}", () => r.clamps!.map((x) => quoted(t, x.name ?? x.rule)).join(", ")) : "",
            ]
              .filter(Boolean)
              .join(" ");
        setAsked((a) => ({ ...a, [c.offset]: { min: v.min, max: v.max, above: heldBy ? t.fixtureMode.heldBy.replace("{who}", () => heldBy) : "", below } }));
      })
      .catch((e: Error) => onError(e.message));
  };
  const modeItems = (c: ChannelRow): SearchItem[] => {
    const now = modeOf(c, outOf(c));
    const range = (r: { min: number; max: number }) => `${r.min}–${r.max}`;
    const rangeKey = (r: NamedRange) => `${r.min}:${r.max}:${r.name.trim()}`;
    const images = new Map<string, NamedRange["artwork"]>();
    for (const r of c.ranges ?? []) {
      const key = rangeKey(r);
      // A command cannot distinguish two identically named capabilities at the same bounds.
      images.set(key, images.has(key) ? undefined : r.artwork);
    }
    const art = (v: NamedRange) => images.get(rangeKey(v));
    return (c.modes ?? []).flatMap((m) => {
      // a mode's own row sets its first variant: it shows that variant's values, the ones it sends
      const row: SearchItem = { key: `m:${m.name}:${m.min}`, label: m.name, artwork: art(m.variants[0]!), detail: range(m.variants[0]!), current: m.variants.length < 2 && now?.mode === m };
      if (m.variants.length < 2) return [row];
      return [row, ...m.variants.map((v) => ({ key: `v:${v.name}:${v.min}`, label: v.name, artwork: art(v), detail: range(v), parent: row.key, current: now?.variant === v }))];
    });
  };
  const onModePick = (c: ChannelRow, item: SearchItem) => {
    for (const m of c.modes ?? []) {
      if (item.key === `m:${m.name}:${m.min}`) return pickMode(c, m);
      const v = m.variants.find((x) => item.key === `v:${x.name}:${x.min}`);
      if (v) return pickMode(c, m, v);
    }
  };

  const faderRow = (c: ChannelRow) => {
    const f = byOffset.get(c.offset);
    const actual = outOf(c);
    const wheel = c.attribute === "colorWheel";
    const wheelHeld = wheel && Boolean(heldColour);
    const outputLevel = wheel && actual !== undefined ? actual / 255 : undefined;
    // A wheel without its own fader follows the output, including when a held colour is released.
    const channelLevel = creating.has(c.offset) ? levels[c.offset] : outputLevel ?? levels[c.offset];
    const level = f?.level ?? channelLevel ?? 0;
    const shownLevel = wheelHeld ? outputLevel ?? level : level;
    const now = c.modes?.length ? modeOf(c, actual) : undefined;
    const shown = now ? (now.mode.variants.length > 1 ? now.variant.name : now.mode.name) : t.fixtureMode.between;
    return (
      <div key={c.offset} className="fader" style={c.color ? ({ "--wc": c.color } as CSSProperties) : undefined}>
        {c.modes?.length
          ? (() => {
              const text = t.fixtureMode.pick.replace("{channel}", () => c.name).replace("{mode}", () => actual === undefined ? "…" : shown);
              return (
                <button
                  type="button"
                  className="mode-button"
                  ref={(el) => void (modeButtons.current[c.offset] = el)}
                  title={`${text} — ${t.fixtureMode.pickHelp}`}
                  aria-haspopup="dialog"
                  aria-expanded={picking?.offset === c.offset}
                  // the open list closes on a press elsewhere: this press toggles it instead of reopening it
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => (picking?.offset === c.offset ? closePicker() : setPicking({ offset: c.offset, anchor: e.currentTarget }))}
                >
                  <span className="mode-text">{text}</span>
                  <span aria-hidden> ▾</span>
                </button>
              );
            })()
          : null}
        <FaderTrack
          label={`${t.channelFader} ${c.name}`}
          value={level}
          displayValue={shownLevel}
          sent={!wheelHeld && f ? glide.faders[f.id] : undefined}
          valueText={wheelHeld && actual !== undefined ? String(actual) : undefined}
          disabled={false}
          interactive={true}
          onChange={(v) => setChannelLevel(c, v)}
          ranges={c.ranges}
          rangesLabel={t.fixtureMode.ranges.replace("{channel}", () => c.name)}
          {...(c.ceiling === undefined ? {} : { describedBy: `ceiling-${fixture.id}-${c.offset}` })}
        >
          {c.ceiling !== undefined && <span className="mark cap" aria-hidden style={{ bottom: `${(c.ceiling / 255) * 100}%` }} />}
        </FaderTrack>
        <span className="value">{Math.round(shownLevel * 100)}%</span>
        <label title={c.name}>{c.name}</label>
        {c.ceiling !== undefined && <small className="hint channel-ceiling" id={`ceiling-${fixture.id}-${c.offset}`}>{t.headCeiling.replace("{value}", String(c.ceiling))}</small>}
        {wheelHeld && <small className="hint wheel-held">{t.colours.wheelHeld}</small>}
      </div>
    );
  };
  /** The channels whose asked mode does not go out: someone holds them higher (highest takes precedence, decision T6). */
  const held = channels.flatMap((c) => {
    const a = asked[c.offset];
    const v = outOf(c);
    // HTP: held above the range by a look or a fader; below it, a blackout, a DCA or a rule
    const say = v === undefined || !a ? "" : v > a.max ? a.above : v < a.min ? a.below : "";
    return say ? [{ c, say }] : [];
  });
  const open = channels.find((c) => c.offset === picking?.offset);

  return (
    <div className="fixture-panel">
      <div className="row">
        <strong>{fixture.name}</strong>
        <button className="ghost" title={t.closePanel} aria-label={`${t.closePanel} ${fixture.name}`} onClick={onClose}>
          ✕
        </button>
      </div>
      {fixture.absent && <small className="hint">{t.panelAbsent}</small>}
      {!fixture.absent && (
        <>
          {head && (
            <section>
              <h4>{t.panelMovement}</h4>
              {may("commands:position") ? (
                <>
                  {/* the panel hides what the role may not write: « Enregistrer la position » only with `show:write` */}
                  <XyPad fixture={fixture.id} label={fixture.name} onError={onError} restControls showZones {...(may("show:write") ? { savePosition: { allowed: true } } : {})} />
                  {may("midi:configure") && <FixtureMidiAxes fixture={fixture} onError={onError} />}
                  <FixturePositions fixture={fixture} canSave={may("show:write")} />
                  {may("show:write") && <button type="button" className="ghost panel-calibrate" title={t.manualCal.openHelp} onClick={() => openManualCalibration(fixture.id)}>{t.manualCal.open}<span aria-hidden="true"> →</span></button>}
                </>
              ) : (
                <small className="hint">{t.panelNoPositionRight}</small>
              )}
            </section>
          )}
          {/* a saved colour applied by hand (T41): the favourites, every saved colour, and the colour given back */}
          {may("commands:trigger") && channels.some((c) => ["red", "green", "blue"].includes(c.color ?? "") || c.attribute === "colorWheel") && (
            <section className="panel-colours">
              <h4>{t.colours.panelTitle}</h4>
              <ColourFavoriteButtons held={heldColour} label={(p) => t.colours.apply.replace("{name}", () => p.name)} onPick={(p) => void applyColour(t, p, { fixtures: [fixture.id] })} />
              <div className="row">
                <ColourPresetPicker title={t.colours.pick} className="colour-pick" held={heldColour} onPick={(p) => void applyColour(t, p, { fixtures: [fixture.id] })}>
                  {t.colours.allPresets}
                </ColourPresetPicker>
                <button type="button" className="colour-release" title={t.colours.releaseHelp} disabled={!heldColour} onClick={() => void releaseColour(t, { fixtures: [fixture.id] })}>
                  {t.colours.release}
                </button>
              </div>
              <small className="hint">{t.colours.applyHelp}</small>
            </section>
          )}
          <section>
            <h4>{t.panelLight}</h4>
            {may("show:write") && may("commands:level") ? (
              channels.length ? (
                <>
                  <div className="panel-channels">{channels.map(faderRow)}</div>
                  {open?.modes && picking && <FloatingSearchPicker key={open.offset} anchor={picking.anchor} title={`${open.name} — ${t.fixtureMode.pickHelp}`} items={modeItems(open)} onPick={(i) => onModePick(open, i)} onClose={closePicker} />}
                  {held.map(({ c, say }) => (
                    <p key={c.offset} className="warn" role="status">
                      {c.name}
                      {t.colon} {say}
                    </p>
                  ))}
                </>
              ) : (
                <small className="hint">{t.panelNoDefinition}</small>
              )
            ) : (
              <small className="hint">{t.panelNoLevelRight}</small>
            )}
          </section>
        </>
      )}
    </div>
  );
}
