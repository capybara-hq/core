import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { promptsCommand } from "../src/commands/prompts.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { HeadlessDialog } from "../src/consent/dialog.js";
import {
  PROMPTS_FILE,
  PROMPTS_MAX,
  PromptsFullError,
  PromptsQueue,
} from "../src/consent/prompts-queue.js";
import { OUTSIDE_SANDBOX_TEXT } from "../src/consent/texts.js";

const D1 = `sha256:${"1".repeat(64)}`;
const D2 = `sha256:${"2".repeat(64)}`;
const service = (digest = D1, id = "ext.agents") => ({
  id,
  plugin: id.split(".")[0] as string,
  name: id.split(".")[1] as string,
  program: `/d/svc-files/${id}/main.js`,
  entry: "main.js",
  digest,
});

let dir: string;
let lines: string[];
let errors: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cap-prompts-"));
  lines = [];
  errors = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (
  argv: { action: "list" } | { action: "allow" | "deny"; id: string; yes?: true },
  ask?: (q: string) => Promise<string>,
) =>
  promptsCommand(
    { command: "prompts", ...argv },
    {
      stateDir: dir,
      out: (l) => lines.push(l),
      err: (l) => errors.push(l),
      lang: "en",
      ...(ask && { ask }),
    },
  );

it("queues each question once in a private file; a full queue refuses new ones", async () => {
  const queue = new PromptsQueue(dir);
  const a = queue.enqueue({ kind: "host-services", service: service() });
  expect(queue.enqueue({ kind: "host-services", service: service() })).toBe(a);
  // other files are a newer question about the same service: it replaces the older one
  const b = queue.enqueue({ kind: "service", service: service(D2), updated: true });
  expect(b).not.toBe(a);
  expect(queue.list().map((p) => p.id)).toEqual([b]);
  expect(statSync(join(dir, PROMPTS_FILE)).mode & 0o777).toBe(0o600);
  expect(queue.pendingDigest("ext.agents")).toBe(D2);
  // one outside-sandbox prompt, whatever asks it
  const o = queue.enqueue({ kind: "outside-sandbox" });
  expect(queue.enqueue({ kind: "outside-sandbox" })).toBe(o);
  expect(queue.list().map((p) => p.id)).toEqual([b, o]);
  // a question answered elsewhere drops its subject's prompt
  expect(queue.drop({ kind: "outside-sandbox" })).toBe(1);
  expect(queue.drop({ kind: "outside-sandbox" })).toBe(0);
  expect(queue.list().map((p) => p.id)).toEqual([b]);
  // full: the waiting questions are kept, a new one is refused
  for (let i = 1; i < PROMPTS_MAX; i++)
    queue.enqueue({ kind: "host-services", service: service(D1, `ext.s${i}`) });
  expect(queue.list()).toHaveLength(PROMPTS_MAX);
  expect(() => queue.enqueue({ kind: "outside-sandbox" })).toThrow(PromptsFullError);
  expect(queue.list()).toHaveLength(PROMPTS_MAX);
  expect(queue.find(b)).toBeDefined();
  // a question already waiting keeps its id, and a newer one about it replaces it in place
  expect(queue.enqueue({ kind: "service", service: service(D2), updated: true })).toBe(b);
  const b2 = queue.enqueue({ kind: "service", service: service(D1), updated: true });
  expect(queue.find(b)).toBeUndefined();
  expect(queue.find(b2)).toBeDefined();
  // a headless machine with a full queue answers a plain timeout, naming no prompt
  expect(await new HeadlessDialog(queue).ask({ kind: "outside-sandbox" })).toEqual({
    answer: "timeout",
  });
  // a file other users can write is refused
  chmodSync(join(dir, PROMPTS_FILE), 0o666);
  expect(() => queue.list()).toThrow(/other users/);
});

it("a prompt showing control or format characters is refused", async () => {
  const queue = new PromptsQueue(dir);
  for (const program of [
    "/d/a\u001b[2K/main.js",
    "/d/a\nfake line/main.js",
    "/d/\u202egnp/main.js",
  ])
    expect(() =>
      queue.enqueue({ kind: "host-services", service: { ...service(), program } }),
    ).toThrow(/plain text/);
  // a file holding one (written by something else) is refused as a whole
  const id = queue.enqueue({ kind: "host-services", service: service() });
  const file = join(dir, PROMPTS_FILE);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.prompts[0].service.program = "/d/x\u2028y/main.js";
  writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
  expect(() => queue.list()).toThrow(/malformed/);
  expect(await run({ action: "allow", id, yes: true })).toBe(1);
  expect(new ConsentStore(dir).readFile().revision).toBe(0);
});

it("prompts list shows each question with its id", async () => {
  expect(await run({ action: "list" })).toBe(0);
  expect(lines).toEqual(["No questions are waiting on this machine."]);
  const id = new PromptsQueue(dir).enqueue({ kind: "service", service: service(), updated: false });
  lines.length = 0;
  expect(await run({ action: "list" })).toBe(0);
  expect(lines.join("\n")).toContain(id);
  // the program JSON-quoted
  expect(lines.join("\n")).toContain(
    'ext wants to start agents on this computer as you: "/d/svc-files/ext.agents/main.js"',
  );
  expect(lines.join("\n")).toContain(D1);
});

