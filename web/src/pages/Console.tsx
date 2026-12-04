import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { cmd, getToken, lightState } from "../api";
import { useT } from "../i18n-context";
import { control, stream } from "../ws";
import { quoted } from "../typography";
import { FixtureReset } from "../components/FixtureReset";
import { ActiveFunction } from "../components/ActiveFunction";
import { activeFunction } from "../../../src/plugins/light/venue/active-function.js";
import type { NamedRange } from "../fader-functions";
import type { ChannelExplanation, ResetPreview } from "../../../src/plugins/light/show/runtime";

interface Patched {
  id: string;
  name: string;
  universe: number;
  address: number;
  /** `ranges`: the functions of a channel cut into several (venue.fixture.channels), none for a dimmer or a colour. */
  channels: { offset: number; name: string; ranges?: NamedRange[] }[];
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
  /** A colour channel cut into functions: looks paint it up to `value` only. */
  ceiling?: { value: number; above?: string };
  /** Not a light channel: neither the grand master nor any DCA doses it. */
  undosed?: true;
  /** The DCAs channel faders link to this light channel: they dose the looks writing it too. */
  faderDcas?: { dcas: { id: string; name: string; own: number }[]; factor: number };
  /** `effective`: the fader's own value here, its DCAs (`dcas`) and the grand master when it reaches it; `doses` on a colour fixture's dimmer. */
  faders: { id: string; name: string; level: number; travel: number; dca?: string; effective: number; dcas: { id: string; name: string; own: number }[]; grandMaster?: number; doses?: true }[];
  /** `level`: what the groups including the look give it on this fixture, when below 100 %. */
  rawLooks: { id: string; name: string; leaving?: true; level?: number }[];
  clamps: { rule: string; name?: string; from: number; to: number }[];
  /** On a fixture whose tracks are enabled (T5): whether this channel follows the fades or jumps. */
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
function WhyPanel({ why, fn, onClose, onError, onRelease }: { why: Explain; /** The full name of the function the value is in (a channel cut into functions). */ fn?: string; onClose: () => void; onError: (message: string) => void; onRelease?: () => Promise<boolean> }) {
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
        {fn && <li>{t.rangeName} : {fn}</li>}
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
        {why.ceiling && (
          <li className="why-ceiling">
            {(why.ceiling.above ? t.whyCeiling.replace("{above}", () => why.ceiling!.above!) : t.whyCeilingPlain).replace("{value}", String(why.ceiling.value))}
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
              : t.whyMotionMasked.replace("{who}", () => motionOwner(t, maskedLayer(m.owner), m.owner, m.name)).replace("{by}", () => motionOwner(t, why.motion!.layer, why.motion!.owner, why.motion!.name))}
          </li>
        ))}
        {why.undosed && !why.wheel && <li className="why-undosed">{why.ceiling ? t.whyUndosedFunction : t.whyUndosed}</li>}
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
            {t.whyClamp.replace("{rule}", () => c.name ?? c.rule).replace("{from}", String(c.from)).replace("{to}", String(c.to))}
          </li>
        ))}
      </ul>
      {f && why.resettable && why.reset && (
        <FixtureReset key={f.id} fixture={f} preview={why.reset} secondsLeft={why.reset.secondsLeft} onError={onError} />
      )}
    </section>
  );
}

/** The longest a command that changes what is forced may take: past it the next one goes, and the server's next message tells the truth. */
const COMMAND_TIMEOUT_MS = 5000;
/** The fader being moved keeps the cursor's own value this long after its last move, and until its batch is answered. */
const ACTIVE_MS = 500;

/**
 * The commands that change what is forced run one after the other, for the whole app (the queue outlives the page): two requests in
 * flight could reach the server in the other order, a press after a release ending up undone. `openBatch` holds the presses not yet
 * sent, shared by those made while the command before it runs; a release closes it, so later presses go after the release. A command
 * belongs to the session that made it (its token): it is dropped, not sent, when another has signed in since.
 */
