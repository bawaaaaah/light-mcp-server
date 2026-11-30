import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import type { SubLook } from "../../../src/plugins/light/show/model";
import { MAX_SUB_LOOKS, subLookExclusiveWriteIssue, subLookWriteIssue, type ExclusiveLookGroup } from "../../../src/plugins/light/show/sub-look-graph";
import { cmd } from "../api";
import { useDomainEvents } from "../hooks/useTopic";
import { useT } from "../i18n-context";
import { labelOf } from "../util";
import { SearchPicker } from "./SearchPicker";
import type { PartialKind } from "../../../src/plugins/light/show/partial-look";

type Fade = SubLook["entryFade"];
type Tempo = SubLook["tempo"];
type Candidate = { id: string; name: string; subLooks?: string[]; technique: { kind: string }; move?: { shape: string }; swatch?: string; partialKind?: PartialKind };

function NumberField({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (value: number) => void }): ReactElement {
  return <label className="field"><span>{label}</span><input type="number" min={min} max={max} step="any" required defaultValue={value} onChange={(e) => { if (e.target.validity.valid) onChange(e.target.valueAsNumber); }} /></label>;
}

function FadeField({ label, value, onChange }: { label: string; value: Fade; onChange: (value: Fade) => void }): ReactElement {
  const t = useT().subLooks;
  return (
    <div className="sub-look-adjustment">
      <label className="field"><span>{label}</span><select value={value?.mode ?? "own"} onChange={(e) => {
        const mode = e.target.value;
        onChange(mode === "parent" ? { mode } : mode === "fixed" ? { mode, seconds: 1 } : undefined);
      }}>
        <option value="own">{t.ownFade}</option><option value="parent">{t.parentFade}</option><option value="fixed">{t.fixedFade}</option>
      </select></label>
      {value?.mode === "fixed" && <NumberField label={t.secondsFor.replace("{name}", label)} value={value.seconds} min={0} max={30} onChange={(seconds) => onChange({ mode: "fixed", seconds })} />}
    </div>
  );
}

function TempoField({ value, bpm, onChange }: { value: Tempo; bpm: number; onChange: (value: Tempo) => void }): ReactElement {
  const t = useT().subLooks;
  return (
    <div className="sub-look-adjustment">
      <label className="field"><span>{t.tempo}</span><select value={value?.mode ?? "show"} onChange={(e) => {
        const mode = e.target.value;
        onChange(mode === "relative" ? { mode, multiplier: 1 } : mode === "fixed" ? { mode, bpm: Math.min(400, Math.max(20, Math.round(bpm))) } : undefined);
      }}>
        <option value="show">{t.showTempo}</option><option value="relative">{t.parentTempo}</option><option value="fixed">{t.fixedTempo}</option>
      </select></label>
      {value?.mode === "relative" && <NumberField label={t.multiplier} value={value.multiplier} min={1 / 16} max={16} onChange={(multiplier) => onChange({ mode: "relative", multiplier })} />}
      {value?.mode === "fixed" && <NumberField label={t.bpm} value={value.bpm} min={20} max={400} onChange={(fixedBpm) => onChange({ mode: "fixed", bpm: fixedBpm })} />}
    </div>
  );
}

