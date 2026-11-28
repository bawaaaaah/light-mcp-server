import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { cmd, lightState } from "../api";
import { useT } from "../i18n-context";
import { control, stream } from "../ws";
import { quoted } from "../typography";
import { FixtureReset } from "../components/FixtureReset";
import type { ChannelExplanation, ResetPreview } from "../../../src/plugins/light/show/runtime";

interface Patched {
  id: string;
  name: string;
  universe: number;
  address: number;
  channels: { offset: number; name: string }[];
}

const PATCHED_ONLY = "console.patchedOnly";

interface Explain extends Pick<ChannelExplanation, "blockedBy"> {
  universe: number;
  channel: number;
  value: number;
  parked?: number;
  /** `head`: the colour head it drives on a fixture with several (0-based); `accent`: that head is the halo. */
  fixture?: { id: string; name: string; offset: number; channel?: string; attribute?: string; definition: boolean; head?: number; accent?: true };
  /** A colour channel: the looks painting its head (or the whole fixture) now. */
  paintingLooks?: { id: string; name: string; level?: number }[];
  /** Every DCA covering the fixture, each once: `own` is the factor multiplied; `dosesRaw` on its light channel (a raw write there is dosed). */
  intensity?: { grandMaster: number; dcas: { id: string; name: string; own: number; effective: number }[]; factor: number; dosesRaw?: true };
  /** Not a light channel: neither the grand master nor any DCA doses it. */
  undosed?: true;
  /** The DCAs channel faders link to this light channel: they dose the looks writing it too. */
  faderDcas?: { dcas: { id: string; name: string; own: number }[]; factor: number };
  /** `effective`: the fader's own value here, its DCAs (`dcas`) and the grand master when it reaches it; `doses` on a colour fixture's dimmer. */
  faders: { id: string; name: string; level: number; travel: number; dca?: string; effective: number; dcas: { id: string; name: string; own: number }[]; grandMaster?: number; doses?: true }[];
  /** `level`: what the groups including the look give it on this fixture, when below 100 %. */
  rawLooks: { id: string; name: string; leaving?: true; level?: number }[];
  clamps: { rule: string; name?: string; from: number; to: number }[];
  /** On a fixture whose tracks are enabled (T5): whether this channel follows the fades or jumps at mid-fade. */
  track?: "fade" | "jump";
  /** A pan/tilt channel: who places that axis in the motion layer, the glide under way, and who it masks. */
  motion?: {
    axis: "pan" | "tilt";
    layer: "lock" | "manual" | "target" | "look" | "hold" | "rest";
    owner: string | null;
    name?: string;
    moving: boolean;
    from?: number;
    to?: number;
    remainingMs?: number;
    error?: string;
    masked: { owner: string; name?: string; released?: true }[];
  };
  /** A lamp's colour wheel: the slot held (its real colour, two joined by « + » for a split slot), the colour asked and the gap between them (OKLab). */
  wheel?: { slot: string; color: string; asked?: string; gap: number };
  /** Its fixture has Reset channels, held at rest by the built-in protection: fixture.reset resets it on purpose. */
  resettable?: boolean;
  /** Those channels, the Reset range each would send, and the seconds left while a reset runs. */
  reset?: ResetPreview & { secondsLeft?: number };
}

/** The last DMX slot of a universe: a fixture running past it loses its last channels. */
const SLOTS = 512;

const pct = (x: number) => `${Math.round(x * 100)} %`;

/** The layer of a claim, from its owner ("manual", "target:<id>", "look:<id>"). */
const maskedLayer = (owner: string): "manual" | "target" | "look" => (owner === "manual" ? "manual" : owner.startsWith("target:") ? "target" : "look");

/** Who holds an axis of a moving head, in words: its layer, with the look's name when a look does. */
function motionOwner(t: ReturnType<typeof useT>, layer: NonNullable<Explain["motion"]>["layer"], owner: string | null, name?: string): string {
  if (layer === "look") return `${t.whyMotionLook} ${quoted(t, name ?? owner?.replace(/^look:/, "") ?? "")}`;
  return { lock: t.whyMotionLock, manual: t.whyMotionManual, target: t.whyMotionTarget, hold: t.whyMotionHold, rest: t.whyMotionRest }[layer];
}

