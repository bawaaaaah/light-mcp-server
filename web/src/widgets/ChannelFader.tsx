import type { ReactElement } from "react";
import { ActiveFunction } from "../components/ActiveFunction";
import { useT } from "../i18n-context";
import { useThrottledSend, type ThrottledSender } from "../hooks/useThrottledSend";
import { FaderTrack } from "../components/FaderTrack";
import { dmxOf, sharedRanges } from "../fader-functions";
import { MissingCell, Sent, SmoothedMark } from "./marks";
import type { WidgetProps } from "./env";

/** A channel fader: its level, the named ranges of its channels beside the track (T6), its travel. */
export function ChannelFaderWidget({ w, env }: WidgetProps): ReactElement {
  const t = useT();
  const { glide } = env;
  // one write on the wire at a time, the latest level next: a slow one never lands after a later one
  const send: ThrottledSender<{ id: string; level: number }> = useThrottledSend(async (v: { id: string; level: number }) => void (await env.run("fader.level", v)), {
    onSettled: () => send.idle() && env.releaseLevel(send),
  });
  const f = env.faders.find((x) => x.id === w.target);
  if (!f) return <MissingCell target={w.target} read={env.listsRead.faders} canChoose={env.may("show:write")} />;
  const ranges = sharedRanges(env.fixtureChannels, f.channels);
  return (
    <div className="fader fill channel">
      <FaderTrack
        label={`${t.channelFader} ${f.name}`}
        value={f.level}
        sent={glide.faders[f.id]}
        disabled={!env.may("commands:level")}
        interactive={!env.edit}
        onChange={(level) => {
          env.setFaders((fs) => fs.map((x) => (x.id === f.id ? { ...x, level } : x)));
          env.holdLevel(send, "fader", f.id, level);
          send.send({ id: f.id, level });
        }}
        ranges={ranges}
        travel={f.range}
        rangesLabel={t.fixtureMode.ranges.replace("{channel}", () => f.name)}
        // one cell wide, the column would push the track out of its cell: the range input still says the range
        ladder={w.w >= 2}
      />
      <span className="value">
        {Math.round(f.level * 100)}%<Sent level={glide.faders[f.id]} />
      </span>
      {/* under the value, whatever the width: the ladder beside the track needs two cells */}
      {ranges?.length ? <ActiveFunction ranges={ranges} value={dmxOf(f.level, f.range)} label={`${t.channelFader} ${f.name}`} /> : null}
      <small className="limits">
        {f.channels.length} {t.channelsShort}
      </small>
      <label>
        {w.label ?? f.name}
        <SmoothedMark on={Boolean(f.smoothing)} />
      </label>
    </div>
  );
}
