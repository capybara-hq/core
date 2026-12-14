export function pluginSchemaName(name: string): string {
  return `plugin_${name.replaceAll("-", "_")}`;
}
