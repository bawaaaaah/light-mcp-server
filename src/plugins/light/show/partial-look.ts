/**
 * Partial looks (docs/specs/engine-effects-timing.md, « Looks partiels »): a look with the technique « aucune » paints no
 * colour, so it never takes the colour of another look; it writes raw channels and/or a move. Pure: the class of a
 * channel is given by the caller (the server reads the definition, the editor its channel list), so the badge of a look
 * and the editor's warning read the same rule.
 */

/** What a raw channel is to the light: a dimmer, a colour component, a pan/tilt, or a machine channel (gobo, prism, zoom…). */
export type RawClass = "dimmer" | "colour" | "motion" | "machine";

/** The badge of a partial look: only its gobo / optic channels, only a dimmer, only a move, or a mix. */
export type PartialKind = "gobo" | "dimmer" | "move" | "partial";

/** The parts of a look the rule reads. */
export interface PartialLookParts {
  technique: { kind: string };
  channels?: { targets: readonly { fixture: string; offset: number }[] };
  move?: { enabled?: boolean };
  /** « dark »: a dimmer without a colour does not light the fixture (decision of 2026-12-01). */
  dimmerAlone?: "white" | "dark";
}

export interface PartialSummary {
  kind: PartialKind;
  /** Whether the look lights a fixture by itself: it writes a colour there, or a dimmer unless `dimmerAlone` is « dark » (a dimmer without a colour then stays dark). */
  lights: boolean;
  /**
   * On at least one fixture it writes a dimmer and no colour (a dimmer alone, or with a gobo, a move…; a colour written
   * on another fixture does not count): alone it lights that fixture without a colour, which look.dimmerAlone « dark »
   * can prevent, fixture by fixture as the engine does; the editor offers that option and warns (decision of 2026-12-01).
   */
  dimmerWithoutColour: boolean;
}

/** The class of a channel from its definition's attribute (venue.fixture.channels `attribute`). */
export function rawClassOf(attribute: string | undefined): RawClass {
  return attribute === "intensity" ? "dimmer" : attribute === "color" ? "colour" : attribute === "pan" || attribute === "tilt" ? "motion" : "machine";
}

/**
 * What a look with no colour technique is, or undefined for one that paints (or one that writes nothing at all).
 * `lights`: it writes a dimmer or a colour component; a wheel, a gobo or a move alone light nothing.
 */
export function partialSummary(look: PartialLookParts, classOf: (target: { fixture: string; offset: number }) => RawClass): PartialSummary | undefined {
  if (look.technique.kind !== "aucune") return undefined;
  const classes = new Set((look.channels?.targets ?? []).map(classOf));
  if (look.move && look.move.enabled !== false) classes.add("motion");
  if (!classes.size) return undefined;
  const only = (c: RawClass) => classes.size === 1 && classes.has(c);
  const kind: PartialKind = only("machine") ? "gobo" : only("dimmer") ? "dimmer" : only("motion") ? "move" : "partial";
  const byFixture = new Map<string, Set<RawClass>>();
  for (const t of look.channels?.targets ?? []) {
    const own = byFixture.get(t.fixture) ?? new Set<RawClass>();
    byFixture.set(t.fixture, own.add(classOf(t)));
  }
  const lights = [...byFixture.values()].some((own) => own.has("colour") || (own.has("dimmer") && look.dimmerAlone !== "dark"));
  const dimmerWithoutColour = [...byFixture.values()].some((own) => own.has("dimmer") && !own.has("colour"));
  return { kind, lights, dimmerWithoutColour };
}

/**
 * What a partial look writes, for its row in the Show list: one entry per channel name, « Lyre A, Lyre B · Gobo Wheel »
 * (the fixtures that have it, the first two named and the rest counted). Pure: the names are given by the caller.
 */
export function writesSummary(
  targets: readonly { fixture: string; offset: number }[],
  names: { fixture: (id: string) => string; channel: (target: { fixture: string; offset: number }) => string },
  shown = 2,
): string[] {
  const byChannel = new Map<string, string[]>(); // fixture ids, once each: two fixtures may share a name
  for (const t of targets) {
    const channel = names.channel(t);
    const ids = byChannel.get(channel) ?? [];
    if (!ids.includes(t.fixture)) ids.push(t.fixture);
    byChannel.set(channel, ids);
  }
  return [...byChannel].map(([channel, ids]) => `${ids.slice(0, shown).map(names.fixture).join(", ")}${ids.length > shown ? ` +${ids.length - shown}` : ""} · ${channel}`);
}
