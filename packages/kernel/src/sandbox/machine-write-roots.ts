import { type MachineWriteRootRefusal, machineWriteRootRefusal } from "@capybara-hq/plugin-sdk";

const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/**
 * Why the machine of a device with an owner refuses `path` as a write root, or null: the SDK's
 * fixed refusals ({@link machineWriteRootRefusal}) plus capybara-device's own tree under the home,
 * `~/.capybara`. That tree is `denied` (`~/.capybara` itself, `~/.capybara/device`,
 * `~/.capybara/devices`, every other connection's `~/.capybara/workspace/<id>`, and everything
 * under them) except the subtree of `workspace`, the workspace this device reports
 * (`rootsOf(handle).workspace`, the one source), which is where a conversation without a project
 * writes. Names are compared case-insensitively, as on the machine's file system. Pure; throws a
 * `TypeError` for a path or home that is not absolute and normalized, as the SDK does.
 *
 * TODO(1556 T6): replace with SDK opts.ownFreeRoot on rebase
 */
export function machineWriteRootRefusalFor(
  path: string,
  home: string,
  workspace: string | null | undefined,
): MachineWriteRootRefusal | null {
  const fixed = machineWriteRootRefusal(path, home);
  if (fixed !== null) return fixed;
  const p = path.toLowerCase();
  const tree = `${home === "/" ? "" : home}/.capybara`.toLowerCase();
  if (!within(p, tree)) return null;
  const ws = workspace?.toLowerCase();
  const own =
    ws !== undefined &&
    ws.startsWith(`${tree}/workspace/`) &&
    !ws.slice(tree.length + 11).includes("/");
  return own && within(p, ws) ? null : "denied";
}
