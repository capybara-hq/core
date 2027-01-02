import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SANDBOX_ROOTS, type OperationRules } from "@capybara-hq/plugin-sdk";
import {
  createDualReplicaHarness,
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  type Harness,
} from "@capybara-hq/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { privateRememberedNote } from "../../src/tools/network-asks.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { enableExtensions, eventsOf, PW, waitFor } from "../helpers/runs.js";

/**
 * The private-host ask across replicas (device model simplification design §6.2; network
 * ask-to-allow spec §10.3): the command runs on a worker against a device held by replica 0's
 * gateway, the run parks, and the owner's "Allow on this device" sent to both replicas at once is
 * taken once (one decision, one remembered host, one resume); the command is never run again,
 * and the next command, on whichever replica, carries the host in its rules.
 */

const HOME = "/home/me";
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
  epoch: string;
  /** The exec bodies the machine got, with the private hosts their rules carried. */
  execs: { command: string; rules: OperationRules }[];
  machine: FakeDialInMachine;
}

/** Two replicas, the owner signed in, a `fake-dial-in` device whose machine knows {@link DB} as private. */
async function scene(): Promise<Scene> {
  const bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  cleanups.push(() => bootstrap.cleanup());
  const extensionsDir = await mkdtemp(join(tmpdir(), "cap-private-host-dual-"));
  cleanups.push(() => rm(extensionsDir, { recursive: true, force: true }));
  h = await createDualReplicaHarness({
    extensions: [MODEL_FAKE],
    bootstrap: { dir: bootstrap.dir, manifest: bootstrap.manifest },
    roles: [
      ["api", "worker", "gateway"],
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
  const epoch = randomUUID();
  const machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${harness.replicas[0].port}/device/connect`,
    credential,
    hello: {
      revision: "r1",
      home: HOME,
      consent: { epoch, revision: 1, outsideSandbox: false, hostServices: false },
    },
  });
  cleanups.push(() => machine.close());
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirstOrThrow()
      ).report != null,
    15_000,
    "device report stored",
  );
  const execs: Scene["execs"] = [];
  machine.onRequest((body) => {
    const { op, args } = body as { op: string; args: Scene["execs"][number] };
    if (op === "create")
      return {
        roots: { ...DEFAULT_SANDBOX_ROOTS, workspace: `${HOME}/.capybara/workspace/${deviceId}` },
      };
    if (op === "resume") return { state: "resumed" };
    if (op !== "exec") return null;
    execs.push(args);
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
  const conv = await call(0, "POST", `/api/v1/orgs/${orgId}/conversations`, { agentId });
  const conversationId = (conv.json.conversation as { id: string }).id;
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId, permission_profile: "request-approval" })
    .where("id", "=", conversationId)
    .execute();
  return {
    db,
    orgId,
    deviceId,
    conversationId,
    call,
    execs,
    machine,
    accountId: account.id,
    epoch,
  };
}

const curl = { name: "Bash", input: { command: `curl ${DB}`, description: "Fetch" } };

const digest = createHash("sha256").update(curl.input.command).digest("hex");

/** The conversation's pending network ask, once its run waits. */
async function pendingAsk(s: Scene): Promise<{ id: string }> {
  const ask = await waitFor(
    async () =>
      s.db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", s.conversationId)
        .where("kind", "=", "network")
        .where("status", "=", "pending")
        .executeTakeFirst(),
    30_000,
    "the network ask",
  );
  await waitFor(
    async () =>
      (
        await s.db
          .selectFrom("runs")
          .select("status")
          .where("conversation_id", "=", s.conversationId)
          .executeTakeFirst()
      )?.status === "waiting",
    15_000,
    "run waiting",
  );
  return ask;
}

async function finished(s: Scene): Promise<ConversationEvent[]> {
  return waitFor(
    async () => {
      const e = await eventsOf(s.db, s.conversationId);
      return e.some((x) => x.type === "run_finished" || x.type === "run_failed") ? e : null;
    },
    60_000,
    "run finished",
  );
}

describe("private-host ask (dual replica)", () => {
  it("asked on one replica, allowed on both at once: one decision, one remembered host, one resume, one exec", async () => {
    const s = await scene();
    const posted = await s.call(
      0,
      "POST",
      `/api/v1/orgs/${s.orgId}/conversations/${s.conversationId}/messages`,
      { text: `tool:Bash:${JSON.stringify(curl.input)}` },
    );
    expect(posted.status).toBe(202);
    const ask = await pendingAsk(s);
    const decision = { decision: "approve", digest, scope: "always" };
    const url = `/api/v1/orgs/${s.orgId}/approvals/${ask.id}/decision`;
    const both = await Promise.all([
      s.call(0, "POST", url, decision),
      s.call(1, "POST", url, decision),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const evs = await finished(s);
    const count = (type: ConversationEvent["type"]) => evs.filter((e) => e.type === type).length;
    expect(count("tool_result")).toBe(1);
    expect(count("approval_decided")).toBe(1);
    expect(count("run_finished")).toBe(1);
    expect(count("network_blocked")).toBe(1);
    const result = evs.find((e) => e.type === "tool_result");
    expect(result?.type === "tool_result" && result.payload.content).toContain(
      privateRememberedNote([DB]),
    );
    const rows = await s.db
      .selectFrom("device_private_hosts")
      .select(["host", "revoked_at", "approval_id", "granted_by"])
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(rows).toEqual([
      { host: DB, revoked_at: null, approval_id: ask.id, granted_by: s.accountId },
    ]);
    const approval = await s.db
      .selectFrom("approvals")
      .select(["detail", "decided_by"])
      .where("id", "=", ask.id)
      .executeTakeFirstOrThrow();
    expect(approval).toMatchObject({
      decided_by: s.accountId,
      detail: { epoch: s.epoch, ceilingRevision: 1, sessionConfirmed: true },
    });
    const audits = await s.db
      .selectFrom("audit_events")
      .select("action")
      .where("target", "=", s.deviceId)
      .where("action", "in", ["device.network_allowed", "device.private_host_granted"])
      .orderBy("id")
      .execute();
    expect(audits.map((x) => x.action).sort()).toEqual([
      "device.network_allowed",
      "device.private_host_granted",
    ]);
    expect(s.execs.filter((x) => x.command.startsWith("curl"))).toHaveLength(1);
  });

  it("settles an approval racing denial once and remembers only a winning approval", async () => {
    const s = await scene();
    const base = `/api/v1/orgs/${s.orgId}`;
    expect(
      (
        await s.call(0, "POST", `${base}/conversations/${s.conversationId}/messages`, {
          text: `tool:Bash:${JSON.stringify(curl.input)}`,
        })
      ).status,
    ).toBe(202);
    const ask = await pendingAsk(s);
    const url = `${base}/approvals/${ask.id}/decision`;
    const both = await Promise.all([
      s.call(0, "POST", url, { decision: "approve", scope: "always", digest }),
      s.call(1, "POST", url, { decision: "deny" }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const evs = await finished(s);
    for (const type of ["approval_decided", "tool_result", "run_finished"]) {
      expect(evs.filter((e) => e.type === type)).toHaveLength(1);
    }
    const hosts = await s.db
      .selectFrom("device_private_hosts")
      .select("host")
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(hosts).toEqual(both[0].status === 200 ? [{ host: DB }] : []);
    expect(s.execs.filter((x) => x.command.startsWith("curl"))).toHaveLength(1);
  });

  it("a host allowed on replica B reaches the next command run through replica A", async () => {
    const s = await scene();
    const posted = await s.call(
      1,
      "POST",
      `/api/v1/orgs/${s.orgId}/conversations/${s.conversationId}/messages`,
      { text: `tools:${JSON.stringify([curl, curl])}` },
    );
    expect(posted.status).toBe(202);
    const ask = await pendingAsk(s);
    const decided = await s.call(
      1,
      "POST",
      `/api/v1/orgs/${s.orgId}/approvals/${ask.id}/decision`,
      {
        decision: "approve",
        digest,
        scope: "always",
      },
    );
    expect(decided.status, JSON.stringify(decided.json)).toBe(200);
    const evs = await finished(s);
    const results = evs.flatMap((e) => (e.type === "tool_result" ? [e.payload.content] : []));
    expect(results).toHaveLength(2);
    expect(results[1]).toContain("fetched");
    const curls = s.execs.filter((x) => x.command.startsWith("curl"));
    expect(curls).toHaveLength(2);
    expect(curls[1]?.rules.privateHosts).toContain(DB);
    // the reached host is audited once for that command's operation
    const accessed = await s.db
      .selectFrom("audit_events")
      .select("detail")
      .where("target", "=", s.deviceId)
      .where("action", "=", "device.private_host_accessed")
      .execute();
    expect(accessed).toHaveLength(1);
    expect(accessed[0]?.detail).toMatchObject({ host: DB, conversationId: s.conversationId });
  });
});
