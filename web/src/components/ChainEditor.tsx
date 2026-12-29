import { useEffect, useMemo, useState, type ReactElement, type RefObject } from "react";
import type { Chain, ChainAfter } from "../../../src/plugins/light/show/model";
import type { Every } from "../../../src/plugins/light/engine/player";
import { chainDelaySeconds, MIN_CHAIN_SECONDS, type ChainLook } from "../../../src/plugins/light/show/look-chain";
import { cmd } from "../api";
import { useDomainEvents } from "../hooks/useTopic";
import { useT } from "../i18n-context";
import { NumberField } from "./SubLookEditor";

type Unit = "cycles" | "beats" | "seconds" | "minutes";
type Count = "auto" | "steps" | "move";
type Candidate = { id: string; name: string };

const unitOf = (after: ChainAfter): Unit => ("cycles" in after ? "cycles" : "beats" in after ? "beats" : after.seconds >= 60 && after.seconds % 60 === 0 ? "minutes" : "seconds");
const amountOf = (after: ChainAfter, unit: Unit): number => ("cycles" in after ? after.cycles : "beats" in after ? after.beats : unit === "minutes" ? after.seconds / 60 : after.seconds);
const limits: Record<Unit, { min: number; max: number }> = { cycles: { min: 0.25, max: 100_000 }, beats: { min: 0.001, max: 100_000 }, seconds: { min: 0.001, max: 86_400 }, minutes: { min: 0.001 / 60, max: 1_440 } };

/** What the form says, as the look stores it (docs/specs/engine-effects-timing.md, « Enchaînement de looks »). */
function afterOf(unit: Unit, amount: number, count: Count): ChainAfter {
  if (unit === "cycles") return count === "auto" ? { cycles: amount } : { cycles: amount, of: count };
  if (unit === "beats") return { beats: amount };
  return { seconds: unit === "minutes" ? amount * 60 : amount };
}

/**
 * The « Ensuite » block of the look editor (T59): the look that takes this one's place after a number of cycles, beats,
 * seconds or minutes. Without one the look loops until it is stopped, as before.
 */
export function ChainEditor({ id, section, then, move, stepCount, timing, bpm, onChange }: {
  id: string;
  /** The editor refuses to save while a number in it does not read. */
  section: RefObject<HTMLDetailsElement | null>;
  then: Chain | undefined;
  /** The look's move, if it has one that moves the heads: its cycle is what « cycles » can count. */
  move?: NonNullable<ChainLook["move"]> | undefined;
  /** The steps the look plays, to tell how long a cycle of them lasts. */
  stepCount: number;
  timing: { every: Every; order: string };
  bpm: number;
  onChange: (then: Chain | undefined) => void;
}): ReactElement {
  const t = useT().chain;
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [unit, setUnit] = useState<Unit>(then ? unitOf(then.after) : "cycles");
  const [open, setOpen] = useState(Boolean(then));
  // built at its first opening, then kept: folded away, a number that does not read still stops the save
  const [built, setBuilt] = useState(open);
  const read = useMemo(() => () => void cmd<Candidate[]>("look.list", { brief: true }).then((looks) => { setCandidates(looks); setLoaded(true); }, () => undefined), []);
  useEffect(read, [read]);
  useDomainEvents(["looks"], read);
  const count: Count = then && "cycles" in then.after ? then.after.of ?? "auto" : "auto";
  const others = candidates.filter((c) => c.id !== id).sort((a, b) => a.name.localeCompare(b.name));
  const known = then ? candidates.some((c) => c.id === then.look) : true;
  const hasMove = move !== undefined;
  const seconds = then ? chainDelaySeconds({ id, then, timing: { every: timing.every, order: timing.order as ChainLook["timing"]["order"] }, move }, stepCount, bpm) : undefined;
  // the stored time is in seconds: the unit says how it is read, and a count in cycles or beats says its own
  const shown: Unit = !then ? unit : "seconds" in then.after && (unit === "seconds" || unit === "minutes") ? unit : unitOf(then.after);
  const set = (patch: { look?: string; unit?: Unit; amount?: number; count?: Count }) => {
    const nextUnit = patch.unit ?? shown;
    const target = patch.look ?? then?.look;
    if (!target) return;
    const timed = (u: Unit) => u === "seconds" || u === "minutes";
    // seconds and minutes are the same time written twice: changing from one to the other keeps it
    const kept = then && patch.unit !== undefined && "seconds" in then.after && timed(nextUnit) ? then.after.seconds / (nextUnit === "minutes" ? 60 : 1) : undefined;
    const fallback = nextUnit === "cycles" ? 4 : nextUnit === "beats" ? 16 : nextUnit === "minutes" ? 1 : 30;
    const amount = patch.amount ?? kept ?? (then && patch.unit === undefined ? amountOf(then.after, shown) : fallback);
    onChange({ look: target, after: afterOf(nextUnit, amount, nextUnit === "cycles" ? patch.count ?? count : "auto") });
  };
  return (
    <details ref={section} className="chain-editor" open={open} onToggle={(e) => { setOpen(e.currentTarget.open); if (e.currentTarget.open) setBuilt(true); }}>
      <summary>{t.title}{then && <span className="sub-look-count" role="img" aria-label={t.set}>1</span>}</summary>
      {built && <>
      <p className="hint">{t.help}</p>
      <label className="field">
        <span>{t.next}</span>
        <select value={then?.look ?? ""} onChange={(e) => e.target.value ? set({ look: e.target.value }) : onChange(undefined)}>
          <option value="">{t.none}</option>
          {then && !known && loaded && <option value={then.look}>{t.missing.replace("{id}", () => then.look)}</option>}
          {others.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      {then && (
        <div className="chain-settings" role="group" aria-label={t.title}>
          <NumberField key={shown} label={t.after} value={amountOf(then.after, shown)} min={limits[shown].min} max={limits[shown].max} onChange={(amount) => set({ amount })} />
          <label className="field">
            <span>{t.unit}</span>
            <select value={shown} onChange={(e) => { const next = e.target.value as Unit; setUnit(next); set({ unit: next }); }}>
              <option value="cycles">{t.cycles}</option><option value="beats">{t.beats}</option><option value="seconds">{t.seconds}</option><option value="minutes">{t.minutes}</option>
            </select>
          </label>
          {shown === "cycles" && (
            <label className="field">
              <span>{t.count}</span>
              <select value={count} onChange={(e) => set({ count: e.target.value as Count })}>
                <option value="auto">{t.countAuto}</option><option value="steps">{t.countSteps}</option><option value="move" disabled={!hasMove}>{t.countMove}</option>
              </select>
            </label>
          )}
          {count === "move" && !hasMove && shown === "cycles" && <p className="warn" role="status">{t.noMove}</p>}
          {seconds !== undefined && seconds < MIN_CHAIN_SECONDS && <p className="warn" role="status"><span aria-hidden="true">⚠ </span>{t.quick.replace("{n}", String(MIN_CHAIN_SECONDS))}</p>}
          {seconds !== undefined && seconds >= MIN_CHAIN_SECONDS && <p className="hint">{t.duration.replace("{s}", seconds >= 100 ? String(Math.round(seconds)) : seconds.toFixed(1))}</p>}
        </div>
      )}
      </>}
    </details>
  );
}
