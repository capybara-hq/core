import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { outsideSandboxCommand } from "../src/commands/outside-sandbox.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { PromptsQueue } from "../src/consent/prompts-queue.js";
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
  action: "status" | "on" | "off" | "never",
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
  expect(lines[0]).toContain("signed with one of your signing keys");
  expect(ask).toHaveBeenCalledWith(`${OUTSIDE_SANDBOX_QUESTION.en} `);
  expect(state()).toBe("off");
  expect(new ConsentStore(dir).exists()).toBe(false);

  lines.length = 0;
  expect(await run("on", { ask: async () => "y" })).toBe(0);
  expect(state()).toBe("on");
  expect(lines.at(-1)).toMatch(/may now run outside the sandbox/);
});

it("on without a terminal changes nothing unless --yes", async () => {
  expect(await run("on")).toBe(1);
  expect(errors.join("\n")).toMatch(/--yes/);
  expect(state()).toBe("off");
  expect(await run("on", { yes: true })).toBe(0);
  // the text is shown even when confirmed ahead
  expect(lines).toContain(OUTSIDE_SANDBOX_TEXT.en);
  expect(state()).toBe("on");
});

it("status, off and never; on and never answer a queued outside-sandbox prompt", async () => {
  expect(await run("status")).toBe(0);
  expect(lines.at(-1)).toMatch(/^Outside the sandbox: off/);
  const queue = new PromptsQueue(dir);
  const service = {
    id: "ext.agents",
    plugin: "ext",
    name: "agents",
    program: "/d/svc-files/ext.agents/main.js",
    entry: "main.js",
    digest: `sha256:${"1".repeat(64)}`,
  };
  const other = queue.enqueue({ kind: "host-services", service });
  queue.enqueue({ kind: "outside-sandbox" });
  expect(await run("never")).toBe(0);
  expect(state()).toBe("never");
  // only the outside-sandbox question went
  expect(queue.list().map((p) => p.id)).toEqual([other]);
  expect(await run("status")).toBe(0);
  expect(lines.at(-1)).toMatch(/^Outside the sandbox: never/);
  queue.enqueue({ kind: "outside-sandbox" });
  // off asks again: a queued question stays to answer
  expect(await run("off")).toBe(0);
  expect(state()).toBe("off");
  expect(queue.list()).toHaveLength(2);
  expect(await run("on", { yes: true })).toBe(0);
  expect(queue.list().map((p) => p.id)).toEqual([other]);
  expect(await run("status")).toBe(0);
  expect(lines.at(-1)).toMatch(/^Outside the sandbox: on/);
});

it("says what turning it on does in plain words (#1556 e3)", () => {
  expect(OUTSIDE_SANDBOX_TEXT.en).toContain(
    "Once this is on, a command you approve in a conversation to run outside the sandbox runs on this computer as you",
  );
  expect(OUTSIDE_SANDBOX_TEXT.en).not.toMatch(/to run outside the sandbox run /);
  expect(OUTSIDE_SANDBOX_TEXT.zh).toContain("你在会话中批准在沙箱外运行的命令");
});
