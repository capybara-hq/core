import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each([
  ["missing", 0, 1],
  ["same", 0, 0],
  ["different", 1, 0],
  ["denied", 1, 0],
  ["push-failed", 1, 1],
  ["wrong-after-push", 1, 1],
] as const)(
  "checks chart publication with a local Helm stand-in (%s)",
  (scenario, status, pushes) => {
    const out = mkdtempSync(join(tmpdir(), "helm-publish-"));
    try {
      const version = "1.2.3";
      writeFileSync(join(out, "values.yaml"), "one");
      execFileSync("tar", ["-czf", "capybara-1.2.3.tgz", "values.yaml"], { cwd: out });
      writeFileSync(join(out, "values.yaml"), "two");
      execFileSync("tar", ["-czf", "other.tgz", "values.yaml"], { cwd: out });
      writeFileSync(
        join(out, "helm"),
        `#!/bin/sh
set -eu
cd "$RUNNER_TEMP"
echo "$1" >> calls
if [ "$1" = push ]; then
  [ "$CASE" != push-failed ] || exit 1
  touch pushed
  exit 0
fi
[ "$1" = pull ] && [ "$2" = oci://ghcr.io/capybara-hq/charts/capybara ] && [ "$4" = "$VERSION" ] || exit 2
case "$CASE" in
denied) echo "Error: unauthorized" >&2; exit 1 ;;
missing|push-failed|wrong-after-push)
  if [ ! -f pushed ]; then
    echo "Error: ghcr.io/capybara-hq/charts/capybara:$VERSION: not found" >&2
    exit 1
  fi ;;
esac
file=capybara-$VERSION.tgz
case "$CASE" in
different|wrong-after-push) cp other.tgz "$6/$file" ;;
*) cp "$file" "$6/$file" ;;
esac
`,
        { mode: 0o700 },
      );
      const python = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], {
        encoding: "utf8",
      }).trim();
      const result = spawnSync(python, ["tools/release/src/helm-publish.py"], {
        env: {
          PATH: `${out}:/usr/bin:/bin`,
          VERSION: version,
          RUNNER_TEMP: out,
          CASE: scenario,
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(status);
      const calls = readFileSync(join(out, "calls"), "utf8").trim().split("\n");
      expect(calls.filter((c) => c === "push")).toHaveLength(pushes);
      if (scenario === "missing") expect(calls).toEqual(["pull", "push", "pull"]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
);