export function SubLookEditor({ id, links, bpm, section, onChange, onNewMovement }: { id: string; links: readonly SubLook[]; bpm: number; section: RefObject<HTMLDetailsElement | null>; onChange: (links: SubLook[]) => void; onNewMovement?: () => void }): ReactElement {
  const texts = useT();
  const t = texts.subLooks;
  const pickerId = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [groups, setGroups] = useState<ExclusiveLookGroup[]>([]);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState(true);
  const read = useCallback(() => {
    void Promise.all([cmd<Candidate[]>("look.list", { brief: true }), cmd<ExclusiveLookGroup[]>("group.list")]).then(([looks, nextGroups]) => {
      setCandidates(looks);
      setGroups(nextGroups);
      setLoaded(true);
      setError("");
    }, (e: Error) => setError(e.message));
  }, []);
  useEffect(read, [read]);
  useDomainEvents(["looks", "groups"], read);
  const byId = useMemo(() => new Map(candidates.map((look) => [look.id, look])), [candidates]);
  const available = useMemo(() => {
    if (!picking) return [];
    const graph = new Map(candidates.map((look) => [look.id, { id: look.id, subLooks: look.subLooks?.map((child) => ({ look: child })) }]));
    // Evaluate the current draft, including removals since opening it and ancestors already saved in the show.
    graph.set(id, { id, subLooks: Array.from(links) });
    return candidates.filter((child) => {
      if (child.id === id || links.some((link) => link.look === child.id)) return false;
      const parent = { id, subLooks: links.concat({ look: child.id, restart: "continue" }) };
      return !subLookWriteIssue(graph, parent) && !subLookExclusiveWriteIssue(graph, groups, parent);
    });
  }, [candidates, groups, id, links, picking]);
  const detail = (look: Candidate | undefined) => {
    if (!look) return loaded ? t.missing : undefined;
    return look.move ? labelOf(texts.moveShapes, look.move.shape) : labelOf(texts.techniqueNames, look.technique.kind);
  };
  const patch = (at: number, fields: Partial<SubLook>) => onChange(links.map((link, index) => index === at ? { ...link, ...fields } : link));
  const closePicker = () => { setPicking(false); addButton.current?.focus(); };
  return (
    <details ref={section} className="sub-look-editor" open={open} onToggle={(e) => { setOpen(e.currentTarget.open); if (!e.currentTarget.open) setPicking(false); }}>
      <summary>{t.title}{links.length > 0 && <span className="sub-look-count">{links.length}</span>}</summary>
      <p className="hint">{t.help}</p>
      {links.length > 0 && <ol className="sub-look-entries">
        {links.map((link, index) => {
          const child = byId.get(link.look);
          const name = child?.name ?? link.look;
          return (
            <li key={link.look}>
              <div className="sub-look-header">
                {child?.swatch && <span className="swatch-dot" style={{ background: child.swatch }} aria-hidden="true" />}
                <strong>{name}</strong>{child?.partialKind && <small className="look-kind-pill" data-kind={child.partialKind} title={texts.partial.badgeHelp}>{texts.partial.badge[child.partialKind]}</small>}{detail(child) && <small className={child ? "hint" : "warn"}>{detail(child)}</small>}
                <button type="button" className="ghost" aria-label={t.remove.replace("{name}", name)} title={t.remove.replace("{name}", name)} onClick={() => { onChange(links.filter((_, i) => i !== index)); addButton.current?.focus(); }}><span aria-hidden="true">✕</span></button>
              </div>
              <div className="sub-look-settings" role="group" aria-label={name}>
                <label className="field"><span>{t.restart}</span><select value={link.restart} onChange={(e) => patch(index, { restart: e.target.value === "restart" ? "restart" : "continue" })}><option value="continue">{t.keepPhase}</option><option value="restart">{t.restartPhase}</option></select></label>
                <FadeField label={texts.entryFade} value={link.entryFade} onChange={(entryFade) => patch(index, { entryFade })} />
                <FadeField label={texts.exitFade} value={link.exitFade} onChange={(exitFade) => patch(index, { exitFade })} />
                <TempoField value={link.tempo} bpm={bpm} onChange={(tempo) => patch(index, { tempo })} />
              </div>
            </li>
          );
        })}
      </ol>}
      <div className="row sub-look-actions">
        <button type="button" ref={addButton} disabled={links.length >= MAX_SUB_LOOKS} aria-expanded={picking} aria-controls={pickerId} onClick={() => picking ? closePicker() : setPicking(true)}>+ {t.add}</button>
        {onNewMovement && <button type="button" disabled={links.length >= MAX_SUB_LOOKS} onClick={onNewMovement}>{t.newMovement}</button>}
      </div>
      {links.length >= MAX_SUB_LOOKS && <p className="hint">{t.limit.replace("{n}", String(MAX_SUB_LOOKS))}</p>}
      <div id={pickerId} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closePicker(); } }}>
        {picking && (error ? <p className="error" role="alert">{error}</p> : !loaded ? <p className="hint" role="status">{t.loading}</p> : available.length ? <SearchPicker title={t.add} heading={false} focusOnOpen searchFrom={0} searchLabel={t.search} items={available.map((look) => ({ key: look.id, label: look.name, color: look.swatch, detail: detail(look), ...(look.partialKind ? { badge: texts.partial.badge[look.partialKind] } : {}) }))} onPick={(item) => { onChange(links.concat({ look: item.key, restart: "continue" })); closePicker(); }} /> : <p className="hint" role="status">{t.noneAvailable}</p>)}
      </div>
    </details>
  );
}
