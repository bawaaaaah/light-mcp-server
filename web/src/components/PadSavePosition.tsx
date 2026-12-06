/**
 * « Enregistrer la position » under an XY pad (docs/specs/venue-fixtures-stage.md, « Positions nommées », Interface):
 * where the pad's heads are now, saved as a named pan/tilt position by `position.preset.save` — the heads of the pad
 * only (its head, its group, or every head it drives). A short window asks the name, a free one offered (« Position 3 »);
 * a name already taken asks before replacing that position's values for the pad's heads held by hand (decision P3, as
 * « Enregistrer les lyres ajustées »: placed at the pad or recalled to another position; a head following a look, frozen
 * hard (even held by hand before) or recalled to this very position keeps its value, and so do the position's other heads), or offers another name;
 * none held: refused, said. A point position is never replaced by pan/tilt. A new position is « what is seen ». Saving asks
 * `show:write`: without it the button is greyed with the reason (a Live cell) or not drawn at all (the caller decides).
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactElement } from "react";
import { ApiError, cmd } from "../api";
import { useT } from "../i18n-context";
import type { MotionHead } from "../hooks/useMotionHeads";
import { holding, positionsStore, usePositions } from "../hooks/usePositions";
import { nextPositionName, positionNamed } from "../position-names";
import type { SaveReply } from "../positionForm";
import { quoted } from "../typography";
import { useAsk } from "./AskConfirm";
import { EditorActions } from "./EditorActions";
import { Modal } from "./Modal";
import { showLockToast } from "./MotionLockButton";

export interface PadSaveScope {
  /** The pad's group: saved as the group (its members now). */
  group?: string | undefined;
  /** The pad's group name, for the window. */
  groupName?: string | undefined;
  /** The heads the pad drives, with their names (a group's resolved members, the panel's head, or every head). */
  heads: readonly { id: string; name: string }[];
}

export function PadSavePosition({
  scope,
  allowed,
  deniedTitle,
  inert,
  compact,
  whenIdle,
}: {
  scope: PadSaveScope;
  /** Whether the role may save (`show:write`); false: the button is greyed with `deniedTitle`. */
  allowed: boolean;
  deniedTitle?: string | undefined;
  /** The dashboard is being arranged: a press does nothing (the button is not disabled, the widget is still moved). */
  inert?: boolean;
  /**
   * A Live cell: its row of buttons never wraps, and « Enregistrer » would not fit beside « Rendre la main » and « Retour
   * au repos »: a square icon, named by `aria-label` (its help in the title, as everywhere).
   */
  compact?: boolean;
  /** True once the pad's last move has reached the server (the capture is where the pad was let go); false: still sending. */
  whenIdle: () => Promise<boolean>;
}): ReactElement {
  const t = useT();
  const w = t.positions;
  const [open, setOpen] = useState(false);
  const none = scope.heads.length === 0;
  return (
    <>
      <button
        type="button"
        className={compact ? "xy-save-position icon" : "xy-save-position"}
        data-testid="xy-save-position"
        aria-label={compact ? w.padSave : undefined}
        title={!allowed ? deniedTitle : none ? w.padNoHeads : w.padSaveHelp}
        disabled={!allowed || none}
        onClick={() => !inert && setOpen(true)}
      >
        {compact ? <span aria-hidden="true">💾</span> : w.padSave}
      </button>
      {open && <SaveWindow scope={scope} whenIdle={whenIdle} onClose={() => setOpen(false)} />}
    </>
  );
}

