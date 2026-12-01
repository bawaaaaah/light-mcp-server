/**
 * « Couleur par appareil » (docs/specs/ui-dashboards.md, look editor): a frame closed by default whose summary counts
 * the choices; inside, for each fixture of the look's canvas, the look's colour, « Éteint » (off in this look) or
 * « Laisser aux autres looks » (this look does not touch its colour), written as `look.fixtureColour`, and a button that
 * puts every fixture back to the look's colour. The preview (look.preview) shows the choices.
 */
import { useId, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { SegmentedRadio } from "./SegmentedRadio";
import { choiceCounts, type FixtureColour } from "../fixture-colour";

export function FixtureColourChoices({ fixtures, names, value, onChange }: {
  fixtures: readonly string[];
  names: ReadonlyMap<string, string>;
  value: FixtureColour | undefined;
  onChange: (value: FixtureColour | undefined) => void;
}): ReactElement | null {
  const t = useT();
  const tc = t.fixtureColour;
  const help = useId();
  if (!fixtures.length) return null;
  const choose = (fixture: string, choice: "look" | "off" | "others"): void => {
    const next: FixtureColour = { ...value };
    if (choice === "look") delete next[fixture];
    else next[fixture] = choice;
    onChange(Object.keys(next).length ? next : undefined);
  };
  const { off, others } = choiceCounts(value);
  const counted = [off ? (off === 1 ? tc.countOff1 : tc.countOff.replace("{n}", String(off))) : "", others ? (others === 1 ? tc.countOthers1 : tc.countOthers.replace("{n}", String(others))) : ""].filter(Boolean);
  const option = (v: "look" | "off" | "others", long: string, short: string) => ({
    value: v,
    ariaLabel: long,
    title: long,
    label: <><span className="choice-long">{long}</span><span className="choice-short" aria-hidden="true">{short}</span></>,
  });
  return (
    <details className="fixture-colour">
      <summary>{tc.title} — {counted.length ? counted.join(", ") : tc.allLook}</summary>
      <p className="hint" id={help}>{tc.help}</p>
      <div className="fixture-colour-list" role="group" aria-label={tc.title} aria-describedby={help}>
        {fixtures.map((f) => {
          const name = names.get(f) ?? f;
          return (
            <div key={f} className="fixture-colour-row" data-fixture={f}>
              <span className="fixture-colour-name">{name}</span>
              <SegmentedRadio
                label={tc.choice.replace("{name}", () => name)}
                className="swatches fixture-colour-choice"
                options={[option("look", tc.look, tc.lookShort), option("off", tc.off, tc.offShort), option("others", tc.others, tc.othersShort)]}
                value={value?.[f] ?? "look"}
                onChange={(choice) => choose(f, choice)}
              />
            </div>
          );
        })}
      </div>
      <button type="button" className="fixture-colour-reset" disabled={!off && !others} onClick={() => onChange(undefined)}>{tc.reset}</button>
    </details>
  );
}
