/** Fixed source shared by every connection. Installation paths are data, never shell syntax. */
export const SERVICE_LAUNCHER = String.raw`#!/bin/sh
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
