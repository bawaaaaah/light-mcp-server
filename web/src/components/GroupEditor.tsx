/**
 * Group editor (docs/specs/groups-masters.md): name, members (fixtures, looks, sub-groups), DCA
 * (master) on or off, exclusive, looks dosed or excluded by the DCA. Saved with `group.put`.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { useDraftGuard } from "../hooks/useDraftGuard";
import { sameDraft, unordered } from "../draft-guard";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { slug, uniqueId } from "../util";
import { useUnmountSignal } from "./AskConfirm";
import { confirmDelete } from "./confirmDelete";
import { SmoothingField, type Smoothing } from "./SmoothingField";
import { EditorActions } from "./EditorActions";
import { LockChoice } from "./MotionLockButton";
import { useMotionHeads } from "../hooks/useMotionHeads";
import { useMotionLock } from "../hooks/useMotionLock";
import { groupLevels, stricter } from "../motionLock";

export interface GroupDraft {
  id: string;
  name: string;
  members: { fixtures: string[]; looks: string[]; groups: string[] };
  master?: { level: number; mute: boolean; smoothing?: Smoothing };
  exclusive: boolean;
  limits?: { min?: number; max?: number; mode?: "clamp" | "scale" };
  presets: { included: string[]; excluded: string[] };
  playback?: boolean;
  notes?: string;
}
interface Named {
  id: string;
  name: string;
  /** Shown beside the name, and searched: a fixture's universe and start address. */
  detail?: string;
}
interface Patched {
  id: string;
  name: string;
  universe: number;
  address: number;
}

/** Fixtures in address order, each with its universe and start address (« U1 · 001 »): found by where it is patched. */
export const byAddress = (list: Patched[]): Named[] =>
  [...list].sort((a, b) => a.universe - b.universe || a.address - b.address).map((f) => ({ id: f.id, name: f.name, detail: `U${f.universe} · ${String(f.address).padStart(3, "0")}` }));

export const newGroup = (): GroupDraft => ({ id: "", name: "", members: { fixtures: [], looks: [], groups: [] }, master: { level: 1, mute: false }, exclusive: false, presets: { included: [], excluded: [] } });

export function Checklist({ title, items, selected, onChange }: { title: string; items: Named[]; selected: string[]; onChange: (ids: string[]) => void }): ReactElement {
  const t = useT();
  // a long list (a whole patch) is searched by name or address: « barre », « U1 · 04 », « 118 »
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((x) => `${x.name} ${x.detail ?? ""}`.toLowerCase().includes(q) || (x.detail && /^\d+$/.test(q) && x.detail.endsWith(q.padStart(3, "0")))) : items;
  }, [items, query]);
  return (
    <fieldset className="checklist">
      <legend>
        {title} ({selected.length})
      </legend>
      {items.length > 8 && <input className="checklist-search" type="search" placeholder={t.searchNameAddress} aria-label={`${title} · ${t.searchNameAddress}`} value={query} onChange={(e) => setQuery(e.target.value)} />}
      {items.length === 0 && <small className="hint">—</small>}
      {shown.map((x) => (
        <label key={x.id} className="row">
          <input type="checkbox" checked={selected.includes(x.id)} onChange={(e) => onChange(e.target.checked ? [...selected, x.id] : selected.filter((s) => s !== x.id))} />
          {x.detail && <small className="detail">{x.detail}</small>}
          {x.name}
        </label>
      ))}
    </fieldset>
  );
}

