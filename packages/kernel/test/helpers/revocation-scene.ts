import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SANDBOX_ROOTS, type ExecRequest } from "@capybara-hq/plugin-sdk";
import {
  createDualReplicaHarness,
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  type Harness,
} from "@capybara-hq/testing";
import { afterEach, expect } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { type ExpectedEnrollment, readEnrollment } from "../../src/devices/owner-consent.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { enableExtensions, PW, waitFor } from "../helpers/runs.js";

const DB = "db.corp:5432";
let h: Harness | undefined;
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await h?.stop();
  h = undefined;
});

type Json = Record<string, unknown>;

interface Scene {
  db: KernelSchemaDb;
  orgId: string;
  deviceId: string;
  conversationId: string;
  call: (
    index: number,
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<{
    status: number;
    json: Json;
  }>;
  accountId: string;
  enrollment: ExpectedEnrollment;
  newConversation: () => Promise<string>;
  execs: ExecRequest[];
  killed: string[];
  machine: FakeDialInMachine;
}

/** Two replicas, the owner signed in, a `fake-dial-in` device whose machine knows {@link DB} as private. */
async function scene(): Promise<Scene> {
  const bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  cleanups.push(() => bootstrap.cleanup());
  const extensionsDir = await mkdtemp(join(tmpdir(), "cap-private-host-revoke-"));
  cleanups.push(() => rm(extensionsDir, { recursive: true, force: true }));
  h = await createDualReplicaHarness({
    extensions: [MODEL_FAKE],
    bootstrap: { dir: bootstrap.dir, manifest: bootstrap.manifest },
    roles: [
      ["api", "gateway"],
      ["api", "worker"],
    ],
    config: {
      auth: { cookieSecure: false },
      extensionHost: { dir: extensionsDir },
      http: { publicUrl: "https://cap.example" },
      devices: { dialIn: { reconnectGraceSeconds: 5, leaseTtlMs: 6000 } },
    },
  });
  const harness = h;
  const raw = createDb(harness.dbUrl, 2);
  cleanups.push(() => raw.destroy());
  const db = kernelDb(raw);
  let cookie = "";
  const call = async (index: number, method: string, path: string, body?: unknown) => {
    const res = await harness.requestTo(index, path, {
      method,
      headers: {
        "x-capybara-csrf": "1",
        ...(cookie !== "" && { cookie }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (path === "/api/v1/auth/login") {
      cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    }
    return { status: res.status, json: (text === "" ? {} : JSON.parse(text)) as Json };
  };
  const account = await accountsFor(db).createLocal({
    login: "owner",
    password: PW,
    displayName: "O",
  });
  expect(
    (await call(0, "POST", "/api/v1/auth/login", { login: "owner", password: PW })).status,
  ).toBe(200);
  const org = await call(0, "POST", "/api/v1/orgs", { name: "Acme" });
  const orgId = (org.json.org as { id: string }).id;
  await enableExtensions(raw, orgId, "model-fake", "fake-dial-in");
  const a = await call(0, "POST", "/api/v1/device/authorize", {
    name: "box",
    os: "linux",
    arch: "x64",
    programVersion: "0.1.0",
    protocol: FAKE_DIAL_IN_PROTOCOL,
  });
  const confirmed = await call(0, "POST", "/api/v1/device/confirm", {
    userCode: a.json.userCode,
    orgId,
    name: "Box",
    provider: "fake-dial-in",
  });
  expect(confirmed.status, JSON.stringify(confirmed.json)).toBeLessThan(300);
  const t = await call(0, "POST", "/api/v1/device/token", { deviceCode: a.json.deviceCode });
  expect(t.status, JSON.stringify(t.json)).toBe(200);
  const { credential, deviceId } = t.json as { credential: string; deviceId: string };

  // the machine refuses DB unless the operation's rules carry it, and reports it either way
  const consent = { epoch: randomUUID(), revision: 1, outsideSandbox: true, hostServices: false };
  const machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${harness.replicas[0].port}/device/connect`,
    credential,
    hello: { revision: "r1", home: "/home/me", consent },
  });
  cleanups.push(() => machine.close());
  const current = await readEnrollment(db, { orgId, deviceId, accountId: account.id });
  if (!current) throw new Error("The gateway did not record the machine consent");
  expect(current.ceiling).toEqual(consent);
  const enrollment = {
    machineId: current.machineId,
    epoch: consent.epoch,
    ceilingRevision: consent.revision,
  };
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirstOrThrow()
      ).report != null,
    15000,
    "device report",
  );
  const killed: string[] = [];
  const hung = new Map<string, () => void>();
  const execs: Scene["execs"] = [];
  machine.onRequest((body) => {
    const { op, args } = body as
      | { op: "exec"; args: ExecRequest }
      | { op: "kill"; args: { tags: string[] } }
      | { op: "resume" | "create" | "createFileSystem"; args: unknown };
    if (op === "create")
      return {
        roots: { ...DEFAULT_SANDBOX_ROOTS, workspace: `/home/me/.capybara/workspace/${deviceId}` },
      };
    if (op === "resume") return { state: "resumed" };
    if (op === "kill") {
      const stopped = args.tags;
      const running = stopped.filter((tag) => hung.has(tag));
      for (const tag of running) {
        hung.get(tag)?.();
        hung.delete(tag);
        killed.push(tag);
      }
      return { killed: running, stopped };
    }
    if (op !== "exec") return null;
    execs.push(args);
    if (args.command === "echo ready")
      return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
    if (args.command.startsWith("sleep")) {
      // a long command: it ends only when the kernel kills its tag
      const tag = args.tag;
      return new Promise((resolve) =>
        hung.set(tag, () =>
          resolve({
            exitCode: null,
            stdout: "",
            stderr: "killed\n",
            truncated: false,
            timedOut: false,
          }),
        ),
      );
    }
    const allowed = args.rules.privateHosts.includes(DB);
    return {
      exitCode: allowed ? 0 : 7,
      stdout: allowed ? "fetched\n" : "",
      stderr: allowed ? "" : "curl: (7) Failed to connect\n",
      truncated: false,
      timedOut: false,
      network: allowed ? { asks: [], privateAccess: [DB] } : { asks: [DB], privateAccess: [] },
    };
  });

  const agent = await call(0, "POST", `/api/v1/orgs/${orgId}/agents`, {
    definition: {
      name: "Coder",
      instructions: "Use the device.",
      model: { provider: "model-fake", model: "fake-1" },
      disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
    },
    visibility: "org",
  });
  expect(agent.status, JSON.stringify(agent.json)).toBe(201);
  const agentId = (agent.json.agent as { id: string }).id;
  const newConversation = async () => {
    const conv = await call(0, "POST", `/api/v1/orgs/${orgId}/conversations`, { agentId });
    expect(conv.status, JSON.stringify(conv.json)).toBe(201);
    const conversationId = (conv.json.conversation as { id: string }).id;
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: deviceId, permission_profile: "request-approval" })
      .where("id", "=", conversationId)
      .execute();
    return conversationId;
  };
  return {
    db,
    orgId,
    deviceId,
    conversationId: await newConversation(),
    newConversation,
    call,
    execs,
    machine,
    accountId: account.id,
    enrollment,
    killed,
  };
}

const post = (s: Scene, conv: string, input: Record<string, unknown>, replica = 0) =>
  s.call(replica, "POST", `/api/v1/orgs/${s.orgId}/conversations/${conv}/messages`, {
    text: `tool:Bash:${JSON.stringify(input)}`,
  });

export const pendingAsk = (s: Scene, conv: string) =>
  waitFor(
    async () =>
      s.db
        .selectFrom("approvals")
        .select(["id", "detail"])
        .where("conversation_id", "=", conv)
        .where("kind", "=", "network")
        .where("status", "=", "pending")
        .executeTakeFirst(),
    30_000,
    "a pending network ask",
  );

export async function askForHost(s: Scene, conv: string) {
  expect((await post(s, conv, { command: `curl ${DB}`, description: "Fetch" })).status).toBe(202);
  const ask = await pendingAsk(s, conv);
  expect(ask.detail).toMatchObject({ ...s.enrollment, class: "private", deviceId: s.deviceId });
  return ask.id;
}

export const approve = (s: Scene, id: string, replica = 1) =>
  s.call(replica, "POST", `/api/v1/orgs/${s.orgId}/approvals/${id}/decision`, {
    decision: "approve",
    digest: createHash("sha256").update(`curl ${DB}`).digest("hex"),
    scope: "always",
  });

export { DB, post, type Scene, scene };
