import type { InstallItem, InstallKind } from "../../src/plugins/light/data/install-archive.js";
import type { InstallRow } from "../../src/plugins/light/data/install-plan.js";
import type { CheckTreeNode } from "./check-tree";
import type { CheckTreeMessages } from "./components/CheckTree";
import type { Texts } from "./i18n";
import { fill } from "./intentions";

type InstallTexts = Texts["installation"];
export const secretBranch = "@secrets";
export const removalKey = (key: string): string => `@remove/${key}`;

export function installItemLabel(item: InstallItem, t: InstallTexts): string {
  if (item.kind === "setting") return t.settings[item.label] ?? (item.key === "settings/server.json" ? t.settings.server : item.label);
  return item.label;
}

export function installTreeMessages(t: InstallTexts): CheckTreeMessages {
  return {
    selectionCount: (count: number) => fill(count === 1 ? t.selectedOne : t.selectedMany, { count }),
    requiredBy: (labels: readonly string[]) => fill(t.required, { labels: labels.join(", ") }),
    missingDependencies: (labels: readonly string[]) => fill(t.missing, { labels: labels.join(", ") }),
  };
}

interface ImportTreeState {
  readonly rows: ReadonlyMap<string, InstallRow>;
  readonly destination: ReadonlyMap<string, InstallItem>;
  readonly removals: readonly InstallItem[];
  readonly importSecrets: boolean;
}

export function installTree(items: readonly InstallItem[], t: InstallTexts, state?: ImportTreeState): CheckTreeNode[] {
  const index = new Map(items.map((item) => [item.key, item]));
  const byKind = new Map<InstallKind, InstallItem[]>();
  for (const item of items) {
    const entries = byKind.get(item.kind) ?? [];
    entries.push(item);
    byKind.set(item.kind, entries);
  }
  const branch = (key: string, label: string, children: readonly CheckTreeNode[]): CheckTreeNode[] => children.length ? [{ key, label, children }] : [];
  const excluded = (key: string, label: string): CheckTreeNode => ({ key: "@excluded/" + key, label, disabled: true, description: t.nonTransferable });
  const leaf = (item: InstallItem, removed = false): CheckTreeNode => {
    const status = removed ? "removed" : state?.rows.get(item.key)?.status;
    const unavailable = state === undefined ? item.unavailable : undefined;
    const secretDisabled = item.kind === "secret" && state?.importSecrets === false;
    const venueKey = item.dependencies.find((key) => key.startsWith("venues/") && key.split("/").length === 2);
    const venue = item.kind === "show" && venueKey !== undefined ? index.get(venueKey) ?? state?.destination.get(venueKey) : undefined;
    const local = ["settings/output.json", "settings/midi.json", "settings/server.json"].includes(item.key);
    const definitionVenue = item.kind === "definition" && item.key.startsWith("venues/") ? item.key.split("/")[1] : undefined;
    const description = unavailable ?? (status === "identical" ? t.identicalRow : secretDisabled ? t.disabledSecrets : local ? t.local : venue ? fill(t.venue, { label: venue.label }) : definitionVenue ? fill(t.venue, { label: definitionVenue }) : undefined);
    const badges = status ? [t.statuses[status]] : [];
    if (item.gobos?.length && !removed) badges.push(fill(item.gobos.length === 1 ? t.artworkOne : t.artworkMany, { count: item.gobos.length }));
    return {
      key: removed ? removalKey(item.key) : item.key, label: installItemLabel(item, t), description,
      disabled: unavailable !== undefined || secretDisabled || status === "identical", badges: badges.length ? badges : undefined,
      dependencies: removed ? undefined : item.dependencies,
    };
  };
  const sort = (entries: readonly InstallItem[]) => [...entries].sort((a, b) => installItemLabel(a, t).localeCompare(installItemLabel(b, t)));
  const leaves = (entries: readonly InstallItem[]) => sort(entries).map((item) => leaf(item));
  const kindLeaves = (kind: InstallKind) => leaves(byKind.get(kind) ?? []);
  const group = (kind: InstallKind) => branch(`@kind/${kind}`, t.kinds[kind], kindLeaves(kind));
  const definitions = byKind.get("definition") ?? [];
  const shared = new Map<string, InstallItem[]>();
  for (const item of definitions) {
    if (!item.key.startsWith("fixtures/")) continue;
    const manufacturer = item.manufacturer ?? "";
    const entries = shared.get(manufacturer) ?? [];
    entries.push(item);
    shared.set(manufacturer, entries);
  }
  const manufacturers = [...shared].sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, entries]) =>
    name ? branch(`@manufacturer/${name}`, name, leaves(entries)) : leaves(entries));
  return [
    ...group("show"), ...group("venue"),
    ...branch("@library", t.definitions, [
      ...branch("@shared", t.shared, manufacturers),
      ...branch("@venue-definitions", t.venueDefinitions, leaves(definitions.filter((item) => item.key.startsWith("venues/")))),
      ...group("trash"),
    ]),
    ...branch("@personal", t.personal, [...group("intention"), ...group("colour"), ...kindLeaves("knowledge"), ...group("ableton")]),
    ...group("setting"),
    ...branch("@accounts", t.accounts, [...group("role"), ...group("user")]),
    ...branch(secretBranch, t.secrets, [...kindLeaves("secret"), excluded("oauth", t.excluded.oauth), excluded("sessions", t.excluded.sessions)]),
    ...group("history"), ...group("qlc"),
    ...branch("@removals", t.candidateRemovals, sort(state?.removals ?? []).map((item) => leaf(item, true))),
    excluded("live", t.excluded.live), excluded("activity", t.excluded.activity), excluded("exports", t.excluded.exports),
  ];
}