export function GroupEditor({ initial, existing, onClose }: { initial: GroupDraft; existing: string[]; onClose: () => void }): ReactElement {
  const t = useT();
  const signal = useUnmountSignal();
  const dosesId = useId();
  const [g, setG] = useState<GroupDraft>(initial);
  const [fixtures, setFixtures] = useState<Named[]>([]);
  const [looks, setLooks] = useState<Named[]>([]);
  const [groups, setGroups] = useState<Named[]>([]);
  // the channel faders this DCA doses (each fader says it: its « dca »)
  const [faders, setFaders] = useState<(Named & { dca?: string })[]>([]);
  const [dosed, setDosed] = useState<string[]>([]);
  /** The faders this DCA dosed when the editor opened: ticking or unticking one is a change to ask about. */
  const dosedAtOpen = useRef<string[]>([]);
  const [error, setError] = useState("");
  const isNew = !initial.id;
  /** The id a new group was saved under: a save that failed afterwards (a fader) writes the same group again, never a second one. */
  const [savedId, setSavedId] = useState(initial.id);
  const id = savedId || uniqueId(slug(g.name, "groupe"), existing);

  useEffect(() => {
    void cmd<Patched[]>("venue.fixture.list").then((list) => setFixtures(byAddress(list)));
    void cmd<(Named & { dca?: string })[]>("fader.list").then((list) => {
      setFaders(list);
      const atOpen = initial.id ? list.filter((f) => f.dca === initial.id).map((f) => f.id) : [];
      dosedAtOpen.current = atOpen;
      setDosed(atOpen);
    });
    void cmd<Named[]>("look.list", { brief: true }).then(setLooks);
    void cmd<Named[]>("group.list").then((list) => setGroups(list.filter((x) => x.id !== initial.id)));
  }, [initial.id]);

  // the order of the ticks means nothing: the lists are compared sorted
  const comparable = (d: GroupDraft) => ({
    ...d,
    members: { fixtures: unordered(d.members.fixtures), looks: unordered(d.members.looks), groups: unordered(d.members.groups) },
    presets: { included: unordered(d.presets.included), excluded: unordered(d.presets.excluded) },
  });
  const { requestClose, saving, track } = useDraftGuard({
    // the faders dosed as a save would write them: none without a DCA
    changed: () => !sameDraft(comparable(g), comparable(initial)) || !sameDraft(unordered(g.master ? dosed : []), unordered(initial.master ? dosedAtOpen.current : [])),
    message: t.draftGuard.group,
    close: onClose,
  });
  const members = (k: keyof GroupDraft["members"], ids: string[]) => setG({ ...g, members: { ...g.members, [k]: ids } });
  const save = async () => {
    if (!g.name.trim()) return setError(t.nameRequired);
    // the faders ticked now dosed by this DCA, the ones unticked no longer (without a DCA, by none)
    const wanted = (f: { id: string }) => Boolean(g.master) && dosed.includes(f.id);
    const changed = faders.filter((f) => wanted(f) !== (f.dca === id));
    try {
      // the DCA's level and mute, and the faders' levels, are live: read again, never written back as the editor opened them
      const live = savedId ? (await cmd<GroupDraft[]>("group.list")).find((x) => x.id === savedId)?.master : undefined;
      await cmd("group.put", { group: { ...g, id, ...(g.master && live ? { master: { ...g.master, level: live.level, mute: live.mute } } : {}) } });
      setSavedId(id);
      if (changed.length) {
        const now = await cmd<(Named & { dca?: string })[]>("fader.list");
        await Promise.all(
          changed.flatMap((f) => {
            const fresh = now.find((x) => x.id === f.id);
            return fresh ? [cmd("fader.put", { fader: { ...fresh, dca: wanted(f) ? id : undefined } })] : []; // one deleted meanwhile is not brought back
          }),
        );
      }
      onClose();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section className="group-editor look-editor">
      <h2>{isNew ? t.newGroup : `${t.editLook} · ${initial.name}`}</h2>
      <div className="fields">
        <label className="field">
          <span>{t.name}</span>
          <input value={g.name} onChange={(e) => setG({ ...g, name: e.target.value })} />
          {isNew && g.name && <small>id{t.colon} {id}</small>}
        </label>
        <label className="field">
          <span>DCA</span>
          <input type="checkbox" checked={Boolean(g.master)} aria-describedby={g.master ? dosesId : undefined} onChange={(e) => setG({ ...g, master: e.target.checked ? { level: 1, mute: false } : undefined })} />
        </label>
        {g.master && (
          <label className="field" title={t.playbackHelp}>
            <span>{t.playback}</span>
            <input type="checkbox" checked={Boolean(g.playback)} onChange={(e) => setG({ ...g, playback: e.target.checked || undefined })} />
          </label>
        )}
        {g.master && <SmoothingField value={g.master.smoothing} onChange={(smoothing) => setG({ ...g, master: { ...g.master!, smoothing } })} />}
        <label className="field">
          <span>{t.exclusive}</span>
          <input type="checkbox" checked={g.exclusive} onChange={(e) => setG({ ...g, exclusive: e.target.checked })} />
        </label>
      </div>
      {g.master && (
        <ul id={dosesId} className="hint dca-doses">
          {t.dcaDosesHelp.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <p className="hint">{t.groupHelp}</p>
      <div className="checklists">
        <Checklist title={t.fixturesMembers} items={fixtures} selected={g.members.fixtures} onChange={(ids) => members("fixtures", ids)} />
        <Checklist title={t.subGroups} items={groups} selected={g.members.groups} onChange={(ids) => members("groups", ids)} />
        <Checklist title={t.looksMembers} items={looks} selected={g.members.looks} onChange={(ids) => members("looks", ids)} />
        {g.master && (
          <>
            <Checklist title={t.fadersDosed} items={faders} selected={dosed} onChange={setDosed} />
            <Checklist title={t.presetsIncluded} items={looks} selected={g.presets.included} onChange={(ids) => setG({ ...g, presets: { ...g.presets, included: ids } })} />
            <Checklist title={t.presetsExcluded} items={looks} selected={g.presets.excluded} onChange={(ids) => setG({ ...g, presets: { ...g.presets, excluded: ids } })} />
          </>
        )}
      </div>
      {!isNew && <GroupLock group={initial.id} edited={JSON.stringify(g.members) !== JSON.stringify(initial.members)} onError={setError} />}
      <textarea placeholder={t.notes} value={g.notes ?? ""} onChange={(e) => setG({ ...g, notes: e.target.value || undefined })} />
      <EditorActions
        onSave={() => void track(save())}
        saveDisabled={saving}
        onClose={requestClose}
        closeDisabled={saving}
        onDelete={isNew ? undefined : () => void confirmDelete("group", initial.id, initial.name, t, undefined, {}, undefined, signal()).then((done) => done && onClose(), (e: Error) => setError(e.message))}
        error={error}
        onDismissError={() => setError("")}
        versions={isNew ? undefined : { collection: "groups", id: initial.id, onRestored: onClose }}
      />
    </section>
  );
}

/**
 * « Figer les lyres de ce groupe » / « Défiger » (T26): the saved group's moving heads, frozen as the group is now
 * (the server expands it into its heads at the freeze). Nothing shown for a group without a moving head.
 */
function GroupLock({ group, edited, onError }: { group: string; edited: boolean; onError: (message: string) => void }): ReactElement | null {
  const t = useT();
  const view = useMotionLock();
  const { heads, loaded } = useMotionHeads({ group });
  if (!view || !loaded || heads.length === 0) return null;
  const own = heads.map((h) => view.lock.heads[h.id] ?? "off");
  const levels = groupLevels(own);
  // what holds the heads now: their own lock or the one on every head, the stricter (U3: the state shown is the real one)
  const effective = own.map((level) => stricter(level, view.lock.level));
  const shown = groupLevels(effective);
  const frozen = effective.filter((level) => level !== "off").length;
  const globalHolds = view.lock.level !== "off" && own.some((level) => stricter(level, view.lock.level) !== level);
  return (
    <fieldset className="group-lock" data-testid="group-lock">
      <legend>{t.motionLock.group}</legend>
      <LockChoice
        label={t.motionLock.group}
        names={{ off: t.motionLock.groupUnfreeze, soft: t.motionLock.groupFreeze, hard: t.motionLock.groupFreezeHard }}
        levels={levels}
        checked={shown.base === shown.top ? shown.base : null}
        target={{ group }}
        globalHolds={t.motionLock.stillGlobalMany.replace("{names}", () => t.motionLock.group)}
        onError={onError}
      />
      <small className="hint" role="status">
        {t.motionLock.groupState.replace("{n}", String(frozen)).replace("{total}", String(heads.length))}
        {globalHolds ? ` · ${t.motionLock.groupGlobal}` : ""}
        {edited ? ` · ${t.motionLock.groupSaveFirst}` : ""}
      </small>
    </fieldset>
  );
}
