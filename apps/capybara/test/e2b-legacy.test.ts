import { expect, it } from "vitest";
import { parseCli, UsageError } from "../src/args.js";

const command = ["devices", "e2b", "cleanup-legacy"];
it("requires a single explicit confirmation only for E2B legacy cleanup", () => {
  expect(parseCli(command)).toEqual({ command: "e2b-cleanup-legacy", confirm: undefined });
  const digest = "ab".repeat(32);
  expect(parseCli([...command, "--confirm", digest])).toEqual({
    command: "e2b-cleanup-legacy",
    confirm: digest,
  });
  for (const extra of [
    ["--yes"],
    ["--confirm"],
    ["--confirm", digest, "--confirm", digest],
    ["--confirm", "g".repeat(64)],
    ["--confirm", digest.slice(1)],
    ["--confirm", "--confirm"],
    ["--confirm", "false"],
    ["--role", "api"],
    ["--apply"],
    ["--confirm=0"],
  ])
    expect(() => parseCli([...command, ...extra])).toThrow(UsageError);
  for (const args of [["devices"], ["devices", "docker", "cleanup-legacy"], ["start", "--confirm"]])
    expect(() => parseCli(args)).toThrow(UsageError);
});