/** A wheel colour (or two, « #a+#b ») as swatches before its hex. */
function WheelColors({ hex }: { hex: string }) {
  return (
    <>
      {hex.split("+").map((h) => (
        <span key={h} className="swatch-dot" style={{ background: h }} />
      ))}
      {hex}
    </>
  );
}

/** Why a channel has its value, one line per cause, as the console's « why » panel says it. */
function WhyPanel({ why, onClose, onError, onRelease }: { why: Explain; onClose: () => void; onError: (message: string) => void; onRelease?: () => Promise<boolean> }) {
  const t = useT();
  const closeButton = useRef<HTMLButtonElement>(null);
  const f = why.fixture;
  // Escape closes the panel, like the ✕ (a modal open above it keeps its own Escape)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("[role=dialog], dialog[open]")) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <section className="report why" aria-label={`${t.whyChannel} ${why.channel}`}>
      <div className="row">
        <strong>
          U{why.universe}.{why.channel} = {why.value}
        </strong>
        <span className="grow" />
        {onRelease && (
          <button
            onClick={() =>
              // the button leaves with the forcing: once it worked, the focus stays in the panel; on a refusal nothing moves
              void onRelease().then((done) => done && closeButton.current?.focus())
            }
          >
            {t.releaseChannel}
          </button>
        )}
        <button ref={closeButton} className="ghost" aria-label={t.close} onClick={onClose}>
          ✕
        </button>
      </div>
      <ul>
        {why.parked !== undefined && <li className="warn">{t.whyParked.replace("{v}", String(why.parked))}</li>}
        {f ? (
          <li>
            {f.name} · {t.whyChannelOf} {f.offset}
            {f.channel ? ` (${f.channel}${f.attribute ? `, ${f.attribute}` : ""})` : ""}
            {f.head !== undefined && ` · ${f.accent ? t.headAccent : `${t.headZone} ${f.head + 1}`}`}
            {!f.definition && <span className="badge conflict"> {t.noDefinition}</span>}
          </li>
        ) : (
          <li className="hint">{t.whyNoFixture}</li>
        )}
        {why.blockedBy?.map(({ selector, channel, name, value, min, max }, index) => (
          <li key={`${selector}:${min}:${max}:${index}`} className="warn">
            {t.dmxDependencies.reason
              .replace("{channel}", String(channel))
              .replace("{value}", String(value))
              .replace("{min}", String(min))
              .replace("{max}", String(max))
              .replace("{name}", () => name)}
          </li>
        ))}
        {why.wheel && (
          <li className="why-wheel">
            {t.whyWheelSlot} {why.wheel.slot} (<WheelColors hex={why.wheel.color} />)
            {why.wheel.asked && (
              <>
                {" · "}
                {t.whyWheelAsked} <WheelColors hex={why.wheel.asked} />
                {" · "}
                {t.whyWheelGap} {why.wheel.gap.toFixed(3).replace(".", t.decimalMark)}
              </>
            )}
          </li>
        )}
        {why.track && <li className="why-track">{why.track === "fade" ? t.whyTrackFade : t.whyTrackJump}</li>}
        {why.motion && (
          <li className="why-motion">
            {t.whyMotion.replace("{axis}", why.motion.axis)}
            {t.colon} {motionOwner(t, why.motion.layer, why.motion.owner, why.motion.name)}
            {why.motion.moving && why.motion.from !== undefined && why.motion.to !== undefined
              ? ` · ${t.whyMotionGlide
                  .replace("{from}", pct(why.motion.from))
                  .replace("{to}", pct(why.motion.to))
                  .replace("{s}", ((why.motion.remainingMs ?? 0) / 1000).toFixed(1).replace(".", t.decimalMark))}`
              : ""}
            {why.motion.error ? ` · ${why.motion.error}` : ""}
          </li>
        )}
        {why.motion?.masked.map((m) => (
          <li key={m.owner} className="why-motion-masked">
            {/* a claim handed back is not masked by whoever holds the axis now: it is simply released */}
            {m.released
              ? `${motionOwner(t, maskedLayer(m.owner), m.owner, m.name)} — ${t.whyMotionReleased}`
              : t.whyMotionMasked.replace("{who}", motionOwner(t, maskedLayer(m.owner), m.owner, m.name)).replace("{by}", motionOwner(t, why.motion!.layer, why.motion!.owner, why.motion!.name))}
          </li>
        ))}
        {why.undosed && !why.wheel && <li className="why-undosed">{t.whyUndosed}</li>}
        {why.intensity && !why.wheel && !why.undosed && (
          <li>
            {t.whyIntensity}{t.colon} {t.grandMasterShort} {pct(why.intensity.grandMaster)}
            {why.intensity.dcas.map((d) => ` × ${d.name} ${pct(d.own)}`).join("")} = {pct(why.intensity.factor)}
          </li>
        )}
        {why.intensity?.dosesRaw && <li className="why-raw-dosed">{t.whyRawDosed}</li>}
        {why.faderDcas && (
          <li className="why-fader-dcas">
            {(why.faderDcas.dcas.length > 1 ? t.whyFaderDcasMany : t.whyFaderDcas) + t.colon} {why.faderDcas.dcas.map((d) => `${d.name} ${pct(d.own)}`).join(" × ")} = {pct(why.faderDcas.factor)}
          </li>
        )}
        {why.faders.map((x) => (
          <li key={x.id}>
            {/* its travel within its range: the first factor of the product shown */}
            {t.whyFader} {quoted(t, x.name)} {pct(x.travel)}
            {x.dcas.map((d) => ` × ${d.name} ${pct(d.own)}`).join("")}
            {x.grandMaster !== undefined ? ` × ${t.grandMasterShort} ${pct(x.grandMaster)}` : ""}
            {x.dcas.length || x.grandMaster !== undefined ? ` → ${pct(x.effective)}` : ""}
            {x.doses ? ` (${t.whyFaderDoses})` : ""}
          </li>
        ))}
        {why.paintingLooks?.length ? (
          <li>
            {t.whyPainting} {why.paintingLooks.map((l) => quoted(t, l.name) + (l.level !== undefined ? ` ${t.whyLookLevel.replace("{pct}", pct(l.level))}` : "")).join(", ")}
          </li>
        ) : null}
        {why.rawLooks.map((l) => (
          <li key={l.id}>
            {t.whyRawLook} {quoted(t, l.name)}
            {l.level !== undefined ? ` ${t.whyLookLevel.replace("{pct}", pct(l.level))}` : ""}
            {l.leaving ? ` (${t.whyLeaving})` : ""}
          </li>
        ))}
        {why.clamps.map((c, i) => (
          <li key={i} className="warn">
            {t.whyClamp.replace("{rule}", c.name ?? c.rule).replace("{from}", String(c.from)).replace("{to}", String(c.to))}
          </li>
        ))}
      </ul>
      {f && why.resettable && why.reset && (
        <FixtureReset key={f.id} fixture={f} preview={why.reset} secondsLeft={why.reset.secondsLeft} onError={onError} />
      )}
    </section>
  );
}

