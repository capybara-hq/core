import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirDurable, writePrivate } from "../state.js";

/** Fixed source shared by every connection. Installation paths are data, never shell syntax. */
const SERVICE_LAUNCHER = String.raw`#!/bin/sh
node=$CAPYBARA_FALLBACK_NODE
bin=$CAPYBARA_FALLBACK_BIN
unset CAPYBARA_FALLBACK_NODE CAPYBARA_FALLBACK_BIN
if device=$(command -v capybara-device) && [ -f "$device" ] && [ -x "$device" ]; then
  exec "$device" "$@"
fi
if [ -f "$node" ] && [ -x "$node" ] && [ -f "$bin" ] && [ -r "$bin" ]; then
  printf 'capybara-device not found on PATH, falling back to "%s" "%s"\n' "$node" "$bin" >&2
  exec "$node" "$bin" "$@"
fi
printf 'capybara-device unavailable on PATH="%s" or at "%s" "%s". Run npm install -g @capybara-hq/device then capybara-device service install -c %s.\n' "$PATH" "$node" "$bin" "$3" >&2
exit 127
`;

export function launcherEnv(spec: {
  env: Record<string, string>;
  nodePath: string;
  binPath: string;
}) {
  return {
    ...spec.env,
    CAPYBARA_FALLBACK_NODE: spec.nodePath,
    CAPYBARA_FALLBACK_BIN: spec.binPath,
  };
}

function checkPath(path: string, kind: "directory" | "script", allowMissing = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && allowMissing) return;
  if (
    !stat ||
    !(kind === "directory" ? stat.isDirectory() : stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0
  ) {
    throw new Error(
      `Unsafe service launcher ${kind}: ${path}. Use a non-symlink owned by the current user without group or other write access.`,
    );
  }
}

/** Validate the directory before creating any temporary file or replacing the service. */
export function installLauncher(path: string) {
  const dir = dirname(path);
  mkdirDurable(dir);
  checkPath(dir, "directory");
  checkPath(path, "script", true);
  // Same-directory, exclusive 0600 temporary file, fsync, rename and directory sync.
  writePrivate(path, SERVICE_LAUNCHER);
  checkPath(path, "script");
}
