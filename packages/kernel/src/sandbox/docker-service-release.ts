// Keep the reviewed digest independent of the active agent pin. A new agent
// or plugin must not inherit service access just because the agent pin moved.
const reviewed: ReadonlyMap<string, string> = new Map([
  ["0.1.0-rc.46", "589f5fdb82ab0db3dd84fbdf914a96c32f6da3ba77c55e84bea7581edbb6fd67"],
  ["0.1.0-rc.48", "589f5fdb82ab0db3dd84fbdf914a96c32f6da3ba77c55e84bea7581edbb6fd67"],
]);
export function dockerServicesReleased(pluginVersion: string, agentDigest: string) {
  return reviewed.get(pluginVersion) === agentDigest;
}
