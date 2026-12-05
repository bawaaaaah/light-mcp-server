/**
 * Where a new fixture fits in the DMX patch: the first free run of addresses, and who a given run would overlap.
 * Pure, tested without a browser (test/web-patch-space.test.ts).
 */

/** A patched fixture, as the patch list gives it (`channels` is missing without its definition: one is assumed). */
export interface PatchSpan {
  id: string;
  name: string;
  universe: number;
  address: number;
  channels?: number;
}

const width = (f: PatchSpan) => Math.max(1, f.channels ?? 1);

/** The fixtures of `universe` whose channels meet the run `address .. address + channels - 1`. */
export function overlapping(fixtures: readonly PatchSpan[], universe: number, address: number, channels: number): PatchSpan[] {
  const last = address + Math.max(1, channels) - 1;
  return fixtures.filter((f) => f.universe === universe && f.address <= last && f.address + width(f) - 1 >= address);
}

/** The lowest address where `channels` consecutive channels are free in `universe` and end by 512; undefined when none does. */
export function firstFreeAddress(fixtures: readonly PatchSpan[], universe: number, channels: number): number | undefined {
  const need = Math.max(1, channels);
  let address = 1;
  for (const f of [...fixtures].filter((x) => x.universe === universe).sort((a, b) => a.address - b.address)) {
    if (f.address - address >= need) break;
    address = Math.max(address, f.address + width(f));
  }
  return address + need - 1 <= 512 ? address : undefined;
}
