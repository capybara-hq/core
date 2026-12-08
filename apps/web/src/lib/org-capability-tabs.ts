export function parseOrgWebToolsTab(value: string | string[] | null | undefined) {
  return value === "fetch" ? "fetch" : "search";
}

export function parseOrgMarketplaceTab(value: string | string[] | null | undefined) {
  return value === "discover" ? "discover" : "imported";
}

export function parseMembersTab(value: string | string[] | null | undefined) {
  return value === "directory" ? "directory" : "members";
}
