/**
 * « Couleur par appareil » (docs/specs/ui-dashboards.md, look editor): for each fixture of the look's canvas, the look's
 * colour, « Éteint » (black in this look) or « Laisser aux autres looks » (this look does not touch its colour), written
 * as `look.fixtureColour`. The preview (look.preview) shows the choices.
 */
import { useId, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { SegmentedRadio } from "./SegmentedRadio";
import type { CanvasRender } from "../canvas-blocks";

export type FixtureColour = Record<string, "off" | "others">;

/** The fixtures a canvas's cells drive, in the order of their first cell. */
export function canvasFixtures(render: readonly CanvasRender[]): string[] {
  return [...new Set([...render].sort((a, b) => a.from - b.from).flatMap((r) => r.targets.map((t) => t.fixture)))];
}

/** The choices kept for a draft: those on fixtures of the canvas (once known), none when it leaves no choice. */
export function keptChoices(choices: FixtureColour | undefined, fixtures: readonly string[] | undefined): FixtureColour | undefined {
  if (!choices) return undefined;
  const kept = Object.entries(choices).filter(([f]) => !fixtures || fixtures.includes(f));
  return kept.length ? Object.fromEntries(kept) : undefined;
}

export function FixtureColourChoices({ fixtures, names, value, onChange }: {
  fixtures: readonly string[];
  names: ReadonlyMap<string, string>;
  value: FixtureColour | undefined;
  onChange: (value: FixtureColour | undefined) => void;
}): ReactElement | null {
  const t = useT();
  const legend = useId();
  if (!fixtures.length) return null;
  const choose = (fixture: string, choice: "look" | "off" | "others"): void => {
    const next: FixtureColour = { ...value };
    if (choice === "look") delete next[fixture];
    else next[fixture] = choice;
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <fieldset className="fixture-colour">
      <legend id={legend}>{t.fixtureColour.title}</legend>
      <p className="hint">{t.fixtureColour.help}</p>
      {fixtures.map((f) => {
        const name = names.get(f) ?? f;
        return (
          <div key={f} className="row fixture-colour-row" data-fixture={f}>
            <span className="fixture-colour-name">{name}</span>
            <SegmentedRadio
              label={t.fixtureColour.choice.replace("{name}", () => name)}
              options={[
                { value: "look", label: t.fixtureColour.look },
                { value: "off", label: t.fixtureColour.off },
                { value: "others", label: t.fixtureColour.others },
              ]}
              value={value?.[f] ?? "look"}
              onChange={(choice) => choose(f, choice)}
            />
          </div>
        );
      })}
    </fieldset>
  );
}
