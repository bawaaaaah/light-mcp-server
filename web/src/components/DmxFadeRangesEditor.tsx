import type { ReactElement } from "react";
import type { FadeRangesView } from "../../../src/plugins/light/venue/fade-ranges";
import type { FadeRangeRule } from "../../../src/plugins/light/venue/overrides";
import { useT } from "../i18n-context";
import { DmxCorrectionEditor, type DmxCorrectionProps } from "./DmxCorrectionEditor";

const emptyDraft = { channel: "", min: "", max: "" };

function toDraft(rule: FadeRangeRule): typeof emptyDraft {
  return { channel: String(rule.offset), min: String(rule.min), max: String(rule.max) };
}

export function DmxFadeRangesEditor(props: DmxCorrectionProps): ReactElement {
  const t = useT().dmxFadeRanges;
  return (
    <DmxCorrectionEditor<FadeRangeRule, typeof emptyDraft, FadeRangesView>
      {...props} {...t} route="venue.fixture.fadeRanges" entryClass="dmx-correction-entry" legend={t.range}
      emptyDraft={emptyDraft} toDraft={toDraft} toRule={(_draft, range, offset) => ({ offset, ...range })}
      eligible={view => view.eligible}
    />
  );
}
