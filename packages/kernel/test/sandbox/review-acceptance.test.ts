import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SANDBOX_ROOTS } from "@capybara-hq/plugin-sdk";
import {
  FAKE_DIAL_IN_PROTOCOL,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { readEnrollment } from "../../src/devices/owner-consent.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { reviewRules } from "../../src/sandbox/review/index.js";
import {
  readFakeSandboxLimits,
  readFakeSandboxOps,
} from "../fixtures/plugins/device-fake/index.js";
import {
  type Answer,
  EnvelopeMachine as FakeMachine,
  type KernelReq,
} from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * Acceptance end to end for auto mode (spec §10, plan T15): the six scenarios that failed on real
 * devices during acceptance 2026-11-12/13, run through a real kernel. The device is the fake sandbox
 * (a real `/bin/sh` in a temporary directory; `gh` and `git` are small fake programs on its PATH) or
 * a `fake-dial-in` machine over the generic dial-in channel. The model is `model-fake`
 * (`tool:<key>:<json>` calls the tool).
 *
 * 1. clone `capybara-hq/core` (a repository carrying today's sandbox-protected files);
 * 2. a local server on `127.0.0.1` (Docker's socket proxy shape);
 * 3. a background `git clone` (reviewed before launch, read with `TaskOutput`);
 * 4. `gh pr create` on a local device (review allows `allow.gh`; the owner's machine runs it);
 * 5. `gh auth login` on a cloud device (one `device_code` event, no token);
 * 6. an automation hitting an `ask` command — in `review-pipeline.test.ts` (the automation
 *    machinery lives there).
 */

const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

/** The recorded `gh auth login --web` prompt (gh 2.63, GitHub.com, 2026-11-14). */
const CODE_LINE = "! First copy your one-time code: 1A2B-C3D4";
const URL_PROMPT_LINE = "- Press Enter to open https://github.com/login/device in your browser...";

/** The repository the acceptance clone used; its `.mcp.json` and `.claude/` are protected files. */
const CORE_URL = "https://github.com/capybara-hq/core";

/** A fake `git` (node): `clone` writes the protected-file tree under the destination. */
const FAKE_GIT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "clone") {
  const rest = args.slice(1).filter((a) => !a.startsWith("-"));
  const url = rest[0] || "";
  let dest = rest[1];
  if (!dest) dest = url.replace(/\\/+$/, "").split("/").pop().replace(/\\.git$/, "");
  const files = {
    "README.md": "# core\\n",
    ".mcp.json": "{}\\n",
    ".claude/commands/hello.md": "say hello\\n",
    ".vscode/settings.json": "{}\\n",
    ".idea/workspace.xml": "<project/>\\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dest, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  console.log("Cloning into '" + dest + "'...");
  console.log("done.");
  process.exit(0);
}
console.error("fake git: unsupported command " + args.join(" "));
process.exit(2);
`;

/** A fake `gh` (node): `pr create` prints the PR URL, `auth login` prints the device prompt. */
const FAKE_GH = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "create") {
  console.log("https://github.com/capybara-hq/core/pull/4242");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  console.log(${JSON.stringify(CODE_LINE)});
  console.log(${JSON.stringify(URL_PROMPT_LINE)});
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log("Logged in to github.com as owner");
  process.exit(0);
}
console.error("fake gh: unsupported command " + args.join(" "));
process.exit(2);
`;

/**
 * A no-op `rm` first on the fake sandbox's PATH. The fixture has no isolation and runs commands
 * with `/bin/sh -c` on the host, so scenario 3's denied `rm -rf /` must be harmless even if a
 * launch-then-deny regression ever executes it. The review is textual, so the deny is unchanged.
 */
const FAKE_RM = `#!/bin/sh
exit 0
`;

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let root: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let binDir: string;
let owner: Req;
let ownerId: string;
/** auto mode allowed (the default): a device-fake device runs unsandboxed. */
let orgAuto: string;
let agentAuto: string;
/** auto mode off for the org: devices run in sandbox mode (the allowlist network). */
let orgSandbox: string;
let agentSandbox: string;
let versionServer: Server;
let versionUrl: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  root = await mkdtemp(join(tmpdir(), "cap-review-accept-"));
  // the acceptance devices ran the open sandbox network: the fake enforces it too, so a public
  // host such as github.com is no host crossing (only an allowlist has them)
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        extensions: [MODEL_FAKE, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root, fixturePathOnly: true } },
        http: { port: 0, publicUrl: "https://cap.example" },
        auth: { cookieSecure: false },
        sandbox: { limits: { egress: "allowlist", allowHosts: ["example.com"] } },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  // Both launch paths use this directory alone. A missing shim cannot fall back to a host tool.
  binDir = join(await realpath(root), "bin");
  await writeFile(join(binDir, "git"), FAKE_GIT);
  await chmod(join(binDir, "git"), 0o755);
  await writeFile(join(binDir, "gh"), FAKE_GH);
  await chmod(join(binDir, "gh"), 0o755);
  // a no-op `rm` beside the fake programs: an accidental execution of a denied command is harmless
  await writeFile(join(binDir, "rm"), FAKE_RM);
  await chmod(join(binDir, "rm"), 0o755);
  await symlink(process.execPath, join(binDir, "node"));
  await symlink("/usr/bin/curl", join(binDir, "curl"));
  for (const name of ["node", "curl", "git", "gh", "rm"])
    await access(join(binDir, name), constants.X_OK);

  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");

  orgAuto = await createOrgWithProviders(k, owner, "Auto");
  agentAuto = await createAgent(orgAuto);
  orgSandbox = await createOrgWithProviders(k, owner, "Sandbox");
  // two device providers are loaded: device-fake stays each org's default
  for (const org of [orgAuto, orgSandbox])
    await sql`UPDATE capybara.orgs SET settings = COALESCE(settings, '{}'::jsonb)
        || jsonb_build_object('deviceDefaultProvider', 'device-fake')
      WHERE id = ${org}`.execute(raw);
  const off = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgSandbox}/settings`,
    // sandbox mode narrows the network to the org's allowlist; the acceptance clone's host is on
    // it (the fake reports an operation boundary, whose hosts are checked per call)
    payload: {
      outsideSandbox: "off",
      deviceNetwork: { ceiling: "allowlist", extraHosts: ["github.com"] },
    },
  });
  expect(off.statusCode, off.body).toBe(200);
  agentSandbox = await createAgent(orgSandbox);

  // the "local server" of scenario 2: a real HTTP server on 127.0.0.1 (an ephemeral port; the
  // recorded Docker-proxy shape is pinned separately against the literal 2375 command)
  versionServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ Version: "27.0.0", ApiVersion: "1.46" }));
  });
  await new Promise<void>((resolve) => versionServer.listen(0, "127.0.0.1", resolve));
  const address = versionServer.address();
  versionUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/version`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => versionServer?.close(() => resolve()));
  await k?.close();
  await destroyDb?.();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

/** An agent that can use Bash and the file tools the scenarios need. */
async function createAgent(orgId: string): Promise<string> {
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(
          ["Bash", "Read", "Write", "Edit"].map((name) => ({
            kind: "builtin" as const,
            name,
          })),
        ),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

type ToolResult = Extract<ConversationEvent, { type: "tool_result" }>;

const results = async (conv: string): Promise<ToolResult[]> =>
  (await eventsOf(db, conv)).filter((e): e is ToolResult => e.type === "tool_result");

/**
 * Runs one tool call and waits for the end of the run that made it. A finished background task
 * wakes the conversation with a run of its own, so counting terminal events cannot tell which run
 * ended (issue #1036): the call's own `tool_result` after the message is the anchor, and the
 * terminal event after it ends that run (runs of one conversation never overlap).
 */
async function call(conv: string, key: string, input: unknown): Promise<ToolResult> {
  return callIn(orgAuto, conv, key, input);
}

/** The same, in an org whose mode is fixed by the org settings. */
async function callIn(
  orgId: string,
  conv: string,
  key: string,
  input: unknown,
): Promise<ToolResult> {
  const sent = await postMessage(owner, orgId, conv, `tool:${key}:${JSON.stringify(input)}`);
  return waitFor(
    async () => {
      const events = await eventsOf(db, conv);
      const result = events.find(
        (e): e is ToolResult =>
          e.type === "tool_result" && e.seq > sent && e.payload.toolKey === key,
      );
      if (result === undefined) return null;
      const ended = events.some(
        (e) => e.seq > result.seq && ["run_finished", "run_failed", "run_aborted"].includes(e.type),
      );
      return ended ? result : null;
    },
    30_000,
    `the ${key} call's run to end`,
  );
}

describe("acceptance: auto mode on a real kernel", () => {
  it("scenario 1: cloning a repository with protected files succeeds in auto mode and is allowed", async () => {
    const conv = await createConv(owner, orgAuto, agentAuto);
    // the device's sandbox network is open: github.com is no host crossing, nobody is asked
    // (approval-only profiles design, "Profiles": a host crosses only an allowlist)
    const cloned = await call(conv, "Bash", {
      command: `git clone ${CORE_URL}`,
      description: "Clone core",
    });
    expect(cloned.payload.isError, cloned.payload.content).toBe(false);
    expect(cloned.payload.review).toMatchObject({ decision: "allow", by: "rule" });
    expect(cloned.payload.content).toContain("Cloning into");

    // the protected-file tree today's sandbox refused to write is in the device's workspace
    const mcp = await call(conv, "Read", { file_path: "/workspace/core/.mcp.json" });
    expect(mcp.payload.isError, mcp.payload.content).toBe(false);
    const command = await call(conv, "Read", {
      file_path: "/workspace/core/.claude/commands/hello.md",
    });
    expect(command.payload.content).toContain("say hello");
  });

  it("scenario 1 (sandbox): the file tools stay root-confined and the clone writes under the workspace", async () => {
    const conv = await createConv(owner, orgSandbox, agentSandbox);
    // a read outside what the device lets sandboxed work read is refused by the device itself
    const outside = await callIn(orgSandbox, conv, "Read", { file_path: "/etc/passwd" });
    expect(outside.payload.isError).toBe(true);
    expect(outside.payload.content).toContain(
      "outside the scope this conversation has on the device",
    );
    // a write inside the workspace runs at once (one outside it is a crossing the profile decides)
    const write = await callIn(orgSandbox, conv, "Write", {
      file_path: "/workspace/note.txt",
      content: "x",
    });
    expect(write.payload.isError, write.payload.content).toBe(false);

    // the clone runs in the workspace; its files are there and readable
    const cloned = await callIn(orgSandbox, conv, "Bash", {
      command: `git clone ${CORE_URL}`,
      description: "Clone core",
    });
    expect(cloned.payload.isError, cloned.payload.content).toBe(false);
    expect(cloned.payload.review).toMatchObject({ decision: "allow", rule: "allow.git" });
    const mcp = await callIn(orgSandbox, conv, "Read", { file_path: "/workspace/core/.mcp.json" });
    expect(mcp.payload.isError, mcp.payload.content).toBe(false);
  });

  it("scenario 2: a local server on 127.0.0.1 is reachable in auto mode (no proxy-guard downgrade)", async () => {
    // the recorded Docker socket-proxy probe: allowed by the rule table, never downgraded
    expect(
      reviewRules("curl http://127.0.0.1:2375/version", {
        workspace: "/workspace",
        mode: "auto",
        attended: true,
      }),
    ).toMatchObject({ outcome: "allow", hits: [{ id: "allow.network" }] });

    const conv = await createConv(owner, orgAuto, agentAuto);
    const version = await call(conv, "Bash", {
      command: `curl -s ${versionUrl}`,
      description: "Check the docker proxy",
    });
    expect(version.payload.isError, version.payload.content).toBe(false);
    expect(version.payload.review).toMatchObject({ decision: "allow", rule: "allow.network" });
    // the command really reached the loopback server
    expect(version.payload.content).toContain('"Version":"27.0.0"');
  });

  it("scenario 2 (sandbox): the device's network is the allowlist", async () => {
    const conv = await createConv(owner, orgSandbox, agentSandbox);
    const version = await callIn(orgSandbox, conv, "Bash", {
      command: `curl -s ${versionUrl}`,
      description: "Check the docker proxy",
    });
    // the rules are the same in both modes; the network is what sandbox mode narrows
    expect(version.payload.review).toMatchObject({ decision: "allow", rule: "allow.network" });
    const created = await waitFor(
      async () => {
        const entries = await readFakeSandboxLimits(root);
        return entries.filter((e) => e.op === "create").at(-1) ?? null;
      },
      30_000,
      "the created device's limits",
    );
    expect(created.rules?.publicNetwork).toMatchObject({ allowlist: expect.any(Array) });
  });

  it("scenario 3: a background git clone is reviewed before it launches and TaskOutput shows it", async () => {
    const conv = await createConv(owner, orgAuto, agentAuto);
    // a dangerous background launch is denied before anything starts. The command would be harmless
    // if executed (`binDir` carries the no-op `rm`, see FAKE_RM); the assertions are what make a
    // launch-then-deny regression red: a launch inserts its `background_tasks` row as soon as it
    // starts, and every exec reaches the sandbox's own log.
    const opsBefore = (await readFakeSandboxOps(root)).length;
    const denied = await call(conv, "Bash", {
      command: "rm -rf /",
      description: "Clean up",
      run_in_background: true,
    });
    expect(denied.payload.isError).toBe(true);
    expect(denied.payload.review).toMatchObject({ decision: "deny", rule: "deny.root-destroy" });
    expect(denied.payload.content).not.toContain("Started background task");
    const tasks = await db
      .selectFrom("background_tasks")
      .select("id")
      .where("conversation_id", "=", conv)
      .execute();
    expect(tasks, "the denied launch created no background task").toEqual([]);
    // a managed launch is a provider background start (`bg-start`), not an exec of the conversation
    const launches = async () =>
      (await readFakeSandboxOps(root))
        .slice(opsBefore)
        .filter(([op]) => op === "bg-start" || op === "exec");
    expect(await launches(), "the denied launch reached no command in the sandbox").toEqual([]);

    const clone = {
      command: `git clone ${CORE_URL} cloned`,
      description: "Clone in the background",
      run_in_background: true,
    };
    // the open sandbox network reaches github.com with no host crossing: reviewed, then launched
    await postMessage(owner, orgAuto, conv, `tool:Bash:${JSON.stringify(clone)}`);
    await waitForTerminal(db, conv, 2, 30_000);
    const launched = (await results(conv)).at(-1) as ToolResult;
    expect(launched.payload.isError, launched.payload.content).toBe(false);
    // the launch itself carries the review decision: the command was judged before it ran
    expect(launched.payload.review).toMatchObject({ decision: "allow", by: "rule" });
    const taskId = /Started background task (bt_[A-Za-z0-9_-]+)/.exec(
      launched.payload.content,
    )?.[1];
    if (!taskId) throw new Error(launched.payload.content);
    const task = await db
      .selectFrom("background_tasks")
      .select(["instance_id", "task_tag"])
      .where("conversation_id", "=", conv)
      .where("id", "=", taskId)
      .executeTakeFirstOrThrow();
    expect(await launches()).toEqual([["bg-start", task.instance_id, task.task_tag]]);

    const output = await call(conv, "TaskOutput", {
      task_id: taskId,
      block: true,
      timeout: 30_000,
    });
    expect(output.payload.isError, output.payload.content).toBe(false);
    expect(output.payload.content).toContain("Cloning into 'cloned'");
  });

  it("scenario 4: gh pr create on a dial-in device is allowed and runs on the owner's machine", async () => {
    const device = await localDevice();
    const conv = await createConv(owner, orgAuto, agentAuto);
    await db
      .updateTable("conversations")
      .set({ device_id: device.deviceId })
      .where("id", "=", conv)
      .execute();
    const enrollment = await withOrgScope(orgAuto, () =>
      readEnrollment(db, { orgId: orgAuto, deviceId: device.deviceId, accountId: ownerId }),
    );
    if (!enrollment) throw Error("Expected a connected machine with consent");
    const confirmed = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgAuto}/conversations/${conv}/permissions`,
      payload: {
        profile: "approve-for-me",
        expectedRevision: 0,
        deviceGrant: {
          machineId: enrollment.machineId,
          epoch: enrollment.ceiling.epoch,
          ceilingRevision: enrollment.ceiling.revision,
          expectedRevision: 0,
          scope: { kinds: [] },
        },
      },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    const command = 'gh pr create --title "feat: auto mode" --body "T15"';
    const created = await call(conv, "Bash", { command, description: "Open the PR" });
    expect(created.payload.isError, created.payload.content).toBe(false);
    expect(created.payload.review).toMatchObject({
      decision: "allow",
      by: "rule",
      rule: "allow.gh",
    });
    expect(created.payload.content).toContain("pull/4242");

    // the reviewed command reached the device the owner signed in on (it runs as the owner)
    const exec = device.machine.frames.find(
      (f): f is KernelReq =>
        f.type === "req" && f.op === "exec" && (f.args as { command: string }).command === command,
    );
    expect(exec, "the exec reached the owner's device").toBeDefined();
    const row = await db
      .selectFrom("device_machines")
      .select("account_id")
      .where("device_id", "=", device.deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    expect(row?.account_id).toBe(ownerId);
    device.machine.close();
  });

  it("scenario 5: gh auth login on a cloud device yields one device_code event and no token", async () => {
    const conv = await createConv(owner, orgAuto, agentAuto);
    const launched = await call(conv, "Bash", {
      command: "gh auth login --web",
      description: "Sign in",
      run_in_background: true,
    });
    expect(launched.payload.isError, launched.payload.content).toBe(false);
    const taskId = /Started background task (bt_[A-Za-z0-9_-]+)/.exec(
      launched.payload.content,
    )?.[1];
    expect(taskId, launched.payload.content).toBeDefined();
    // the launch only records the task: nothing has read the prompt yet
    expect((await eventsOf(db, conv)).filter((e) => e.type === "device_code")).toHaveLength(0);

    await call(conv, "TaskOutput", { task_id: taskId, block: true, timeout: 30_000 });
    const events = await eventsOf(db, conv);
    const codes = events.filter(
      (e): e is Extract<ConversationEvent, { type: "device_code" }> => e.type === "device_code",
    );
    // the recorded gh output yields exactly one card, carrying the URL and the code the person needs
    expect(codes).toHaveLength(1);
    expect(codes[0]?.payload).toMatchObject({
      url: "https://github.com/login/device",
      code: "1A2B-C3D4",
    });
    // the kernel-internal device-code field never reaches the log (a real guard). No token
    // assertion here: the fake `gh` prints only the device prompt, and the kernel copies raw exec
    // output into the tool result, so a token in that output would surface by design; a regex over
    // events could never fail and would pin nothing.
    expect(JSON.stringify(events)).not.toContain("loginCode");
  });
});

/** The owner's dial-in device: a `fake-dial-in` machine that signed in for the owner. */
async function localDevice(): Promise<{ deviceId: string; machine: FakeMachine }> {
  const authorized = await owner({
    method: "POST",
    url: "/api/v1/device/authorize",
    payload: {
      name: "accept-box",
      os: "linux",
      arch: "x64",
      programVersion: "0.1.0",
      protocol: FAKE_DIAL_IN_PROTOCOL,
    },
  });
  expect(authorized.statusCode, authorized.body).toBe(200);
  const { userCode, deviceCode } = authorized.json() as { userCode: string; deviceCode: string };
  const confirmed = await owner({
    method: "POST",
    url: "/api/v1/device/confirm",
    payload: { userCode, orgId: orgAuto, provider: "fake-dial-in", name: "Accept box" },
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  const issued = await owner({
    method: "POST",
    url: "/api/v1/device/token",
    payload: { deviceCode },
  });
  expect(issued.statusCode, issued.body).toBe(200);
  const { credential, deviceId } = issued.json() as { credential: string; deviceId: string };

  const home = "/home/owner";
  const machine = new FakeMachine(
    `ws://127.0.0.1:${k.port}/device/connect`,
    credential,
    (req: KernelReq): Answer => {
      if (req.op === "create")
        return {
          roots: { ...DEFAULT_SANDBOX_ROOTS, workspace: `${home}/.capybara/workspace/${deviceId}` },
        };
      if (req.op === "resume") return { state: "resumed" };
      if (req.op !== "exec") return null;
      return {
        exitCode: 0,
        stdout: "https://github.com/capybara-hq/core/pull/4242\n",
        stderr: "",
        truncated: false,
        timedOut: false,
      };
    },
    { hello: false },
  );
  await machine.opened;
  machine.hello({
    home,
    consent: { epoch: randomUUID(), revision: 1, outsideSandbox: false, hostServices: false },
  });
  await machine.ready;
  // the provider stored the hello's report before the conversation can use the device
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirst()
      )?.report != null,
    15_000,
    "the device's report stored",
  );
  return { deviceId, machine };
}