function SaveWindow({ scope, whenIdle, onClose }: { scope: PadSaveScope; whenIdle: () => Promise<boolean>; onClose: () => void }): ReactElement {
  const t = useT();
  const w = t.positions;
  const ask = useAsk();
  const { positions, loaded } = usePositions();
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const [selection, selectName] = useReducer((request: number) => request + 1, 0);
  useLayoutEffect(() => {
    if (selection) {
      input.current?.focus();
      input.current?.select();
    }
  }, [selection]);
  /** The free name is offered once the positions are read, never over what was typed. */
  const offered = useRef(false);
  useEffect(() => {
    if (!loaded || offered.current) return;
    offered.current = true;
    setName(nextPositionName(positions, w.padDefaultName));
    selectName();
  }, [loaded, positions, w.padDefaultName]);
  const names = scope.heads.map((h) => h.name).join(", ");
  const group = scope.group;
  const groupName = group ? (scope.groupName ?? group) : undefined;
  const who = groupName
    ? w.padHeadsGroup.replace("{name}", () => quoted(t, groupName)).replace("{names}", () => names)
    : scope.heads.length === 1
      ? w.padHeadsOne.replace("{name}", () => quoted(t, scope.heads[0]!.name))
      : w.padHeadsAll.replace("{names}", () => names);
  /** The name is what is wrong (empty, taken by a point, no head held to replace, or declined): said on the field too. */
  const [nameWrong, setNameWrong] = useState(false);
  /** A problem with the name: said, the field marked invalid, the name selected to be typed over. */
  const wrongName = (message: string): void => {
    setProblem(message);
    setNameWrong(true);
    selectName();
  };
  /** The window's name: its group, else its heads (their count beyond three). */
  const title = w.padSaveTitle.replace("{name}", () => (groupName ? quoted(t, groupName) : scope.heads.length > 3 ? w.padHeadsCount.replace("{n}", String(scope.heads.length)) : names));

  const save = async () => {
    const typed = name.trim();
    if (!typed) return wrongName(w.nameRequired);
    const taken = positionNamed(positions, typed);
    if (taken?.kind === "point") return wrongName(w.padExistsPoint.replace("{name}", () => quoted(t, taken.name)));
    setBusy(true);
    try {
      // still sending after a second: nothing is saved, rather than a position the pad has already left
      if (!(await whenIdle())) return setProblem(w.padBusy);
      // replacing (decision P3): only the pad's heads held by hand, and not those holding this very position by a
      // recall; read from the server once the pad has settled, not from the pads' last poll
      let held: { id: string; name: string }[] = [];
      if (taken) {
        const everyHead = await cmd<MotionHead[]>("position.list", {});
        const now = (id: string) => everyHead.find((h) => h.id === id);
        held = scope.heads.filter((h) => {
          const head = now(h.id);
          // a head frozen hard keeps its manual claim, but the lock masks it: what would be captured is where it is held
          return head !== undefined && head.manual !== null && head.recalled !== taken.id && (head.motion?.lock ?? "off") !== "hard";
        });
        if (!held.length) return wrongName(w.padNoneHeld.replace("{name}", () => quoted(t, taken.name)));
        const kept = scope.heads.filter((h) => !held.includes(h));
        const recalledBy = holding(taken.id, everyHead).map((id) => now(id)?.name ?? id);
        const question = [
          w.padExists.replace("{name}", () => quoted(t, taken.name)).replace("{names}", () => held.map((h) => h.name).join(", ")),
          kept.length ? w.padKept.replace("{names}", () => kept.map((h) => h.name).join(", ")) : "",
          recalledBy.length ? w.padRecalledNow.replace("{names}", () => recalledBy.join(", ")) : "",
        ].filter(Boolean);
        if (!(await ask(question.join("\n"), { yes: w.padReplace }))) {
          // not replaced: another name, free, offered in its place
          setName(nextPositionName(positions, w.padDefaultName));
          return wrongName(w.padOtherName.replace("{name}", () => quoted(t, taken.name)));
        }
      }
      const heads = group ? { group } : { fixtures: scope.heads.map((h) => h.id) };
      // the name goes with the id: a position renamed while the question was open keeps the name it was asked about
      // heldOnly: the server checks again at the capture (a head handed back while the question was open is left out);
      // no name with the id: renamed meanwhile, the position keeps its current name; deleted, it is refused, never made again
      const reply = await cmd<SaveReply>("position.preset.save", taken ? { id: taken.id, fixtures: held.map((h) => h.id), heldOnly: true } : { name: typed, ...heads });
      const left = (reply.skipped ?? []).map((x) => scope.heads.find((h) => h.id === x.fixture)?.name ?? x.fixture);
      const done = (taken ? w.padReplaced : w.padSaved).replace("{name}", () => quoted(t, reply.position.name));
      showLockToast(left.length ? `${done} · ${w.padSkipped.replace("{names}", () => left.join(", "))}` : done, left.length ? "alert" : "neutral");
      // the lists (the Show page, the panel's picker, the look editor, the Live's buttons) read it now
      positionsStore.refresh();
      onClose();
    } catch (e) {
      setProblem(e instanceof ApiError && e.detail?.reason === "unknown-position" ? w.padGone : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label={title} className="narrow pad-save-position" onClose={busy ? undefined : onClose}>
      <form
        aria-label={w.padSave}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h3>{w.padSave}</h3>
        <label className="field">
          <span>{t.name}</span>
          <input ref={input} value={name} aria-required="true" aria-invalid={nameWrong || undefined} onChange={(e) => {
            offered.current = true;
            setName(e.target.value);
            setProblem("");
            setNameWrong(false);
          }} />
        </label>
        <p className="hint" data-testid="pad-save-heads">{who}</p>
        <small className="hint">{w.captureHelp}</small>
        {/* « Fermer » waits for the save under way: closing would hide its answer (a refusal, or the busy pad) */}
        <EditorActions saveDisabled={busy || !loaded} closeDisabled={busy} onClose={onClose} error={problem} />
      </form>
    </Modal>
  );
}
