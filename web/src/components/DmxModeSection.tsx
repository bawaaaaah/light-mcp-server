/**
 * The DMX mode of a patched fixture, in its menu (T6, docs/specs/venue-fixtures-stage.md, « Mode DMX d'un
 * appareil »): its definition's modes in a list (SearchPicker), the current one marked. Picking another asks
 * venue.fixture.mode for its plan first (dryRun: what moves, what is lost, overlaps, canvas cells left dark,
 * looks restarted) and shows it; « Appliquer » writes it — after a confirmation naming the losses and the
 * overlaps, then forced. On a venue shared with other shows, the two ways are offered first; choosing one
 * reads the plan again that way (for every show: their losses too; a venue of the show's own: the looks that
 * stop when it is reopened on it), then « Appliquer » confirms. Once applied, « Défaire » takes the mode back
 * (show.revert) — not the venue copy, which stays, and says so.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { ApiError, cmd } from "../api";
import { useT } from "../i18n-context";
import type { Texts } from "../i18n";
import { control } from "../ws";
import { quoted } from "../typography";
import { askConfirm, useUnmountSignal } from "./AskConfirm";
import { SearchPicker } from "./SearchPicker";
import type { SearchItem } from "../search-picker";

interface Plan {
  unchanged?: true;
  /** Patched under an aliased model (T20b): the change repatches it under the target's names. */
  renamed?: { from: { manufacturer: string; model: string }; to: { manufacturer: string; model: string } };
  name: string;
  to: string;
  channels: { before: number | null; after: number };
  address: { universe: number; from: number; to: number };
  moved: { message: string }[];
  lost: { message: string; show?: string }[];
  emptied: { name: string; show?: string; usedBy: string[] }[];
  unreadable: { show: string; errors: string[] }[];
  othersUnreadable?: string;
  overlaps: string[];
  freeAddress?: number;
  cellsWithoutRender: { name: string; cells: number[] }[];
  info: string[];
  relaunched: string[];
  sharedWith: string[];
  detach?: { stopped: string[] };
  otherShows?: { show: string; looks: number; faders: number; lost: number }[];
  proposal?: string;
  detached?: boolean;
}
interface LibraryDef {
  manufacturer: string;
  model: string;
  modes: { name: string; channels: number }[];
}
type Shared = "copy" | "all";
interface Done {
  mode: string;
  proposal?: string;
  detached?: boolean;
}

/** What a refused undo says was edited since (show.revert `detail.changed`), as people read it: « look « Fumée », appareil « Par » ». */
export function changedSince(t: Texts, changed: readonly { collection: string; name: string }[]): string {
  return changed.map((c) => `${t.fixtureMode.kinds[c.collection] ?? c.collection} ${quoted(t, c.name)}`).join(", ");
}

/**
 * Whether a refused show.revert can be passed on a yes, and how: edits made since (`changed`) by overwrite, a canvas
 * whose looks of exact steps would no longer line up (`broken`, `shared`) by force. undefined: not one to pass (say
 * the refusal); null: asked and declined (say nothing). A later mode change to undo first (`blockedBy`) is never passed.
 */
export async function revertPass(t: Texts, e: unknown, pass: { overwrite?: true; force?: true; shared?: true }): Promise<{ overwrite?: true; force?: true; shared?: true } | null | undefined> {
  const detail = e instanceof ApiError ? e.detail : undefined;
  if (!detail || detail.blockedBy) return undefined;
  if (Array.isArray(detail.changed) && !pass.overwrite) return (await askConfirm(t, t.fixtureMode.revertChanged.replace("{list}", () => changedSince(t, detail.changed as { collection: string; name: string }[])))) ? { ...pass, overwrite: true } : null;
  const broken = Array.isArray(detail.broken) && detail.broken.length > 0;
  const shared = Array.isArray(detail.shared) && detail.shared.length > 0;
  if ((broken || shared) && !pass.force) return (await askConfirm(t, t.fixtureMode.revertBroken.replace("{reason}", () => (e as Error).message))) ? { ...pass, force: true, ...(shared ? { shared: true } : {}) } : null;
  return undefined;
}

