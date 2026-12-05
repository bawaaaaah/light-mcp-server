/**
 * « Couleur par appareil » (docs/specs/ui-dashboards.md, look editor): a frame closed by default whose summary counts
 * the fixtures and the choices; inside, for each fixture of the look's canvas, the look's colour, « Éteint » (off in this
 * look) or « Laisser aux autres looks » (this look does not touch its colour), written as `look.fixtureColour`, and a button
 * that puts every fixture back to the look's colour. « Éteint » is disabled on a fixture it cannot turn off. The preview
 * (look.preview) shows the choices.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { SegmentedRadio } from "./SegmentedRadio";
import { choiceCounts, type FixtureColour } from "../fixture-colour";

export function FixtureColourChoices({ fixtures, names, value, onChange, cannotTurnOff }: {
  fixtures: readonly string[];
  names: ReadonlyMap<string, string>;
  value: FixtureColour | undefined;
  onChange: (value: FixtureColour | undefined) => void;
  /** The fixtures « Éteint » cannot turn off (no dimmer, colour or closed shutter): the choice is disabled, and said. */
  cannotTurnOff?: ReadonlySet<string>;
}): ReactElement | null {
  const t = useT();
  const tc = t.fixtureColour;
  const help = useId();
  const list = useRef<HTMLDivElement>(null);
  // more rows below the visible ones: a fade at the bottom of the list says so
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const el = list.current;
    setMore(Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight > 2));
  }, []);
  useEffect(() => {
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure, fixtures.length]);
  if (!fixtures.length) return null;
  const choose = (fixture: string, choice: "look" | "off" | "others"): void => {
    const next: FixtureColour = { ...value };
    if (choice === "look") delete next[fixture];
    else next[fixture] = choice;
    onChange(Object.keys(next).length ? next : undefined);
  };
  const { off, others } = choiceCounts(value);
  const counted = [off ? (off === 1 ? tc.countOff1 : tc.countOff.replace("{n}", String(off))) : "", others ? (others === 1 ? tc.countOthers1 : tc.countOthers.replace("{n}", String(others))) : ""].filter(Boolean);
  const count = fixtures.length === 1 ? tc.fixtures1 : tc.fixtures.replace("{n}", String(fixtures.length));
  // each choice is named with its fixture (« Éteint — Lyre 1 »), from its content rather than a label: the step editor's
  // « éteint » brush keeps its own name, and a screen reader or a voice command tells the many « Éteint » apart
  const option = (v: "look" | "off" | "others", long: string, short: string, name: string, disabled = false) => ({
    value: v,
    title: disabled ? `${long} · ${tc.cannotTurnOff}` : long,
    disabled,
    label: <><span className="choice-long" aria-hidden="true">{long}</span><span className="choice-short" aria-hidden="true">{short}</span><span className="sr-only">{tc.named.replace("{choice}", () => long).replace("{name}", () => name)}</span></>,
  });
  return (
    <details className="fixture-colour" onToggle={measure}>
      <summary><span>{tc.title} ({count}) — {counted.length ? counted.join(", ") : tc.allLook}</span></summary>
      <p className="hint" id={help}>{tc.help}</p>
      <div className={more ? "fixture-colour-scroll more" : "fixture-colour-scroll"}>
        <div ref={list} className="fixture-colour-list" role="group" aria-label={tc.title} aria-describedby={help} onScroll={measure}>
          {fixtures.map((f) => {
            const name = names.get(f) ?? f;
            const stuck = cannotTurnOff?.has(f) ?? false;
            return (
              <div key={f} className="fixture-colour-row" data-fixture={f}>
                <span className="fixture-colour-name">{name}</span>
                <SegmentedRadio
                  label={tc.choice.replace("{name}", () => name)}
                  className="swatches fixture-colour-choice"
                  options={[option("look", tc.look, tc.lookShort, name), option("off", tc.off, tc.offShort, name, stuck && value?.[f] !== "off"), option("others", tc.others, tc.othersShort, name)]}
                  value={value?.[f] ?? "look"}
                  onChange={(choice) => choose(f, choice)}
                />
                {stuck && <small className="hint fixture-colour-note">{tc.cannotTurnOff}</small>}
              </div>
            );
          })}
        </div>
      </div>
      <button type="button" className="fixture-colour-reset" disabled={!off && !others} onClick={() => onChange(undefined)}>{tc.reset}</button>
    </details>
  );
}
