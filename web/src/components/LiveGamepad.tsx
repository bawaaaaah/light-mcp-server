import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { can, cmd, type Role } from "../api";
import { GAMEPAD_SIDES } from "../gamepad";
import { useT } from "../i18n-context";
import { startLiveGamepad, type Assignments, type GamepadHead } from "../live-gamepad";
import { control } from "../ws";
import { changesAny, type Domain } from "../../../src/plugins/light/commands/domains.js";

export function LiveGamepad({ generation, role }: { generation: string; role: Role }): ReactElement {
  const t = useT().gamepad;
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [online, setOnline] = useState(control.online);
  const [heads, setHeads] = useState<GamepadHead[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [assignments, setAssignments] = useState<Assignments>(["", ""]);
  const [status, setStatus] = useState<"center" | "active" | "missing" | "stopped">("stopped");
  const [error, setError] = useState("");
  const stopGamepad = useRef<(() => void) | undefined>(undefined);
  const stop = useCallback(() => {
    stopGamepad.current?.();
    stopGamepad.current = undefined;
    setStatus("stopped");
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const visibility = () => {
      if (document.hidden) stop();
      setVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", visibility);
    const off = control.onStatus((up) => {
      if (!up) stop();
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
    let read: AbortController | undefined;
    const refresh = () => {
      if (document.hidden || !control.online) return;
      read?.abort();
      const next = new AbortController();
      read = next;
      setLoaded(false);
      setError("");
      void cmd<GamepadHead[]>("position.list", {}, { showGeneration: generation, signal: next.signal }).then((rows) => {
        if (next.signal.aborted) return;
        setHeads(rows);
        setAssignments((old) => [rows.some(({ id }) => id === old[0]) ? old[0] : "", rows.some(({ id }) => id === old[1]) ? old[1] : ""]);
        setLoaded(true);
      }, (reason: Error) => {
        if (!next.signal.aborted) setError(reason.message);
      });
    };
    refresh();
    const off = control.subscribe("light:command", (data) => {
      const event = data as { name: string; ok: boolean; changes?: Domain[] };
      if (!event.ok) return;
      if (changesAny(event.changes, ["show", "patch"]) || event.name === "panic") {
        stop();
        refresh();
      } else if (event.name === "fader.delete" || event.name === "fader.put") {
        stop();
      }
    });
    return () => {
      off();
      read?.abort();
    };
  }, [generation, open, online, stop, visible]);

  const running = status === "center" || status === "active";
  const mayZoom = can(role, "commands:level");
  const start = () => {
    setError("");
    try {
      stopGamepad.current = startLiveGamepad({
        scope: generation,
        assignments,
        heads,
        mayZoom,
        mayCreateFader: can(role, "show:write"),
        status: (next, reason) => {
          setStatus(next);
          if (reason) setError(reason);
        },
        assign: setAssignments,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <>
      <button className={open ? "ghost on" : "ghost"} aria-controls={panelId} aria-expanded={open} onClick={() => {
        if (open) {
          stop();
          setLoaded(false);
        }
        setOpen(!open);
      }}>{t.title}</button>
      {open && (
        <section className="live-gamepad" id={panelId} aria-label={t.title}>
          <div className="live-gamepad-targets">
            {GAMEPAD_SIDES.map((side) => (
              <label key={side}>
                {side === 0 ? t.left : t.right}
                <select value={assignments[side]} disabled={!loaded || running} onChange={(event) => {
                  const id = event.target.value;
                  setAssignments(side === 0 ? [id, assignments[1]] : [assignments[0], id]);
                }}>
                  <option value="">{t.none}</option>
                  {heads.filter(({ id }) => id !== assignments[1 - side]).map(({ id, name }) => <option key={id} value={id}>{name ?? id}</option>)}
                </select>
              </label>
            ))}
            <button className={running ? "" : "primary"} disabled={!running && (!online || !visible || !loaded || !assignments.some(Boolean))} onClick={running ? stop : start}>
              {running ? t.stop : t.start}
            </button>
          </div>
          <p className="hint">{mayZoom ? t.controlsWithZoom : t.controls}</p>
          <p role="status" className={running ? "live-gamepad-status" : "hint"}>{error || (!online ? t.offline : loaded && !heads.length ? t.noHeads : t[status])}</p>
        </section>
      )}
    </>
  );
}
