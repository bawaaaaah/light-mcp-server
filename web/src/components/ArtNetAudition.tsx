import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type { PhysicalAuditionReview, PhysicalAuditionSelection, PhysicalAuditionStop } from "../../../src/plugins/light/commands/library-audition-commands";
import type { DmxAudition } from "../../../src/plugins/light/engine/dmx-audition";
import { ApiError, cmd } from "../api";
import { revealEditorBottom } from "../definition-editor-scroll";
import { useT } from "../i18n-context";

const prefix = "library.edit.audition.";
const stopTrial = (id: string) => cmd<PhysicalAuditionStop>(prefix + "stop", { id });

function refusal(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error instanceof ApiError ? error.detail : undefined;
  const message = typeof detail?.message === "string" ? detail.message : error.message;
  return typeof detail?.reason === "string" ? `${message} (${detail.reason})` : message;
}

type Trial =
  | { phase: "starting"; plan: PhysicalAuditionReview }
  | { phase: "running"; plan: PhysicalAuditionReview; id: string; until: number; elapsed: boolean; stopping: boolean }
  | { phase: "finished"; message: "startRefused" | "startUnknown" | "restoreSent" | "restoreFailed" | "noActive" };

export function ArtNetAudition({ selection, onSourceChanged }: {
  selection?: PhysicalAuditionSelection; onSourceChanged: () => void;
}): ReactElement | null {
  const t = useT().audition;
  const [trial, setTrial] = useState<Trial>();
  const [error, setError] = useState("");
  const busy = useRef(false);
  const mounted = useRef(false);
  const liveId = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const activeId = trial?.phase === "running" ? trial.id : undefined;
  useLayoutEffect(() => {
    if (activeId && stopButton.current && document.activeElement === heading.current) {
      revealEditorBottom(stopButton.current);
    }
  }, [activeId]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (liveId.current && !busy.current) void stopTrial(liveId.current).catch(() => undefined);
    };
  }, []);
  const until = trial?.phase === "running" ? trial.until : undefined;
  useEffect(() => {
    if (until === undefined) return;
    const timer = window.setTimeout(() => {
      setTrial(current => current?.phase === "running" ? { ...current, elapsed: true } : current);
    }, Math.max(0, until - performance.now()));
    return () => window.clearTimeout(timer);
  }, [until]);

  const start = async (args: PhysicalAuditionSelection, plan: PhysicalAuditionReview) => {
    if (busy.current || liveId.current) return;
    busy.current = true;
    setError("");
    heading.current?.focus({ preventScroll: true });
    setTrial({ phase: "starting", plan });
    try {
      const result = await cmd<ReturnType<DmxAudition["start"]>>(prefix + "start", { ...args, token: plan.token, confirm: true });
      if (!mounted.current) {
        await stopTrial(result.id);
        return;
      }
      liveId.current = result.id;
      setTrial({ phase: "running", plan, id: result.id, until: performance.now() + result.durationMs, elapsed: false, stopping: false });
    } catch (cause) {
      if (mounted.current) {
        setError(refusal(cause));
        setTrial({ phase: "finished", message: cause instanceof ApiError && cause.status < 500 ? "startRefused" : "startUnknown" });
        if (cause instanceof ApiError && cause.detail?.stale === true) onSourceChanged();
      }
    } finally { busy.current = false; }
  };
  const stop = async () => {
    if (busy.current || !liveId.current) return;
    busy.current = true;
    setError("");
    heading.current?.focus({ preventScroll: true });
    setTrial(current => current?.phase === "running" ? { ...current, stopping: true } : current);
    try {
      const reply = await stopTrial(liveId.current);
      liveId.current = null;
      if (mounted.current) {
        setTrial({ phase: "finished", message: reply.restoration === "restored" ? "restoreSent" :
          reply.restoration === "restoration-failed" ? "restoreFailed" : "noActive" });
      }
    } catch (cause) {
      if (mounted.current) {
        setError(refusal(cause));
        setTrial(current => current?.phase === "running" ? { ...current, stopping: false } : current);
      }
    } finally { busy.current = false; }
  };
  if (!selection && !trial) return null;
  const restoreFailed = trial?.phase === "finished" && trial.message === "restoreFailed";
  return <section className="qxf-audition-result qxf-artnet" aria-label={t.physical}>
    <h3 ref={heading} tabIndex={-1}>{t.physical}</h3>
    {(trial?.phase === "starting" || trial?.phase === "running") && <p>{trial.plan.name} ({trial.plan.fixture}) · {trial.plan.channel} · {t.addressOf(trial.plan.universe, trial.plan.address)}</p>}
    {trial && <p role={restoreFailed ? "alert" : "status"} className={restoreFailed ? "warn" : undefined}>{trial.phase === "starting" ? t.starting : trial.phase === "finished" ? t[trial.message] :
      trial.stopping ? t.stopping : trial.elapsed ? t.elapsed : t.running}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {trial?.phase === "running" && <button ref={stopButton} type="button" aria-disabled={trial.stopping || undefined} onClick={() => void stop()}>{t.stopTrial}</button>}
    {selection && (!trial || trial.phase === "finished") && <PrepareTrial key={JSON.stringify(selection)} selection={selection}
      onPrepare={() => { setTrial(undefined); setError(""); }} onStart={start} onSourceChanged={onSourceChanged} />}
  </section>;
}