/** The last change made from a fixture's menu in this page, so that reopening the menu still offers its undo. */
const lastChange = new Map<string, Done>();

export function DmxModeSection({ fixture, onSaved, requireStandby = false, onOutputLive }: { fixture: { id: string; manufacturer?: string; model?: string; mode?: string; resolvesAs?: { manufacturer: string; model: string; mode: string } }; onSaved: () => void; /** The calibration panel acts on a standby it read: the server checks it when the mode is written (`requireStandby`). */ requireStandby?: boolean; onOutputLive?: (detached?: boolean) => void }): ReactElement | null {
  const t = useT();
  const unmounted = useUnmountSignal();
  const tm = t.fixtureMode;
  const [modes, setModes] = useState<LibraryDef["modes"] | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  /** The way chosen on a shared venue; the plan shown was read that way. */
  const [choice, setChoice] = useState<Shared | undefined>(undefined);
  const [done, setDone] = useState<Done | null>(() => lastChange.get(fixture.id) ?? null);
  /** What the last undo said (the venue copy kept, objects left as they were). */
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLFieldSetElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  /** Where the focus goes once the next render is on screen (the triggering control is gone by then). */
  const focusNext = useRef<"status" | "current" | null>(null);
  // another show opened, or this one put on another venue: the changes remembered here are no longer to undo
  // heard as commands only: a link coming back (a Wi-Fi blip) changes nothing to what can be undone
  useEffect(
    () =>
      control.subscribe("light:command", (d) => {
        const e = d as { name: string; ok: boolean };
        if (!e.ok || (e.name !== "show.open" && e.name !== "show.venue.set")) return;
        lastChange.clear();
        setDone(null);
      }),
    [],
  );
  // a plan shown below the list is brought into the menu's view once, when it comes
  const planBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // in a block: Chromium's scrollIntoView now returns a promise, which React would take for a cleanup
    void planBox.current?.scrollIntoView({ block: "nearest" });
  }, [plan]);
  useEffect(() => {
    // kept until its target is on screen: a render of the parent may come before the one that shows it
    const target = focusNext.current === "status" ? status.current : focusNext.current === "current" ? box.current?.querySelector<HTMLElement>('.search-list button[aria-current="true"]') : null;
    if (!target) return;
    focusNext.current = null;
    target.focus();
  });
  // a fixture patched under an aliased model (T20b) plays its target's definition: its modes are offered, a change repatches it
  const names = fixture.resolvesAs ?? fixture;
  const playing = fixture.resolvesAs?.mode ?? fixture.mode;
  useEffect(() => {
    if (!names.model) return;
    void cmd<LibraryDef[]>("venue.library", { search: names.model })
      .then((defs) => setModes(defs.find((d) => d.manufacturer === names.manufacturer && d.model === names.model)?.modes ?? []))
      .catch(() => setModes([]));
  }, [names.manufacturer, names.model]);
  if (!fixture.model || modes === null) return null;
  const undoable = done && done.mode === fixture.mode ? done : null;

  const preview = (mode: string, shared?: Shared) => {
    setError("");
    setNote("");
    setChoice(shared);
    if (mode === playing && !fixture.resolvesAs) return setPlan(null);
    void cmd<Plan>("venue.fixture.mode", { id: fixture.id, mode, dryRun: true, ...(shared ? { shared } : {}) }).then((p) => setPlan(p.unchanged ? null : p), (e: Error) => setError(e.message));
  };
  const losses = (p: Plan) => [
    ...p.lost.map((l) => `${l.show ? `${l.show} · ` : ""}${l.message}`),
    ...p.emptied.map((e) => `${e.show ? `${e.show} · ` : ""}${tm.emptied.replace("{name}", () => e.name)}${e.usedBy.length ? ` (${tm.usedBy.replace("{list}", () => e.usedBy.join(", "))})` : ""}`),
    ...p.unreadable.map((u) => tm.unreadable.replace("{show}", () => u.show).replace("{errors}", () => u.errors.join(" ; "))),
    ...(p.othersUnreadable ? [tm.othersUnreadable.replace("{reason}", () => p.othersUnreadable!)] : []),
  ];
  const apply = async () => {
    if (!plan) return;
    const lost = losses(plan);
    // what is lost and what overlaps are named before it is forced: one more yes
    if (lost.length || plan.overlaps.length) {
      const parts = [lost.length ? `${tm.lostHeading}\n${lost.map((l) => `• ${l}`).join("\n")}` : "", plan.overlaps.length ? `${tm.overlapHeading}\n${plan.overlaps.map((o) => `• ${o}`).join("\n")}` : ""].filter(Boolean);
      if (!(await askConfirm(t, tm.forceConfirm.replace("{list}", () => parts.join("\n\n")), { signal: unmounted() }))) return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await cmd<Plan>("venue.fixture.mode", { id: fixture.id, mode: plan.to, force: lost.length > 0 || plan.overlaps.length > 0, ...(choice ? { shared: choice } : {}), ...(requireStandby ? { requireStandby: true } : {}) });
      const next: Done = { mode: r.to, ...(r.proposal ? { proposal: r.proposal } : {}), ...(r.detached ? { detached: true } : {}) };
      lastChange.set(fixture.id, next);
      focusNext.current = "status"; // before the updates: the render that shows the status line takes it
      setDone(next);
      setPlan(null);
      setChoice(undefined);
      onSaved();
    } catch (e) {
      if (requireStandby && onOutputLive && e instanceof ApiError && e.detail?.reason === "output-live") onOutputLive(e.detail.detached === true);
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => {
    focusNext.current = "current";
    setPlan(null);
    setChoice(undefined);
  };
  /** What show.revert may be told to pass: edits made since (overwrite), a canvas check (force, shared). */
  type Pass = { overwrite?: true; force?: true; shared?: true };
  const undo = async (pass: Pass = {}): Promise<void> => {
    if (!done?.proposal) return;
    setError("");
    try {
      const r = await cmd<{ warnings?: string[] }>("show.revert", { id: done.proposal, ...pass });
      lastChange.delete(fixture.id);
      focusNext.current = "status";
      setNote([done.detached ? tm.undoneCopy : tm.undone, r.warnings?.length ? tm.undoWarnings.replace("{list}", () => r.warnings!.join(" ; ")) : ""].filter(Boolean).join(" "));
      setDone(null);
      onSaved();
    } catch (e) {
      const next = await revertPass(t, e, pass);
      if (next) return undo(next);
      // only a proposal the server no longer has applied is forgotten: a network error, a right, a refusal keep it to undo
      if (e instanceof ApiError && e.detail?.gone) {
        lastChange.delete(fixture.id);
        setDone(null);
      }
      if (next !== null) setError((e as Error).message);
    }
  };

  const items: SearchItem[] = modes.map((m) => ({ key: m.name, label: m.name, detail: m.channels === 1 ? t.libraryPage.oneChannel : tm.channels.replace("{n}", String(m.channels)), current: m.name === playing }));
  const others = plan?.sharedWith ?? [];
  const lostList = plan ? losses(plan) : [];
  const nothing = plan && !plan.moved.length && !lostList.length && !plan.cellsWithoutRender.length;
  return (
    <fieldset className="dmx-mode" ref={box}>
      <legend>{tm.dmxTitle}</legend>
      {modes.length === 0 ? (
        <small className="hint">{tm.noDefinition}</small>
      ) : (
        <>
          <small className="hint">{tm.dmxHelp}</small>
          <SearchPicker title={tm.dmxTitle} heading={false} searchLabel={tm.search} items={items} disabled={busy} onPick={(i) => preview(i.key)} />
        </>
      )}
      {plan && (
        <div className="mode-plan" role="region" aria-label={tm.planTitle.replace("{mode}", () => plan.to)} ref={planBox}>
          <strong>{tm.planTitle.replace("{mode}", () => plan.to)}</strong>
          {plan.renamed && (
            <p className="hint">
              {t.libraryPage.modeRenamed.replace("{from}", () => `${plan.renamed!.from.manufacturer} ${plan.renamed!.from.model}`).replace(/\{to\}/g, () => `${plan.renamed!.to.manufacturer} ${plan.renamed!.to.model}`)}
            </p>
          )}
          <small>{tm.footprint.replace("{before}", String(plan.channels.before ?? "?")).replace("{after}", String(plan.channels.after)).replace("{u}", String(plan.address.universe)).replace("{from}", String(plan.address.from)).replace("{to}", String(plan.address.to))}</small>
          {nothing && <small className="hint">{tm.nothing}</small>}
          {plan.moved.length > 0 && (
            <details>
              <summary>
                {tm.moved} ({plan.moved.length})
              </summary>
              <ul>
                {plan.moved.map((m, i) => (
                  <li key={i}>{m.message}</li>
                ))}
              </ul>
            </details>
          )}
          {lostList.length > 0 && (
            <div className="warn" role="alert">
              <strong>
                ⚠ {tm.lost} ({lostList.length})
              </strong>
              <ul>
                {lostList.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {plan.cellsWithoutRender.map((c) => (
            <small key={c.name} className="warn">
              {tm.dark.replace("{name}", () => c.name).replace("{n}", String(c.cells.length))}
            </small>
          ))}
          {plan.overlaps.length > 0 && (
            <div className="warn" role="alert">
              <strong>⚠ {tm.overlaps}</strong>
              <ul>
                {plan.overlaps.map((o) => (
                  <li key={o}>{o}</li>
                ))}
              </ul>
              {plan.freeAddress !== undefined && <small>{tm.freeAddress.replace("{u}", String(plan.address.universe)).replace("{a}", String(plan.freeAddress))}</small>}
            </div>
          )}
          {plan.info.length > 0 && (
            <small className="hint">
              {tm.info}
              {t.colon} {plan.info.join(" ; ")}
            </small>
          )}
          {plan.relaunched.length > 0 && <small className="warn">{tm.relaunched.replace("{list}", () => plan.relaunched.join(", "))}</small>}
          {others.length > 0 && !choice && <small className="warn">{tm.shared.replace("{list}", () => others.join(", "))}</small>}
          {choice === "copy" && <small className="warn">{tm.sharedCopyPlan.replace("{stopped}", () => plan.detach?.stopped.length ? ` (${plan.detach.stopped.map((s) => quoted(t, s)).join(", ")})` : "")}</small>}
          {choice === "all" && (
            <div className="hint">
              <small>{tm.sharedAllPlan}</small>
              <ul>
                {(plan.otherShows ?? []).map((o) => (
                  <li key={o.show}>{tm.otherShow.replace("{show}", () => o.show).replace("{looks}", String(o.looks)).replace("{faders}", String(o.faders)).replace("{lost}", String(o.lost))}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="mode-actions">
            {others.length > 0 && !choice ? (
              <>
                <button disabled={busy} onClick={() => preview(plan.to, "copy")}>
                  {tm.sharedCopy}…
                </button>
                <button disabled={busy} onClick={() => preview(plan.to, "all")}>
                  {tm.sharedAll}…
                </button>
              </>
            ) : (
              <button className="primary" disabled={busy} onClick={() => void apply()}>
                {choice === "copy" ? tm.applyCopy : choice === "all" ? tm.applyAll : tm.apply}
              </button>
            )}
            <button className="ghost" disabled={busy} onClick={cancel}>
              {tm.cancel}
            </button>
          </div>
        </div>
      )}
      {(undoable || note) && (
        <p
          className="mode-done"
          role="status"
          tabIndex={-1}
          ref={status}
        >
          {undoable ? `${tm.done.replace("{mode}", () => undoable.mode)}${undoable.detached ? ` ${tm.doneCopy}` : ""} ` : note}
          {undoable?.proposal && !requireStandby && (
            // « Défaire » writes the patch back, and moves a head: not offered on the strength of a standby read earlier
            <button className="ghost" onClick={() => void undo()}>
              {tm.undo}
            </button>
          )}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}
