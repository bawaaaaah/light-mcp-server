import type { ReactElement } from "react";
import type { DependencyRule, ModeDependencies } from "../../../src/plugins/light/venue/mode-dependencies";
import { useT } from "../i18n-context";
import { DmxCorrectionEditor, type DmxCorrectionProps } from "./DmxCorrectionEditor";

type Dependencies = ReturnType<ModeDependencies["view"]>;
type DependencyDraft = { channel: string; min: string; max: string; blocked: number[] };

const emptyDraft: DependencyDraft = { channel: "", min: "0", max: "255", blocked: [] };

function toDraft(rule: DependencyRule): DependencyDraft {
  return { channel: String(rule.selector), min: String(rule.min), max: String(rule.max), blocked: rule.blocked };
}

export function DmxDependenciesEditor(props: DmxCorrectionProps): ReactElement {
  const t = useT().dmxDependencies;
  return (
    <DmxCorrectionEditor<DependencyRule, DependencyDraft, Dependencies>
      {...props} {...t} route="venue.fixture.dependencies" entryClass="dmx-dependency-entry" legend={t.condition} channel={t.selector}
      emptyDraft={emptyDraft} toDraft={toDraft}
      toRule={({ blocked }, range, selector) => blocked.length ? { selector, ...range, blocked } : undefined}
      eligible={view => view.channels.length < 2 ? [] : view.channels.map((_name, offset) => offset)}
      changeChannel={(draft, channel) => ({ channel, blocked: draft.blocked.filter(offset => String(offset) !== channel) })}
      details={({ channel, blocked }, change, channels) => (
        <>
          <fieldset className="dmx-dependency-channels" disabled={channel === ""}>
            <legend>{t.blocked}</legend>
            {channels.map((name, offset) => String(offset) !== channel && (
              <label key={offset} className="tracks-channel">
                <input type="checkbox" checked={blocked.includes(offset)} onChange={event => change({
                  blocked: event.target.checked ? blocked.concat(offset) : blocked.filter(item => item !== offset),
                })} />
                <span>{offset + 1} · {name}</span>
              </label>
            ))}
          </fieldset>
          {channel !== "" && blocked.length === 0 && <small className="hint">{t.chooseBlocked}</small>}
        </>
      )}
    />
  );
}