function PrepareTrial({ selection, onStart, onPrepare, onSourceChanged }: {
  selection: PhysicalAuditionSelection; onStart: (args: PhysicalAuditionSelection, plan: PhysicalAuditionReview) => Promise<void>;
  onPrepare: () => void; onSourceChanged: () => void;
}): ReactElement {
  const t = useT().audition;
  const [ticket, setTicket] = useState<{ plan: PhysicalAuditionReview; until: number }>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<"ready" | "expired">();
  const [error, setError] = useState("");
  const busy = useRef(false);
  const mounted = useRef(false);
  const prepareButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const expire = useCallback(() => {
    if (document.activeElement === confirmButton.current) prepareButton.current?.focus({ preventScroll: true });
    setTicket(undefined);
    setMessage("expired");
  }, []);
  useEffect(() => {
    if (!ticket) return;
    const timer = window.setTimeout(expire, Math.max(0, ticket.until - performance.now()));
    return () => window.clearTimeout(timer);
  }, [ticket, expire]);
  const prepare = async () => {
    if (busy.current || ticket) return;
    busy.current = true;
    onPrepare();
    setPending(true);
    setError("");
    setMessage(undefined);
    const sent = performance.now();
    try {
      const plan = await cmd<PhysicalAuditionReview>(prefix + "prepare", selection);
      if (!mounted.current) return;
      const until = sent + plan.validForMs;
      if (until <= performance.now()) expire();
      else { setTicket({ plan, until }); setMessage("ready"); }
    } catch (cause) {
      if (mounted.current) {
        setError(refusal(cause));
        if (cause instanceof ApiError && cause.detail?.stale === true) onSourceChanged();
      }
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  };
  const confirm = () => {
    if (!ticket || busy.current) return;
    if (performance.now() >= ticket.until) { expire(); return; }
    busy.current = true;
    void onStart(selection, ticket.plan);
  };
  return <>
    <button type="button" ref={prepareButton} aria-disabled={pending || Boolean(ticket) || undefined} onClick={() => void prepare()}>{t.prepareTrial}</button>
    <p role="status" className="hint">{pending ? t.preparing : message ? t[message] : t.prepareHelp}</p>
    {error && <p role="alert" className="error">{error}</p>}
    {ticket && <>
      <h4>{ticket.plan.name} ({ticket.plan.fixture}) · {ticket.plan.mode}</h4>
      <p>{ticket.plan.channel} · {t.addressOf(ticket.plan.universe, ticket.plan.address)}</p>
      <dl className="qxf-audition-values">
        <div><dt>{t.requested}</dt><dd>{ticket.plan.requested}</dd></div>
        <div><dt>{t.transmittedByte}</dt><dd>{ticket.plan.value}</dd></div>
        <div><dt>{t.duration}</dt><dd>{t.durationMs(ticket.plan.durationMs)}</dd></div>
      </dl>
      <button ref={confirmButton} type="button" className="primary" onClick={confirm}>{t.confirmTrial}</button>
    </>}
  </>;
}
