export function parseOrgWebToolsTab(value: string | string[] | null | undefined) {
  return value === "fetch" ? "fetch" : "search";
}

export function parseMembersTab(value: string | string[] | null | undefined) {
  return value === "directory" ? "directory" : "members";
}
