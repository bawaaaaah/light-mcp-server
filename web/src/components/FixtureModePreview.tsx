import { RangeThumbnail } from "./GoboArtwork";
import { useEffect, useState, type ReactElement } from "react";
import type { ModePreview } from "../../../src/plugins/light/venue/channel-list.js";
import { cmd } from "../api";
import { useT } from "../i18n-context";
import { useDomainEvents } from "../hooks/useTopic";
import { SearchPicker } from "./SearchPicker";

interface LibraryMode {
  name: string;
  channels: number;
  heads: number;
}

interface Definition {
  manufacturer: string;
  model: string;
  modes: readonly LibraryMode[];
}

export function FixtureModePreview({ definition, mode, universe, address, onPick }: { definition: Definition; mode: string; universe: number; address: number; onPick: (mode: string) => void }): ReactElement {
  const t = useT();
  const tm = t.modePreview;
  const validStart = Number.isInteger(universe) && universe > 0 && Number.isInteger(address) && address >= 1 && address <= 512;
  const items = definition.modes.map((m) => {
    const end = address + m.channels - 1;
    const count = m.channels === 1 ? t.libraryPage.oneChannel : t.fixtureMode.channels.replace("{n}", String(m.channels));
    const span = validStart && m.channels > 0 ? `U${universe}.${address}${end === address ? "" : `–${end}`}` : "";
    return {
      key: m.name,
      label: m.name,
      current: mode === m.name,
      detail: [count, m.heads && `${m.heads} ${t.headCount}`, span].filter(Boolean).join(" · "),
      ...(span && end > 512 ? { badge: tm.pastEnd } : {}),
    };
  });

  return (
    <fieldset className="fixture-mode-preview">
      <legend>{t.fixtureMode.dmxTitle}</legend>
      {items.length ? (
        <>
          <SearchPicker title={t.mode} heading={false} searchLabel={t.fixtureMode.search} currentLabel={tm.selected} items={items} onPick={(i) => onPick(i.key)} />
          {mode ? <ModeChannels key={mode} manufacturer={definition.manufacturer} model={definition.model} mode={mode} /> : <p className="hint">{tm.chooseMode}</p>}
        </>
      ) : <p className="hint">{tm.noModes}</p>}
    </fieldset>
  );
}

type PreviewState = { preview: ModePreview } | { error: string };

function ModeChannels({ manufacturer, model, mode }: { manufacturer: string; model: string; mode: string }): ReactElement {
  const t = useT();
  const tm = t.modePreview;
  const [result, setResult] = useState<PreviewState>();
  const [attempt, setAttempt] = useState(0);
  const reload = () => {
    setResult(undefined);
    setAttempt((n) => n + 1);
  };
  useDomainEvents(["definitions", "show"], reload);
  useEffect(() => {
    let active = true;
    void cmd<ModePreview>("venue.library.mode", { manufacturer, model, mode }).then(
      (preview) => { if (active) setResult({ preview }); },
      (e: Error) => { if (active) setResult({ error: e.message }); },
    );
    return () => { active = false; };
  }, [manufacturer, model, mode, attempt]);

  if (!result) return <p className="hint" role="status">{tm.loading}</p>;
  if ("error" in result) {
    return (
      <div className="mode-preview-error">
        <p className="error" role="alert">{result.error}</p>
        <button type="button" className="ghost" onClick={reload}>{t.libraryPage.retry}</button>
      </div>
    );
  }

  const { channels, name: modeName } = result.preview;
  if (!channels.length) return <p className="hint" role="status">{tm.noChannels}</p>;
  const title = tm.channelsOf.replace("{mode}", () => modeName);

  return (
    <div className="mode-preview-scroll" role="region" aria-label={title} tabIndex={0}>
      <table className="mode-preview-channels">
        <thead>
          <tr><th scope="col">{tm.number}</th><th scope="col">{tm.channel}</th><th scope="col">{tm.dmxValues}</th></tr>
        </thead>
        <tbody>
          {channels.map((channel) => (
            <tr key={channel.offset}>
              <td>{channel.offset + 1}</td>
              <th scope="row">
                {channel.name}
                <small className="hint">{[
                  channel.color ? tm.colors[channel.color] : (channel.attribute !== "other" && t.attributes[channel.attribute]),
                  ...channel.zones.map((n) => tm.zone.replace("{n}", String(n))),
                ].filter(Boolean).join(" · ")}</small>
              </th>
              <td>
                {channel.ranges.length > 0 && (
                  <ul>
                    {channel.ranges.map(({ min, max, name, kind, artwork }, i) => (
                      <li key={i}>
                        <RangeThumbnail artwork={artwork} />
                        <span className="values">{min === max ? min : `${min}–${max}`}</span>{name ? ` ${name}` : ""}
                        {kind !== "other" && kind !== "neutral" && <small className="hint"> · {t.capabilityKinds[kind]}</small>}
                      </li>
                    ))}
                  </ul>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