/** A gesture shown before the server confirms it: its value (null: let go), its number, and the revision its answer carried once it came. */
interface Guess {
  value: number | null;
  id: number;
  rev?: number;
}

/** How long a gesture may stay shown without the server's word: past it, the console shows what the server says (a lost answer, a link cut). */
const GUESS_TTL_MS = 5000;

/**
 * DMX console: one fader per channel, live output values, park/release (docs/specs/ui-dashboards.md).
 * By default it shows the patched channels grouped by fixture, with their names, as a console's
 * fixture sheet does; « tous les canaux » brings back the 512.
 */
export function ConsolePage(): ReactElement {
  const t = useT();
  const [universe, setUniverse] = useState(1);
  const [count, setCount] = useState(1);
  /** The last output values received, kept with their universe: another universe never shows them. */
  const [frame, setFrame] = useState<{ universe: number; values: Uint8Array } | null>(null);
  /** What the server says is forced, per universe (light:parked), whoever forced it; null until its first message. */
  const [published, setPublished] = useState<Record<number, Record<number, number>> | null>(null);
  /**
   * Gestures made here, shown at once (value null: let go). A channel keeps its latest gesture until a message of light:parked is at
   * least as recent as the answer to it (the revision both carry): an older message must not put the old value back, and a newer
   * one is the server's word, whatever it says. After GUESS_TTL_MS, or on the first message after the link came back, the server is
   * believed anyway.
   */
  const [optimistic, setOptimistic] = useState<Record<number, Record<number, Guess>>>({});
  const publishedNow = useRef<{ rev: number; universes: Record<number, Record<number, number>> } | null>(null);
  /** The control link was lost: the next message of light:parked is the state after the reconnection, and wins over every guess. */
  const linkLost = useRef(false);
  /** The commands that change what is forced, one after the other: two requests in flight could run on the server in the other order. */
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  function enqueue<T>(op: () => Promise<T>): Promise<T> {
    const done = chain.current.then(op, op);
    chain.current = done.catch(() => undefined);
    return done;
  }
  const gestures = useRef(0);
  const [patch, setPatch] = useState<Patched[] | null>(null);
  const [patchedOnly, setPatchedOnly] = useState(() => {
    try {
      return localStorage.getItem(PATCHED_ONLY) !== "0";
    } catch {
      return true;
    }
  });
  const [error, setError] = useState("");
  /** The channel whose value is explained (dmx.explain), read again every second while open. */
  const [explained, setExplained] = useState<number | null>(null);
  /** Stable: the panel's Escape listener is added once, not at every render. */
  const closeWhy = useCallback(() => setExplained(null), []);
  const [why, setWhy] = useState<Explain | null>(null);
  useEffect(() => {
    if (explained === null) return setWhy(null);
    let current = true;
    let polling = false;
    const load = async () => {
      if (polling) return;
      polling = true;
      try {
        const result = await cmd<Explain>("dmx.explain", { universe, channel: explained });
        if (current) setWhy(result);
      } catch (cause) {
        if (current) {
          setWhy(null);
          setError((cause as Error).message);
        }
      } finally {
        polling = false;
      }
    };
    void load();
    const poll = window.setInterval(() => void load(), 1000);
    return () => {
      current = false;
      window.clearInterval(poll);
    };
  }, [explained, universe]);
  /** The fader moves waiting for the next frame, by universe then channel. */
  const pending = useRef(new Map<number, Map<number, { value: number; id: number }>>());
  const timer = useRef<number | null>(null);
  /** The universe on screen now: an answer about another universe must not touch what is shown. */
  const shown = useRef(universe);
  shown.current = universe;
  const parked = useMemo(() => {
    const forced = { ...published?.[universe] };
    for (const [channel, { value }] of Object.entries(optimistic[universe] ?? {})) if (value === null) delete forced[Number(channel)];
    else forced[Number(channel)] = value;
    return forced;
  }, [published, optimistic, universe]);
  const values = frame?.universe === universe ? frame.values : null;
  /** Shows gestures at once; returns each channel's gesture number, to settle it when the server answers. */
  const guess = (u: number, moves: Record<number, number | null>): Record<number, number> => {
    const ids = Object.fromEntries(Object.keys(moves).map((ch) => [ch, ++gestures.current]));
    setOptimistic((o) => ({ ...o, [u]: { ...o[u], ...Object.fromEntries(Object.entries(moves).map(([ch, value]) => [ch, { value, id: ids[Number(ch)]!, rev: undefined }])) } }));
    window.setTimeout(() => forget(u, ids), GUESS_TTL_MS);
    return ids;
  };
  /** Stops showing these gestures (a later gesture of a channel stays). */
  const forget = (u: number, ids: Record<number, number>) =>
    setOptimistic((o) => (o[u] ? { ...o, [u]: Object.fromEntries(Object.entries(o[u]).filter(([ch, g]) => ids[Number(ch)] !== g.id)) } : o));
  /** The server answered these gestures with this revision: shown until a message at least as recent (or one already is). */
  const settled = (u: number, ids: Record<number, number>, rev: number) =>
    setOptimistic((o) => {
      const mine = { ...o[u] };
      for (const [ch, id] of Object.entries(ids)) {
        const g = mine[Number(ch)];
        if (g?.id !== id) continue; // a later gesture of this channel took over
        if ((publishedNow.current?.rev ?? -1) >= rev) delete mine[Number(ch)];
        else mine[Number(ch)] = { ...g, rev };
      }
      return { ...o, [u]: mine };
    });
  /** A refusal: said if its universe is on screen, and the gestures it refused are no longer shown. */
  const refused = (u: number, e: Error, ids: Record<number, number>) => {
    if (shown.current === u) setError(e.message);
    forget(u, ids);
  };
  useEffect(() => {
    void lightState()
      .then((s) => setCount(s.universes))
      .catch(() => undefined);
    void Promise.all([
      cmd<{ id: string; name: string; universe: number; address: number }[]>("venue.fixture.list"),
      cmd<{ id: string; channels: { offset: number; name: string }[] }[]>("venue.fixture.channels"),
    ])
      .then(([list, channels]) => setPatch(list.map((f) => ({ ...f, channels: channels.find((c) => c.id === f.id)?.channels ?? [] }))))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    setError(""); // a refusal about the universe left is not news about this one
    setFrame(null); // nor are its output values: none shown until this universe's first frame
    return stream.subscribe(
      "light:dmx",
      (d) => {
        const message = d as { universes: [number, Uint8Array][] };
        const mine = message.universes.find(([u]) => u === universe);
        if (mine) setFrame({ universe, values: new Uint8Array(mine[1]) });
      },
      { universes: [universe] },
    );
  }, [universe]);
  useEffect(
    () =>
      control.subscribe("light:parked", (d) => {
        const message = d as { rev: number; universes: Record<number, Record<number, number>> };
        publishedNow.current = message;
        setPublished(message.universes);
        // the server has spoken: what it says is shown for every channel whose latest gesture it has answered no later than this message,
        // and for all of them when the link came back (their answers may never come)
        const reconnected = linkLost.current;
        linkLost.current = false;
        setOptimistic((o) => (reconnected ? {} : Object.fromEntries(Object.entries(o).map(([u, mine]) => [u, Object.fromEntries(Object.entries(mine).filter(([, g]) => g.rev === undefined || g.rev > message.rev))]))));
      }),
    [],
  );
  useEffect(
    () =>
      control.onStatus((up) => {
        if (!up) linkLost.current = true;
      }),
    [],
  );

  /** Coalesces fader moves into one dmx.set per universe, sent when the commands before it are done (so presses made meanwhile share it). */
  const park = (channel: number, value: number) => {
    const queue = pending.current.get(universe) ?? new Map<number, { value: number; id: number }>();
    pending.current.set(universe, queue);
    queue.set(channel, { value, id: guess(universe, { [channel]: value })[channel]! });
    if (timer.current !== null) return;
    timer.current = requestAnimationFrame(() => {
      timer.current = null;
      void enqueue(sendMoves);
    });
  };
  /** Sends what is waiting; a batch emptied by a release is not sent (the server refuses it). Never rejects. */
  const sendMoves = async (): Promise<void> => {
    const batches = [...pending.current];
    pending.current.clear();
    for (const [u, moves] of batches) {
      if (moves.size === 0) continue;
      const ids = Object.fromEntries([...moves].map(([ch, move]) => [ch, move.id]));
      try {
        const { rev } = await cmd<{ rev: number }>("dmx.set", { universe: u, values: Object.fromEntries([...moves].map(([ch, move]) => [ch, move.value])) });
        settled(u, ids, rev);
      } catch (e) {
        refused(u, e as Error, ids);
      }
    }
  };
  /** Lets go of some channels (all of the universe when none is given), after the commands before it; the server's message confirms, a refusal is shown. Resolves to whether it worked. */
  const releaseChannels = (channels?: number[]): Promise<boolean> => {
    const letGo = channels ?? Object.keys(parked).map(Number);
    const queue = pending.current.get(universe);
    for (const ch of letGo) queue?.delete(ch);
    const ids = guess(universe, Object.fromEntries(letGo.map((ch) => [ch, null])));
    const u = universe;
    return enqueue(async () => {
      try {
        const { rev } = await cmd<{ rev: number }>("dmx.release", { universe: u, ...(channels && { channels }) });
        settled(u, ids, rev);
        return true;
      } catch (e) {
        refused(u, e as Error, ids);
        return false;
      }
    });
  };
  const release = (ch: number) => releaseChannels([ch]);
  const showPatchedOnly = (on: boolean) => {
    setPatchedOnly(on);
    try {
      localStorage.setItem(PATCHED_ONLY, on ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  };

  const fixtures = (patch ?? []).filter((f) => f.universe === universe && f.channels.length > 0).sort((a, b) => a.address - b.address);
  const names = new Map<number, { fixture: string; channel: string }>();
  for (const f of fixtures) for (const c of f.channels) names.set(f.address + c.offset, { fixture: f.name, channel: c.name });
  const byFixture = patchedOnly && fixtures.length > 0;

  const fader = (ch: number) => {
    const name = names.get(ch);
    // a fixture running off the universe: its last channels are never sent, nothing to force
    if (ch > SLOTS)
      return (
        <div key={ch} className="ch unsent" title={`${name ? `${name.fixture} · ${name.channel} — ` : ""}${t.channelNotSent}`}>
          <span className="num">{ch}</span>
          <input type="range" min={0} max={255} value={0} disabled aria-label={`${ch} ${name ? `${name.fixture} ${name.channel} ` : ""}— ${t.channelNotSent}`} />
          <span className="val">—</span>
          <span className="unsent-note">{t.channelNotSentShort}</span>
          {name && <span className="lbl">{name.channel}</span>}
        </div>
      );
    const isParked = parked[ch] !== undefined;
    const v = values ? (values[ch - 1] ?? 0) : null; // none until this universe's values arrive
    return (
      <div key={ch} className={`ch${isParked ? " parked" : ""}${explained === ch ? " explained" : ""}`} title={name ? `${name.fixture} · ${name.channel}` : undefined}>
        <button className="num" aria-label={`${t.whyChannel} ${ch}`} aria-pressed={explained === ch} onClick={() => setExplained(explained === ch ? null : ch)}>
          {ch}
        </button>
        <input
          type="range"
          min={0}
          max={255}
          aria-label={name ? `${ch} ${name.fixture} ${name.channel}` : String(ch)}
          value={isParked ? parked[ch] : (v ?? 0)}
          onChange={(e) => park(ch, Number(e.target.value))}
          onDoubleClick={() => void release(ch)}
          title={isParked ? t.releaseHint : ""}
        />
        <span className="val">
          {v ?? "—"}
        </span>
        {name && <span className="lbl">{name.channel}</span>}
      </div>
    );
  };

  return (
    <div className="console">
      <section className="bar">
        <label>
          {t.universe}{" "}
          <select value={universe} onChange={(e) => setUniverse(Number(e.target.value))}>
            {Array.from({ length: count }, (_, i) => i + 1).map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </label>
        {fixtures.length > 0 && (
          <span className="row view-switch" role="radiogroup" aria-label={t.consoleView}>
            <button role="radio" aria-checked={byFixture} className={byFixture ? "ghost on" : "ghost"} onClick={() => showPatchedOnly(true)}>
              {t.patchedChannels}
            </button>
            <button role="radio" aria-checked={!byFixture} className={byFixture ? "ghost" : "ghost on"} onClick={() => showPatchedOnly(false)}>
              {t.allChannels}
            </button>
          </span>
        )}
        <button
          onClick={() =>
            void releaseChannels()
          }
        >
          {t.releaseAll}
        </button>
        {error && (
          <span className="error" onClick={() => setError("")}>
            {error}
          </span>
        )}
      </section>
      {patch !== null && fixtures.length === 0 && <p className="hint">{t.noPatchHere}</p>}
      {why && why.channel === explained && why.universe === universe && <WhyPanel key={`${why.universe}.${why.channel}`} why={why} onClose={closeWhy} onError={(message) => shown.current === why.universe && setError(message)} onRelease={why.parked !== undefined ? () => release(why.channel) : undefined} />}
      {(!why || why.channel !== explained || why.universe !== universe) && <p className="hint">{t.whyChannelHelp}</p>}
      {byFixture ? (
        <div className="channels by-fixture">
          {fixtures.map((f) => (
            <section key={f.id} className="fx" aria-label={f.name}>
              <h3>
                {f.name} <small>U{f.universe}.{f.address}</small>
              </h3>
              <div className="fx-ch">{f.channels.map((c) => fader(f.address + c.offset))}</div>
            </section>
          ))}
        </div>
      ) : (
        <div className="channels">{Array.from({ length: 512 }, (_, i) => fader(i + 1))}</div>
      )}
    </div>
  );
}
