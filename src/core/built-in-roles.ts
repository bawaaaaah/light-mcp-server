/** Stable role identifiers shared by the browser and server. */
export const BUILT_IN_ROLE_IDS = {
  admin: "admin",
  regisseur: "regisseur",
  benevole: "benevole",
  lecture: "lecture",
} as const;

const builtInRoleIds = new Set<string>(Object.values(BUILT_IN_ROLE_IDS));

export function isBuiltInRoleId(id: string): boolean {
  return builtInRoleIds.has(id);
}
