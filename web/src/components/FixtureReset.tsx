import { useEffect, useState, type ReactElement } from "react";
import { askConfirm } from "./AskConfirm";
import type { ResetPreview } from "../../../src/plugins/light/show/runtime";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { quoted } from "../typography";

/** The confirmation and feedback for a voluntary reset, shared by the patch and the DMX console. */
export function FixtureReset({
  fixture,
  preview,
  secondsLeft,
  onError,
}: {
  fixture: { id: string; name: string };
  preview: ResetPreview;
  secondsLeft?: number;
  onError: (message: string) => void;
}): ReactElement {
  const t = useT();
  const [status, setStatus] = useState<{ text: string; warn: boolean; seconds: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const reset = async () => {
    if (!preview.signature) return;
    const ranges = preview.channels.map((c) => `${c.name}${t.colon} ${c.range}${c.others.length ? ` — ${t.resetOthers.replace("{list}", () => c.others.join(", "))}` : ""}`).join(", ");
    if (!(await askConfirm(t, t.resetFixtureConfirm.replace("{name}", () => quoted(t, fixture.name)).replace("{ranges}", () => ranges), { danger: true, yes: t.resetFixture }))) return;
    onError("");
    setBusy(true);
    void cmd<{ seconds: number; warning?: string }>("fixture.reset", { id: fixture.id, confirm: true, resetSignature: preview.signature })
      .then(
        (r) => {
          setStatus({ text: r.warning ?? t.resetFixtureDone.replace("{s}", String(r.seconds)), warn: Boolean(r.warning), seconds: r.seconds });
        },
        (e: Error) => onError(e.message),
      )
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(null), status.seconds * 1000);
    return () => window.clearTimeout(timer);
  }, [status]);
  return (
    <>
      <div className="row">
        <button className="danger" disabled={!preview.signature || busy || status !== null || secondsLeft !== undefined} onClick={() => void reset()}>
          {t.resetFixture}
        </button>
        <span role="status" className={status?.warn ? "warn" : "hint"}>
          {status?.text ?? (secondsLeft !== undefined ? t.resetFixtureRunning.replace("{s}", String(secondsLeft)) : "")}
        </span>
      </div>
      <p className="hint">{t.resetFixtureHelp}</p>
    </>
  );
}
