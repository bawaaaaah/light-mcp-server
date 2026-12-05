export interface DefinitionVersion {
  at: string;
  stamp: string;
  migration?: boolean;
}

const precision: Intl.DateTimeFormatOptions = {
  year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric", fractionalSecondDigits: 3,
};
const preciseTime = new Intl.DateTimeFormat(undefined, precision);
const preciseZonedTime = new Intl.DateTimeFormat(undefined, { ...precision, timeZoneName: "shortOffset" });

/** The server supplies UTC ISO times, sorted newest first with the stamp as the tie-breaker. */
export function labelDefinitionVersions(versions: readonly DefinitionVersion[]): (DefinitionVersion & { label: string })[] {
  const counts = new Map<string, number>();
  const times = versions.map(version => {
    const date = new Date(version.at);
    const label = date.toLocaleString();
    counts.set(label, (counts.get(label) ?? 0) + 1);
    return { version, date, label };
  });

  // When clocks go back, even a local time with milliseconds can occur at two UTC instants.
  const instants = new Map<string, string>();
  const needsOffset = new Set<string>();
  for (const time of times) {
    if (counts.get(time.label) === 1) continue;
    time.label = preciseTime.format(time.date);
    const first = instants.get(time.label);
    if (first === undefined) instants.set(time.label, time.version.at);
    else if (first !== time.version.at) needsOffset.add(time.label);
  }

  let ordinal = 0;
  return times.map(({ version, date, label }, index) => {
    if (needsOffset.has(label)) label = preciseZonedTime.format(date);
    const previous = versions[index - 1]?.at;
    ordinal = previous === version.at ? ordinal + 1 : 1;
    if (previous === version.at || versions[index + 1]?.at === version.at) label += ` · #${ordinal}`;
    return { ...version, label };
  });
}
