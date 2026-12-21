// Populate only when updating bootstrap to a reviewed plugin release
// with the v2 service stubs and its corresponding sandbox image.
const reviewed: ReadonlyMap<string, string> = new Map();
export function dockerServicesReleased(pluginVersion: string, agentDigest: string) {
  return reviewed.get(pluginVersion) === agentDigest;
}