let queue: Promise<unknown> = Promise.resolve();
let openBatch: { session: string | null; moves: Map<number, Map<number, number>>; done: Promise<void> } | null = null;
function enqueue<T>(op: () => Promise<T>): Promise<T> {
  const done = queue.then(op, op);
  queue = done.catch(() => undefined);
  return done;
}
/** A command's failure, for the Consoles on screen to say (each keeps what concerns its session and its universe). */
const failureListeners = new Set<(session: string | null, universe: number, e: Error) => void>();
const send = (name: string, args: unknown, session: string | null) => cmd(name, args, { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS), token: session });
/** Adds a press to the open batch; resolves when the batch is done (sent and answered, or given up). */
function queueMove(universe: number, channel: number, value: number): Promise<void> {
  const session = getToken();
  if (!openBatch || openBatch.session !== session) {
    const batch: NonNullable<typeof openBatch> = (openBatch = { session, moves: new Map(), done: Promise.resolve() });
    batch.done = enqueue(async () => {
      if (openBatch === batch) openBatch = null;
      for (const [u, entries] of batch.moves) {
        if (getToken() !== session) return; // before each request: a session may end while the one before is on its way
        await send("dmx.set", { universe: u, values: Object.fromEntries(entries) }, session).catch((e: Error) => failureListeners.forEach((l) => l(session, u, e)));
      }
    });
  }
  const moves = openBatch.moves.get(universe) ?? new Map<number, number>();
  openBatch.moves.set(universe, moves);
  moves.set(channel, value);
  return openBatch.done;
}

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
  /** The faders being moved ("universe:channel" → the cursor's own value), kept until the last move is old and its batch answered. */
  const [local, setLocal] = useState<Record<string, number>>({});
  const lastMove = useRef(new Map<string, number>());
  const moveCount = useRef(0);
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
  /** The channel explained as the section it was opened in names it (fixture and channel): two fixtures can overlap on one address, the address alone does not tell them apart. */
  const [explainedFrom, setExplainedFrom] = useState<{ key: string; ranges?: NamedRange[] } | null>(null);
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
  /** The universe on screen now: an answer about another universe must not touch what is shown. */
  const shown = useRef(universe);
  shown.current = universe;
  const parked = published?.[universe] ?? {};
  const values = frame?.universe === universe ? frame.values : null;
  useEffect(() => {
    const listener = (session: string | null, u: number, e: Error) => {
      // a wait cut short has no message of ours (the browser's is English): say what it means
      if (session === getToken() && shown.current === u) setError(e.name === "TimeoutError" || e.name === "AbortError" ? t.commandTimedOut : e.message);
    };
    failureListeners.add(listener);
    return () => void failureListeners.delete(listener);
  }, [t]);
  useEffect(() => {
    void lightState()
      .then((s) => setCount(s.universes))
      .catch(() => undefined);
    void Promise.all([
      cmd<{ id: string; name: string; universe: number; address: number }[]>("venue.fixture.list"),
      cmd<{ id: string; channels: { offset: number; name: string; ranges?: NamedRange[] }[] }[]>("venue.fixture.channels"),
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
  useEffect(() => control.subscribe("light:parked", (d) => setPublished((d as { universes: Record<number, Record<number, number>> }).universes)), []);

  /** A press or a drag: the cursor's value shows at once and goes to the server in the next batch. */
  const park = (channel: number, value: number) => {
    const key = `${universe}:${channel}`;
    setLocal((l) => ({ ...l, [key]: value }));
    const move = ++moveCount.current;
    lastMove.current.set(key, move);
    // the cursor's value goes on showing until the last move is old enough and its batch answered: a key step starts from it
    void Promise.all([queueMove(universe, channel, value), new Promise((resolve) => setTimeout(resolve, ACTIVE_MS))]).then(() => {
      if (lastMove.current.get(key) !== move) return;
      lastMove.current.delete(key);
      setLocal((l) => Object.fromEntries(Object.entries(l).filter(([k]) => k !== key)));
    });
  };
  /** Lets go of some channels (all of the universe when none is given), after the commands before it; the server's message shows it. Resolves to whether it worked. */
  const releaseChannels = (channels?: number[]): Promise<boolean> => {
    openBatch = null;
    const u = universe;
    // only this universe's faders let go of their cursor value
    const gone = (key: string) => (channels ? channels.some((ch) => key === `${u}:${ch}`) : key.startsWith(`${u}:`));
    for (const key of [...lastMove.current.keys()]) if (gone(key)) lastMove.current.delete(key);
    setLocal((l) => Object.fromEntries(Object.entries(l).filter(([key]) => !gone(key))));
    const session = getToken();
    return enqueue(async () => {
      if (getToken() !== session) return false;
      return send("dmx.release", { universe: u, ...(channels && { channels }) }, session).then(
        () => true,
        (e: Error) => {
          failureListeners.forEach((l) => l(session, u, e));
          return false;
        },
      );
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
  const names = new Map<number, { fixture: string; channel: string; ranges?: NamedRange[] }>();
  for (const f of fixtures) for (const c of f.channels) names.set(f.address + c.offset, { fixture: f.name, channel: c.name, ...(c.ranges && { ranges: c.ranges }) });
  const byFixture = patchedOnly && fixtures.length > 0;

  /** `meta`: the channel of the section it is drawn in (by fixture); two fixtures can overlap on one address, which the table by address cannot tell apart. */
  const fader = (ch: number, meta?: { fixture: string; channel: string; ranges?: NamedRange[] }) => {
    const name = meta ?? names.get(ch);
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
    const sourceKey = name ? `${name.fixture}\u0000${name.channel}` : "";
    const isParked = parked[ch] !== undefined;
    const own = local[`${universe}:${ch}`]; // the cursor's own value while it moves
    const v = values ? (values[ch - 1] ?? 0) : null; // none until this universe's values arrive
    const cursor = own ?? (isParked ? parked[ch] : (v ?? 0));
    // a channel with functions says its function with its value to a screen reader moving the slider (the label under it is aria-hidden)
    const valueText = name?.ranges?.length ? `${cursor} — ${activeFunction(name.ranges, cursor)?.full ?? t.noFunction}` : undefined;
    return (
      <div key={ch} className={`ch${isParked ? " parked" : ""}${explained === ch && explainedFrom?.key === sourceKey ? " explained" : ""}`} title={name ? `${name.fixture} · ${name.channel}` : undefined}>
        <button className="num" aria-label={`${t.whyChannel} ${ch}`} aria-pressed={explained === ch && explainedFrom?.key === sourceKey} onClick={() => {
          // the same channel closes the panel; another one on the same address moves it there
          const closing = explained === ch && explainedFrom?.key === sourceKey;
          setExplainedFrom(closing ? null : { key: sourceKey, ...(name?.ranges && { ranges: name.ranges }) });
          setExplained(closing ? null : ch);
        }}>
          {ch}
        </button>
        <input
          type="range"
          min={0}
          max={255}
          aria-label={name ? `${ch} ${name.fixture} ${name.channel}` : String(ch)}
          value={cursor}
          aria-valuetext={valueText}
          onChange={(e) => park(ch, Number(e.target.value))}
          onDoubleClick={() => void release(ch)}
          title={isParked ? t.releaseHint : ""}
        />
        <span className="val">
          {v ?? "—"}
        </span>
        {/* the function of the value, following the cursor while it moves (the output frame comes after it) */}
        {name?.ranges?.length ? <ActiveFunction ranges={name.ranges} value={own ?? v ?? undefined} label={`${name.fixture} ${name.channel}`} /> : null}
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
      {why && why.channel === explained && why.universe === universe && <WhyPanel key={`${why.universe}.${why.channel}`} why={why} fn={explainedFrom?.ranges && activeFunction(explainedFrom.ranges, why.value)?.full} onClose={closeWhy} onError={(message) => shown.current === why.universe && setError(message)} onRelease={why.parked !== undefined ? () => release(why.channel) : undefined} />}
      {(!why || why.channel !== explained || why.universe !== universe) && <p className="hint">{t.whyChannelHelp}</p>}
      {byFixture ? (
        <div className="channels by-fixture">
          {fixtures.map((f) => (
            <section key={f.id} className="fx" aria-label={f.name}>
              <h3>
                {f.name} <small>U{f.universe}.{f.address}</small>
              </h3>
              <div className="fx-ch">{f.channels.map((c) => fader(f.address + c.offset, { fixture: f.name, channel: c.name, ...(c.ranges && { ranges: c.ranges }) }))}</div>
            </section>
          ))}
        </div>
      ) : (
        <div className="channels">{Array.from({ length: 512 }, (_, i) => fader(i + 1))}</div>
      )}
    </div>
  );
}
