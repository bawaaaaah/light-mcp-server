/**
 * Channel fader editor (docs/specs/groups-masters.md, « Fader de canaux »): tick fixtures, then the
 * channels to drive by name (Dimmer, Strobe, UV…) — one fader drives them on every ticked fixture
 * at once. Fixtures without a definition take a channel number by hand. Saved with `fader.put`.
 */
import { useEffect, useState, type ReactElement } from "react";
import { useDraftGuard } from "../hooks/useDraftGuard";
import { sameDraft, unordered } from "../draft-guard";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { slug, uniqueId } from "../util";
import { ChannelTree, type PickedChannel } from "./ChannelTree";
import { useUnmountSignal } from "./AskConfirm";
import { confirmDelete } from "./confirmDelete";
import { SmoothingField, type Smoothing } from "./SmoothingField";
import { EditorActions } from "./EditorActions";
import { faderFunctions, functionsOf, unfitted, type NamedRange } from "../fader-functions";
import { FunctionPicker } from "./FunctionPicker";

export interface FaderDraft {
  id: string;
  name: string;
  channels: { fixture: string; offset: number }[];
  level: number;
  /** The DMX values its travel covers (QLC+'s low and high limits). */
  range?: { min: number; max: number };
  dca?: string;
  smoothing?: Smoothing;
  notes?: string;
}
export interface FixtureChannels {
  id: string;
  name: string;
  universe: number;
  address: number;
  type?: string;
  /** The fixture's marker colour (venue.fixture.mark). */
  color?: string;
  /** Manufacturer and model (two models may cut a channel of the same name differently). */
  model?: string;
  /** False when « Éteint » (look.fixtureColour) cannot turn it off: no dimmer, no colour, no shutter with a closed value. */
  turnsOff?: false;
  /** ranges: the named functions of a channel cut into several (a mode, a colour preset, a macro). */
  channels: { offset: number; name: string; attribute: string; dimmer?: boolean; color?: string; ranges?: NamedRange[] }[];
}

export const newFader = (): FaderDraft => ({ id: "", name: "", channels: [], level: 0 });

