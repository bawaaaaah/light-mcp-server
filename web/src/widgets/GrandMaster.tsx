import type { ReactElement } from "react";
import { useT } from "../i18n-context";
import { useThrottledSend, type ThrottledSender } from "../hooks/useThrottledSend";
import { FaderTrack } from "../components/FaderTrack";
import { Sent, SmoothedMark } from "./marks";
import type { WidgetProps } from "./env";

/** The grand master: as dragged until the server says it, then as the server says it. */
export function GrandMasterWidget({ w, env }: WidgetProps): ReactElement {
  const t = useT();
  const { state, glide } = env;
  const level = env.gm ?? state?.grandMaster ?? 1;
  // one write on the wire at a time, the latest level next: a slow one never lands after a later one
  const send: ThrottledSender<number> = useThrottledSend(async (v: number) => void (await env.run("grandmaster.set", { level: v })), {
    onSettled: () => send.idle() && env.releaseLevel(send),
  });
  return (
    <div className="fader fill grand-master">
      <FaderTrack
        label={t.widgetKinds["grand-master"]}
        value={level}
        sent={glide.gm}
        disabled={!env.may("commands:level")}
        interactive={!env.edit}
        onChange={(v) => {
          env.setGm(v);
          env.holdLevel(send, "gm", "gm", v);
          send.send(v);
        }}
      />
      <span className="value">
        {Math.round(level * 100)}%<Sent level={glide.gm} />
      </span>
      <label>
        {w.label ?? t.widgetKinds["grand-master"]}
        <SmoothedMark on={Boolean(state?.grandMasterSmoothed)} />
      </label>
    </div>
  );
}
