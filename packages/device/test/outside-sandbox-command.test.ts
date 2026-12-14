import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { outsideSandboxCommand } from "../src/commands/outside-sandbox.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { OUTSIDE_SANDBOX_QUESTION, OUTSIDE_SANDBOX_TEXT } from "../src/consent/texts.js";

let dir: string;
let lines: string[];
let errors: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cap-outside-cmd-"));
  lines = [];
  errors = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (
  action: "status" | "on" | "off",
  o: { yes?: true; ask?: (q: string) => Promise<string> } = {},
) =>
  outsideSandboxCommand(
    { command: "outside-sandbox", action, ...(o.yes && { yes: o.yes }) },
    {
      stateDir: dir,
      out: (l) => lines.push(l),
      err: (l) => errors.push(l),
      lang: "en",
      ...(o.ask && { ask: o.ask }),
    },
  );
const state = () => new ConsentStore(dir).readFile().outsideSandbox;

it("on shows what it lets through, then asks on the terminal (default No)", async () => {
  const ask = vi.fn(async () => "");
  expect(await run("on", { ask })).toBe(1);
  expect(lines[0]).toBe(OUTSIDE_SANDBOX_TEXT.en);
  // what stays open is said before the question
  expect(lines[0]).toContain("run code as you");
  expect(ask).toHaveBeenCalledWith(`${OUTSIDE_SANDBOX_QUESTION.en} `);
  expect(state()).toBe(false);
  expect(new ConsentStore(dir).exists()).toBe(false);

  lines.length = 0;
  expect(await run("on", { ask: async () => "y" })).toBe(0);
  expect(state()).toBe(true);
  expect(lines.at(-1)).toMatch(/Outside the sandbox: on/);
});

it("on without a terminal changes nothing unless --yes", async () => {
  expect(await run("on")).toBe(1);
  expect(errors.join("\n")).toMatch(/--yes/);
  expect(state()).toBe(false);
  expect(await run("on", { yes: true })).toBe(0);
  // the text is shown even when confirmed ahead
  expect(lines).toContain(OUTSIDE_SANDBOX_TEXT.en);
  expect(state()).toBe(true);
});