export function FaderEditor({ initial, existing, onClose }: { initial: FaderDraft; existing: string[]; onClose: () => void }): ReactElement {
  const t = useT();
  const signal = useUnmountSignal();
  const [name, setName] = useState(initial.name);
  const [notes, setNotes] = useState(initial.notes);
  const [all, setAll] = useState<FixtureChannels[]>([]);
  const [channels, setChannels] = useState<PickedChannel[]>(initial.channels);
  const [dca, setDca] = useState(initial.dca ?? "");
  const [range, setRange] = useState(initial.range ?? { min: 0, max: 255 });
  const [smoothing, setSmoothing] = useState(initial.smoothing);
  const [groups, setGroups] = useState<{ id: string; name: string; master?: unknown; members: { fixtures: string[]; groups: string[] } }[]>([]);
  const [error, setError] = useState("");
  const isNew = !initial.id;
  const id = isNew ? uniqueId(slug(name, "fader"), existing) : initial.id;

  useEffect(() => void cmd<typeof groups>("group.list").then(setGroups), []);
  useEffect(() => void cmd<FixtureChannels[]>("venue.fixture.channels").then(setAll), []);
  const dcas = groups.filter((g) => g.master);
  // the named functions of the ticked channels (a gobo wheel, a preset, a macro): one picked by name
  // narrows the fader's travel to it, so the fader still moves inside it (a speed, often)
  const functions = faderFunctions(all, channels);
  /** A limit being typed: kept as text, applied when the field is left or the fader saved (an emptied field must not read 0, nor « 40 » become « 040 », nor « 300 » stop at its « 30 »). */
  const [typing, setTyping] = useState<{ min?: string; max?: string }>({});
  /** The range with what is being typed applied: a number is brought into 0..255, anything else keeps the limit as it was. */
  const settled = (): typeof range => {
    const read = (key: "min" | "max") => {
      const text = typing[key];
      const n = Math.round(Number(text));
      return text === undefined || text.trim() === "" || !Number.isFinite(n) ? range[key] : Math.max(0, Math.min(255, n));
    };
    return { min: read("min"), max: read("max") };
  };
  const limit = (key: "min" | "max") => ({
    value: typing[key] ?? String(range[key]),
    onChange: (e: { target: { value: string } }) => {
      const text = e.target.value;
      setTyping((d) => ({ ...d, [key]: text }));
    },
    onBlur: () => {
      setRange(settled());
      setTyping((d) => ({ ...d, [key]: undefined }));
    },
  });

  // the order of the channels ticked means nothing: compared sorted
  const byChannel = (c: { fixture: string; offset: number }) => `${c.fixture}\u0000${String(c.offset).padStart(4, "0")}`;
  const { requestClose, saving, track } = useDraftGuard({
    changed: () => !sameDraft(
      { name, notes, channels: unordered(channels, byChannel), dca, range: settled(), smoothing },
      { name: initial.name, notes: initial.notes, channels: unordered(initial.channels, byChannel), dca: initial.dca ?? "", range: initial.range ?? { min: 0, max: 255 }, smoothing: initial.smoothing },
    ),
    message: t.draftGuard.fader,
    close: onClose,
  });

  const save = async () => {
    const r = settled();
    setRange(r);
    setTyping({});
    if (!name.trim()) return setError(t.nameRequired);
    if (!channels.length) return setError(t.faderNoChannel);
    if (r.min > r.max) return setError(t.rangeOrder);
    const ranged = r.min > 0 || r.max < 255;
    try {
      // the level is live: the one the fader has now, not the one it had when the editor opened (the light would move)
      const level = isNew ? initial.level : ((await cmd<FaderDraft[]>("fader.list")).find((f) => f.id === id)?.level ?? initial.level);
      await cmd("fader.put", { fader: { id, name, channels, level, ...(ranged ? { range: r } : {}), dca: dca || undefined, smoothing, notes } });
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section className="fader-editor look-editor">
      <h2>{isNew ? t.newFader : `${t.editLook} · ${initial.name}`}</h2>
      <div className="fields">
        <label className="field">
          <span>{t.name}</span>
          <input value={name} onChange={(e) => setName(e.target.value)} />
          {isNew && name && <small>id{t.colon} {id}</small>}
        </label>
        {/* as QLC+'s value range: the fader's whole travel covers low..high only */}
        <label className="field" title={t.rangeHelp}>
          <span>{t.rangeLow}</span>
          <input type="number" min={0} max={255} {...limit("min")} />
        </label>
        <label className="field" title={t.rangeHelp}>
          <span>{t.rangeHigh}</span>
          <input type="number" min={0} max={255} {...limit("max")} />
        </label>
        <label className="field">
          <span>{t.faderDca}</span>
          <select aria-label={t.faderDca} value={dca} onChange={(e) => setDca(e.target.value)}>
            <option value="">—</option>
            {dcas.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
        <SmoothingField value={smoothing} onChange={setSmoothing} />
      </div>
      {dca && <p className="hint fader-dca">{t.faderDcaHelp}</p>}
      {range.min > range.max && (
        <p className="warn" role="alert">
          {t.rangeOrder}
        </p>
      )}
      <p className="hint">{t.faderHelp}</p>
      <ChannelTree fixtures={all} groups={groups} selected={channels} onChange={setChannels} />
      {channels.length > 0 && <FunctionPicker functions={functions} range={range} unfitted={functionsOf(functions, range).length ? unfitted(all, channels, range) : []} onPick={setRange} />}
      <p className="hint">
        {channels.length} {t.faderChannelCount}
      </p>
      <textarea placeholder={t.notes} value={notes ?? ""} onChange={(e) => setNotes(e.target.value || undefined)} />
      <EditorActions
        onSave={() => void track(save())}
        saveDisabled={saving}
        onClose={requestClose}
        closeDisabled={saving}
        onDelete={isNew ? undefined : () => void confirmDelete("fader", initial.id, initial.name, t, undefined, {}, undefined, signal()).then((done) => done && onClose(), (e: Error) => setError(e.message))}
        error={error}
        onDismissError={() => setError("")}
        versions={isNew ? undefined : { collection: "faders", id: initial.id, onRestored: onClose }}
      />
    </section>
  );
}