it("prompts allow records exactly what the prompt named", async () => {
  const queue = new PromptsQueue(dir);
  const store = new ConsentStore(dir);
  const combined = queue.enqueue({ kind: "host-services", service: service() });
  const single = queue.enqueue({
    kind: "service",
    service: service(D2, "ext.other"),
    updated: false,
  });
  const outside = queue.enqueue({ kind: "outside-sandbox" });
  expect(await run({ action: "allow", id: combined, yes: true })).toBe(0);
  expect(store.read()).toMatchObject({
    hostServices: "on",
    services: [{ id: "ext.agents", digest: D1 }],
  });
  expect(await run({ action: "allow", id: single, yes: true })).toBe(0);
  expect(store.holds("ext.other", D2, "main.js")).toBe(true);
  expect(store.holds("ext.agents", D2, "main.js")).toBe(false);
  expect(await run({ action: "allow", id: outside, yes: true })).toBe(0);
  expect(store.read().outsideSandbox).toBe("on");
  expect(queue.list()).toEqual([]);
  // answered once: the id is gone
  expect(await run({ action: "allow", id: combined, yes: true })).toBe(1);
  expect(errors.join("\n")).toContain(`No question ${combined}`);
});

it("prompts deny drops the question and changes nothing", async () => {
  const queue = new PromptsQueue(dir);
  const id = queue.enqueue({ kind: "host-services", service: service() });
  expect(await run({ action: "deny", id })).toBe(0);
  expect(queue.list()).toEqual([]);
  expect(new ConsentStore(dir).readFile()).toMatchObject({ revision: 0, hostServices: "off" });
});

it("allowing a prompt whose service's files changed since approves only the files it named", async () => {
  const queue = new PromptsQueue(dir);
  const store = new ConsentStore(dir);
  // queued for files D1; the service's files are D2 by the time the owner answers
  const id = queue.enqueue({ kind: "host-services", service: service(D1) });
  expect(await run({ action: "allow", id, yes: true })).toBe(0);
  expect(lines.join("\n")).toContain(D1);
  expect(store.holds("ext.agents", D1, "main.js")).toBe(true);
  expect(store.holds("ext.agents", D2, "main.js")).toBe(false);
  // nor another entry with the same files
  expect(store.holds("ext.agents", D1, "other.js")).toBe(false);
});

it("prompts allow shows what it grants and asks to confirm, like outside-sandbox on", async () => {
  const queue = new PromptsQueue(dir);
  const store = new ConsentStore(dir);
  const outside = queue.enqueue({ kind: "outside-sandbox" });
  const svc = queue.enqueue({ kind: "host-services", service: service() });
  // no terminal and no --yes: nothing changes, the question still waits
  expect(await run({ action: "allow", id: outside })).toBe(1);
  expect(errors.join("\n")).toMatch(/--yes/);
  expect(store.readFile().outsideSandbox).toBe("off");
  expect(queue.find(outside)).toBeDefined();
  // on a terminal: the text with what stays open, then [y/N] (default No)
  lines.length = 0;
  const asked: string[] = [];
  expect(
    await run({ action: "allow", id: outside }, async (q) => {
      asked.push(q);
      return "";
    }),
  ).toBe(1);
  expect(lines).toContain(OUTSIDE_SANDBOX_TEXT.en);
  expect(asked[0]).toMatch(/\[y\/N\] $/);
  expect(store.readFile().outsideSandbox).toBe("off");
  expect(await run({ action: "allow", id: outside }, async () => "y")).toBe(0);
  expect(store.readFile().outsideSandbox).toBe("on");
  // a service: its dialog text, id and files digest before the question
  lines.length = 0;
  expect(await run({ action: "allow", id: svc }, async () => "yes")).toBe(0);
  expect(lines.join("\n")).toContain("service ext.agents");
  expect(lines.join("\n")).toContain(`files ${D1}`);
  expect(store.holds("ext.agents", D1, "main.js")).toBe(true);
});

it("prompts allow does not turn on a switch set to never", async () => {
  const queue = new PromptsQueue(dir);
  const store = new ConsentStore(dir);
  const outside = queue.enqueue({ kind: "outside-sandbox" });
  const svc = queue.enqueue({ kind: "service", service: service(), updated: false });
  store.set("outsideSandbox", "never");
  store.set("hostServices", "never");
  expect(await run({ action: "allow", id: outside, yes: true })).toBe(1);
  expect(errors.join("\n")).toContain("capybara-device outside-sandbox on");
  expect(await run({ action: "allow", id: svc, yes: true })).toBe(1);
  expect(errors.join("\n")).toContain("capybara-device services enable");
  expect(store.readFile()).toMatchObject({
    outsideSandbox: "never",
    hostServices: "never",
    services: [],
  });
  // the questions still wait (deny drops them)
  expect(queue.list()).toHaveLength(2);
});
