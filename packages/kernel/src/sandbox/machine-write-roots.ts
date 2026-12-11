/** capybara-device's tree under the home (the SDK's `~/.capybara`, not exported by it). */
const DEVICE_HOME_DIR = ".capybara";

/**
 * The `ownFreeRoot` a kernel call passes to `machineWriteRootRefusal` for a device with an owner:
 * the workspace the device reports (`rootsOf(handle).workspace`, the one source) when it is
 * exactly one connection's directory under `<home>/.capybara/workspace`, else undefined, so the
 * whole `~/.capybara` tree stays refused (fail closed: a missing workspace, or one elsewhere such
 * as `~/.capybara` itself, never opens it).
 */
export function ownFreeRootOf(
  home: string,
  workspace: string | null | undefined,
): string | undefined {
  if (!workspace) return undefined;
  const tree = `${home === "/" ? "" : home}/${DEVICE_HOME_DIR}/workspace/`.toLowerCase();
  const ws = workspace.toLowerCase();
  if (!ws.startsWith(tree)) return undefined;
  const id = ws.slice(tree.length);
  return id !== "" && !id.includes("/") ? workspace : undefined;
}

/** The options of `machineWriteRootRefusal` for a device with an owner ({@link ownFreeRootOf}). */
export function ownerRefusalOpts(
  home: string,
  workspace: string | null | undefined,
): { ownFreeRoot?: string } {
  const ownFreeRoot = ownFreeRootOf(home, workspace);
  return ownFreeRoot === undefined ? {} : { ownFreeRoot };
}
