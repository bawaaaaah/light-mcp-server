import { useEffect, useRef, useState, type ReactElement } from "react";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { firstFreeAddress, overlapping, type PatchSpan } from "../patch-space";
import { slug, uniqueId } from "../util";
import { FixtureModePreview } from "./FixtureModePreview";
import { askConfirm } from "./AskConfirm";
import { hasQxfFile, QxfExport } from "./QxfExport";

/** A definition of the library, as venue.library (forPatch) lists it. */
export interface Def {
  manufacturer: string;
  model: string;
  type: string;
  modes: { name: string; channels: number; heads: number }[];
}

/**
 * « Ajouter un appareil »: a definition, a mode, a name, an address. The address proposed is the first free run that fits
 * the mode (until one is typed), a run that overlaps another appareil is said before « Patcher » and asked again on it,
 * and the appareil gets an id no other has (`create`: the server refuses an id already patched, it never replaces).
 */
export function AddFixture({ library, fixtures, onPatched, onError }: { library: Def[]; fixtures: PatchSpan[]; onPatched: (warning?: string) => void; onError: (message: string) => void }): ReactElement {
  const t = useT();
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState({ name: "", def: "", mode: "", universe: 1, address: 1, role: "" });
  /** The address was typed: no longer proposed. */
  const typed = useRef(false);
  const shown = library.filter((d) => `${d.manufacturer} ${d.model}`.toLowerCase().includes(search.toLowerCase())).slice(0, 50);
  const def = library.find((d) => `${d.manufacturer}|${d.model}` === draft.def);
  const modeRow = def?.modes.find((m) => m.name === draft.mode);
  const mode = modeRow?.name ?? "";
  const channels = modeRow?.channels ?? 1;
  const free = firstFreeAddress(fixtures, draft.universe, channels);
  useEffect(() => {
    if (!typed.current && free !== undefined) setDraft((d) => (d.address === free ? d : { ...d, address: free }));
  }, [free, draft.universe, draft.def, draft.mode, fixtures.length]); // fixtures.length: a patch just made proposes the next free address again
  const valid = Number.isInteger(draft.address) && draft.address >= 1 && draft.address + channels - 1 <= 512;
  const clash = def && mode && valid ? overlapping(fixtures, draft.universe, draft.address, channels) : [];
  const span = `U${draft.universe}.${draft.address}${channels > 1 ? `–${draft.address + channels - 1}` : ""}`;
  const missing = !def ? t.lieu.needDefinition : !mode ? t.lieu.needMode : "";
  const needName = !draft.name.trim();
  const patch = async () => {
    if (!def || !mode) return;
    if (clash.length && !(await askConfirm(t, `${t.lieu.overlapAsk.replace("{span}", span)}\n\n• ${clash.map((f) => `${f.name} (U${f.universe}.${f.address}–${f.address + Math.max(1, f.channels ?? 1) - 1})`).join("\n• ")}`, { yes: t.patchIt }))) return;
    try {
      // an id no appareil holds, nor one waiting in « Récemment supprimés » (it would come back with the old one's groups and canvases)
      const gone = await cmd<{ id: string }[]>("history.deleted", { collection: "fixtures" }).catch(() => []);
      const id = uniqueId(slug(draft.name), [...fixtures.map((f) => f.id), ...gone.map((g) => g.id)]);
      const r = (await cmd("venue.fixture.put", { create: true, fixture: { id, name: draft.name.trim(), manufacturer: def.manufacturer, model: def.model, mode, universe: draft.universe, address: draft.address, ...(draft.role ? { role: draft.role } : {}) } })) as { warning?: string } | undefined;
      typed.current = false;
      setDraft((d) => (d.name === draft.name ? { ...d, name: "" } : d));
      onPatched(r?.warning); // patched, but said: channels already used, definition missing…
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <>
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
        <input aria-label={t.lieu.fixtureName} placeholder={t.name} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <label className="inline">
          U
          <input type="number" min={1} max={16} value={draft.universe} onChange={(e) => (typed.current = false, setDraft({ ...draft, universe: Number(e.target.value) }))} aria-label={t.universe} />
        </label>
        <label className="inline">
          @
          <input type="number" min={1} max={512} value={draft.address} onChange={(e) => (typed.current = true, setDraft({ ...draft, address: Number(e.target.value) }))} aria-label={t.address} />
        </label>
        <button className="ghost" title={t.firstFreeAddress} onClick={() => (typed.current = false, free !== undefined && setDraft({ ...draft, address: free }))}>
          {t.auto}
        </button>
        <input aria-label={t.lieu.fixtureRole} placeholder={t.rolePlaceholder} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
        <button className="primary" disabled={Boolean(missing) || needName} aria-describedby="add-fixture-state" onClick={() => void patch()}>
          {t.patchIt}
        </button>
      </div>
      <p id="add-fixture-state" className={clash.length ? "warn add-fixture-clash" : "hint"} aria-live="polite">
        {missing || (clash.length ? t.lieu.overlapNow.replace("{span}", span).replace("{list}", () => clash.map((f) => f.name).join(", ")) : needName ? t.lieu.needName : "")}
      </p>
      {/* QLC+'s built-in generic dimmer has no file to export */}
      {def && hasQxfFile(def.manufacturer, def.model) && <QxfExport key={draft.def} target={{ manufacturer: def.manufacturer, model: def.model }} />}
    </>
  );
}
