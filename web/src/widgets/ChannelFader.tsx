import { useEffect, useRef, useState, type ReactElement } from "react";
import { ActiveFunction } from "../components/ActiveFunction";
import { useT } from "../i18n-context";
import { FaderTrack } from "../components/FaderTrack";
import { dmxOf, sharedRanges } from "../fader-functions";
import { MissingCell, Sent, SmoothedMark } from "./marks";
import type { WidgetProps } from "./env";

/** A fader counts as moving this long after its last change. */
const MOVING_MS = 800;

/** A channel fader: its level, the named ranges of its channels beside the track (T6), its travel. */
export function ChannelFaderWidget({ w, env }: WidgetProps): ReactElement {
  const t = useT();
  const { glide } = env;
  // « moving » for the live region: the fader's own changes, until a moment after the last one (a level that comes from the server is not a gesture)
  const [moving, setMoving] = useState(false);
  const still = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(still.current), []);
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
          setMoving(true);
          clearTimeout(still.current);
          still.current = setTimeout(() => setMoving(false), MOVING_MS);
          env.setFaders((fs) => fs.map((x) => (x.id === f.id ? { ...x, level } : x)));
          void env.run("fader.level", { id: f.id, level });
        }}
        ranges={ranges}
        travel={f.range}
        rangesLabel={t.fixtureMode.ranges.replace("{channel}", f.name)}
        // one cell wide, the column would push the track out of its cell: the range input still says the range
        ladder={w.w >= 2}
      />
      <span className="value">
        {Math.round(f.level * 100)}%<Sent level={glide.faders[f.id]} />
      </span>
      {/* under the value, whatever the width: the ladder beside the track needs two cells */}
      <ActiveFunction ranges={ranges} value={dmxOf(f.level, f.range)} moving={moving} label={`${t.channelFader} ${f.name}`} />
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
