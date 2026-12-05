import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { can, cmd, type Role } from "../api";
import { GAMEPAD_SIDES } from "../gamepad";
import { defaultGamepadLayout, GAMEPAD_FACE_BUTTONS, GamepadSceneSchema, parseGamepadScenes, overlapsZoom, type GamepadFader, type Assignments, type GamepadScene, type GamepadTrigger } from "../gamepad-scenes";
import { useStored } from "../hooks/useStored";
import { useT } from "../i18n-context";
import { startLiveGamepad, type GamepadHead } from "../live-gamepad";
import { control } from "../ws";
import { invalidatesGamepad, type Domain } from "../../../src/plugins/light/commands/domains.js";
import { useAsk } from "./AskConfirm";
import { useBoxFocus } from "./menu";
import { isTouchPrimary } from "../touch";

interface NamedTarget { id: string; name: string }

export function LiveGamepad({ generation, show, role }: { generation: string; show: string; role: Role }): ReactElement {
  const t = useT().gamepad;
  const ask = useAsk();
  const panelId = useId();
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [online, setOnline] = useState(control.online);
  const [heads, setHeads] = useState<GamepadHead[]>([]);
  const [targets, setTargets] = useState<{ looks: NamedTarget[]; faders: GamepadFader[] }>({ looks: [], faders: [] });
  const [loaded, setLoaded] = useState(false);
  const [assignments, setAssignments] = useState<Assignments>(["", ""]);
  const [defaultAssignments, setDefaultAssignments] = useState<Assignments>(["", ""]);
  const [storedScenes, setStoredScenes] = useStored<unknown>(`liveGamepad.scenes.${show}`, []);
  const scenes = useMemo(() => parseGamepadScenes(storedScenes), [storedScenes]);
  const [sceneId, selectScene] = useState("");
  const scene = scenes.find(({ id }) => id === sceneId);
  const [draft, setDraft] = useState<GamepadScene>();
  // a scene's name takes the focus with a keyboard; with a finger the panel does (the button pressed is now disabled, the name's focus would raise the on-screen keyboard)
  const nameFirst = !isTouchPrimary();
  useBoxFocus(panel, Boolean(draft) && !nameFirst);
  const [status, setStatus] = useState<"center" | "active" | "missing" | "stopped">("stopped");
  const [error, setError] = useState("");
  const stopGamepad = useRef<(() => void) | undefined>(undefined);
  const mayLevel = can(role, "commands:level");
  const mayTrigger = can(role, "commands:trigger");
  const mayCreateFader = can(role, "show:write");
  const stop = useCallback(() => {
    stopGamepad.current?.();
    stopGamepad.current = undefined;
    setStatus("stopped");
  }, []);
  useLayoutEffect(() => {
    stop();
    setLoaded(false);
    setError("");
  }, [stop, generation, mayLevel, mayTrigger, mayCreateFader]);

  useLayoutEffect(() => {
    if (!open) return;
    const visibility = () => {
      if (document.hidden) {
        stop();
        setLoaded(false);
      }
      setVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", visibility);
    const off = control.onStatus((up) => {
      if (!up) {
        stop();
        setLoaded(false);
      }
      setOnline(up);
    });
    visibility();
    setOnline(control.online);
    return () => {
      stopGamepad.current?.();
      document.removeEventListener("visibilitychange", visibility);
      off();
    };
  }, [open, stop]);

  useEffect(() => {
    if (!open || !visible || !online) return;
    let currentRead: AbortController | undefined;
    const refresh = () => {
      currentRead?.abort();
      const read = new AbortController();
      currentRead = read;
      const scope = { showGeneration: generation, signal: read.signal };
      setLoaded(false);
      setError("");
      void Promise.all([
        cmd<GamepadHead[]>("position.list", {}, scope),
        mayTrigger ? cmd<NamedTarget[]>("look.list", {}, scope) : [],
        mayLevel ? cmd<GamepadFader[]>("fader.list", { patchedOnly: true }, scope) : [],
      ]).then(([rows, looks, faders]) => {
        if (read.signal.aborted) return;
        setHeads(rows);
        setTargets({ looks, faders });
        setLoaded(true);
      }, (reason: Error) => {
        if (!read.signal.aborted) setError(reason.message);
      });
    };
    refresh();
    const off = control.subscribe("light:command", (data) => {
      const event = data as { name: string; changes?: Domain[] };
      if (invalidatesGamepad(event.name, event.changes)) {
        stop();
        refresh();
      }
    });
    return () => {
      off();
      currentRead?.abort();
    };
  }, [generation, mayLevel, mayTrigger, open, online, stop, visible]);

  const layout = scene ?? defaultGamepadLayout;
  const running = status === "center" || status === "active";
  const targetAvailable = (rows: { id: string }[], id: string) => !id || rows.some((row) => row.id === id);
  const validTargets = (item: GamepadScene) => item.assignments.every((id) => targetAvailable(heads, id)) &&
    item.looks.every((id) => targetAvailable(targets.looks, id)) &&
    item.triggers.every((trigger) => trigger.kind !== "fader" || targetAvailable(targets.faders, trigger.id));
  const conflictingZoom = (item: GamepadScene, fixtures = item.assignments) => GAMEPAD_SIDES.some((side) => {
    const otherTrigger = item.triggers[side === 0 ? 1 : 0];
    if (item.triggers[side].kind !== "zoom" || otherTrigger.kind !== "fader") return false;
    return overlapsZoom(heads.find(({ id }) => id === fixtures[side])?.zoom, targets.faders.find(({ id }) => id === otherTrigger.id));
  });
  const conflict = Boolean(loaded && scene && conflictingZoom(scene, assignments));
  const needsEdit = Boolean(loaded && scene && !validTargets(scene));
  const canStart = online && visible && loaded && !draft && !needsEdit && !conflict && (
    assignments.some((id) => id && targetAvailable(heads, id)) ||
    (mayTrigger && layout.looks.some(Boolean)) ||
    (mayLevel && layout.triggers.some(({ kind }) => kind === "fader"))
  );
  const headAssignment = (side: 0 | 1) => targetAvailable(heads, assignments[side]) ? assignments[side] : "";
  const assign = (next: Assignments) => {
    setAssignments(next);
    if (!scene) setDefaultAssignments(next);
  };
  const start = () => {
    setError("");
    try {
      stopGamepad.current = startLiveGamepad({
        scope: generation,
        layout: { ...layout, assignments: [headAssignment(0), headAssignment(1)] },
        heads,
        faders: targets.faders,
        mayZoom: mayLevel,
        mayTrigger,
        requireFullNeutral: Boolean(scene),
        mayCreateFader,
        status: (next, reason) => {
          setStatus(next);
          if (reason) setError(reason);
        },
        assign,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const choose = (id: string) => {
    stop();
    setError("");
    selectScene(id);
    setAssignments(scenes.find((row) => row.id === id)?.assignments ?? defaultAssignments);
  };
  const edit = (item?: GamepadScene) => {
    stop();
    setError("");
    setDraft(item ?? { ...defaultGamepadLayout, assignments, id: crypto.getRandomValues(new Uint32Array(4)).join("-"), name: "" });
  };
  const validDraft = draft && GamepadSceneSchema.safeParse(draft);
  function updateSide<T>(pair: [T, T], side: 0 | 1, value: T): [T, T] {
    return side === 0 ? [value, pair[1]] : [pair[0], value];
  }
  const stickRows = draft?.assignments ?? assignments;
  const selectedBindings = scene ? [
    ...GAMEPAD_SIDES.map((side) => {
      const trigger = scene.triggers[side];
      const name = trigger.kind === "fader" ? targets.faders.find(({ id }) => id === trigger.id)?.name ?? t.unavailable : trigger.kind === "zoom" ? t.zoom : t.unassigned;
      return [side === 0 ? t.triggerLeft : t.triggerRight, name] as const;
    }),
    ...GAMEPAD_FACE_BUTTONS.filter(({ index }) => scene.looks[index]).map(({ label, index }) =>
      [label, targets.looks.find(({ id }) => id === scene.looks[index])?.name ?? t.unavailable] as const),
  ] : [];
  const triggerValue = (value: GamepadTrigger) => value.kind === "fader" ? `fader/${value.id}` : value.kind;
  const missingOption = (id: string) => <option value={id} disabled>{t.unavailable} ({id})</option>;

  return (
    <>
      <button className={open ? "ghost on" : "ghost"} aria-controls={panelId} aria-expanded={open} onClick={() => {
        if (open) {
          stop();
          setLoaded(false);
          setError("");
          setDraft(undefined);
        }
        setOpen(!open);
      }}>{t.title}</button>
      {open && (
        <section ref={panel} tabIndex={-1} className={draft ? "live-gamepad editing-scene" : "live-gamepad"} id={panelId} aria-label={t.title}>
          <div className="live-gamepad-targets live-gamepad-scenes">
            <label>
              {t.scene}
              <select value={sceneId} disabled={Boolean(draft)} onChange={(event) => choose(event.target.value)}>
                <option value="">{t.defaultScene}</option>
                {scenes.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <button disabled={!loaded || Boolean(draft)} onClick={() => edit()}>{t.newScene}</button>
            {scene && <button disabled={!loaded || Boolean(draft)} onClick={() => edit(scene)}>{t.editScene}</button>}
          </div>
          <form className="live-gamepad-form" onSubmit={(event) => {
            event.preventDefault();
            if (!validDraft?.success || !validTargets(validDraft.data) || conflictingZoom(validDraft.data) || !loaded) return;
            const saved = validDraft.data;
            setStoredScenes(scenes.some(({ id }) => id === saved.id) ? scenes.map((row) => row.id === saved.id ? saved : row) : [...scenes, saved]);
            setDraft(undefined);
            selectScene(saved.id);
            setAssignments(saved.assignments);
          }}>
            <div className="live-gamepad-fields">
              {draft && <label className="live-gamepad-name">
                {t.sceneName}
                <input autoFocus={nameFirst} required maxLength={80} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
              </label>}
              <div className="live-gamepad-targets">
                {GAMEPAD_SIDES.map((side) => (
                  <label key={side}>
                    {side === 0 ? t.left : t.right}
                    <select value={stickRows[side]} disabled={!loaded || running || Boolean(scene && !draft)} onChange={(event) => {
                      const next = updateSide(stickRows, side, event.target.value);
                      if (draft) setDraft({ ...draft, assignments: next });
                      else assign(next);
                    }}>
                      <option value="">{t.none}</option>
                      {!targetAvailable(heads, stickRows[side]) && missingOption(stickRows[side])}
                      {heads.filter(({ id }) => id !== stickRows[1 - side]).map(({ id, name }) => <option key={id} value={id}>{name ?? id}</option>)}
                    </select>
                  </label>
                ))}
                {!draft && <button type="button" className={running ? "" : "primary"} disabled={!running && !canStart} onClick={running ? stop : start}>
                  {running ? t.stop : t.start}
                </button>}
              </div>
              {draft && (
                <>
                  <fieldset className="live-gamepad-targets">
                    <legend>{t.triggers}</legend>
                    {GAMEPAD_SIDES.map((side) => {
                      const binding = draft.triggers[side];
                      const other = draft.triggers[side === 0 ? 1 : 0];
                      return (
                        <label key={side}>
                          {side === 0 ? t.triggerLeft : t.triggerRight}
                          <select value={triggerValue(binding)} onChange={(event) => {
                            const value = event.target.value;
                            const next: GamepadTrigger = value === "zoom" || value === "off" ? { kind: value } : { kind: "fader", id: value.slice(6) };
                            setDraft({ ...draft, triggers: updateSide(draft.triggers, side, next) });
                          }}>
                            <option value="zoom">{t.zoom}</option>
                            <option value="off">{t.unassigned}</option>
                            {binding.kind === "fader" && !targetAvailable(targets.faders, binding.id) && missingOption(triggerValue(binding))}
                            {targets.faders.filter(({ id }) => other.kind !== "fader" || id !== other.id).map(({ id, name }) =>
                              <option key={id} value={`fader/${id}`}>{name}</option>)}
                          </select>
                        </label>
                      );
                    })}
                  </fieldset>
                  <fieldset className="live-gamepad-targets">
                    <legend>{t.buttons}</legend>
                    {GAMEPAD_FACE_BUTTONS.map(({ index, label }) => (
                      <label key={index}>
                        {label}
                        <select value={draft.looks[index]} onChange={(event) => {
                          const looks: GamepadScene["looks"] = [...draft.looks];
                          looks[index] = event.target.value;
                          setDraft({ ...draft, looks });
                        }}>
                          <option value="">{t.unassigned}</option>
                          {!targetAvailable(targets.looks, draft.looks[index]) && missingOption(draft.looks[index])}
                          {targets.looks.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                        </select>
                      </label>
                    ))}
                  </fieldset>
                </>
              )}
            </div>
            {draft && (
              <div className="live-gamepad-save">
                <div className="live-gamepad-targets">
                  <button className="primary" disabled={!loaded || !validDraft?.success || !validTargets(draft) || conflictingZoom(draft)} type="submit">{t.saveScene}</button>
                  <button type="button" onClick={() => setDraft(undefined)}>{t.cancel}</button>
                  {scene?.id === draft.id && <button type="button" onClick={() => {
                    void ask(t.deleteQuestion.replace("{name}", () => scene.name), { danger: true, yes: t.deleteScene }).then((yes) => {
                      if (!yes) return;
                      setStoredScenes(scenes.filter(({ id }) => id !== scene.id));
                      setDraft(undefined);
                      choose("");
                    });
                  }}>{t.deleteScene}</button>}
                </div>
                <p className="hint">{conflictingZoom(draft) ? t.overlap : t.storedHere}</p>
              </div>
            )}
          </form>
          {!draft && (
            <>
              {scene && <dl className="live-gamepad-bindings">{selectedBindings.map(([input, target]) => (
                <div key={input}><dt>{input}</dt><dd>{target}</dd></div>
              ))}</dl>}
              <p className="hint">{scene ? t.sceneControls : mayLevel ? t.controlsWithZoom : t.controls}</p>
              <p role="status" className={running ? "live-gamepad-status" : "hint"}>{error || (!online ? t.offline : conflict ? t.overlap : needsEdit ? t.unavailableScene : !scene && loaded && !heads.length ? t.noHeads : t[status])}</p>
            </>
          )}
        </section>
      )}
    </>
  );
}
