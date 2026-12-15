import * as kernel from "@capybara-hq/kernel";
import { afterEach, expect, it, vi } from "vitest";
import { runCliInProcess } from "./support/cli.js";

const args = ["devices", "withdraw-dated-directories"];
const secret = "postgres://do-not-print";
afterEach(() => vi.restoreAllMocks());
it("rejects ambient overrides and never prints them", async () => {
  const result = await runCliInProcess(args, { CAPYBARA_DB__URL: secret });
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "stage=configuration pages=0 revoked=0\n",
  });
});
it("does not read env files or print rejected flags", async () => {
  for (const argv of [
    ["--env-file", secret, ...args],
    [...args, "--force", secret],
    [...args, "--no-env-file"],
  ]) {
    const result = await runCliInProcess(argv, {});
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain(secret);
  }
});
it("prints only stage and confirmed counts, including after a partial failure", async () => {
  const run = vi.spyOn(kernel, "runDirectoryCutover");
  run.mockResolvedValueOnce({ stage: "complete", pages: 2, revoked: 36 });
  expect(await runCliInProcess(args, {})).toEqual({
    code: 0,
    stdout: "stage=complete pages=2 revoked=36\n",
    stderr: "",
  });
  run.mockResolvedValueOnce({ stage: "page", pages: 1, revoked: 32 });
  expect(await runCliInProcess(args, {})).toEqual({
    code: 1,
    stdout: "",
    stderr: "stage=page pages=1 revoked=32\n",
  });
  run.mockRejectedValueOnce(new Error(secret));
  expect((await runCliInProcess(args, {})).stderr).toBe("stage=failed\n");
});
