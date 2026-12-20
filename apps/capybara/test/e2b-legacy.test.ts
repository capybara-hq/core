import { expect, it } from "vitest";
import { parseCli, UsageError } from "../src/args.js";

const command = ["devices", "e2b", "cleanup-legacy"];
it("requires a single explicit confirmation only for E2B legacy cleanup", () => {
  expect(parseCli(command)).toEqual({ command: "e2b-cleanup-legacy", confirm: false });
  expect(parseCli([...command, "--confirm"])).toEqual({
    command: "e2b-cleanup-legacy",
    confirm: true,
  });
  for (const extra of [
    ["--yes"],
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
