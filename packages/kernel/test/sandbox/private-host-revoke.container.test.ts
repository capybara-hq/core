import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDualReplicaHarness,
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  type Harness,
} from "@capybara-hq/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { approvalSigningRequests, pinTestDeviceKey } from "../helpers/device-signing.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { enableExtensions, eventsOf, PW, waitFor } from "../helpers/runs.js";

/**
 * Revoking a remembered private host across replicas (device model simplification design §6.2
 * "Remembered private hosts"): replica A (api + gateway, holding the machine) takes the owner's
 * revoke, whose transaction bumps the device epoch, revokes the device's running commands and
 * owes `device-private-host-revoke`; replica B (the only worker) delivers the job, which kills
 * those commands on the machine by their exec tags; a new admission no longer carries the host.
 */

const DB = "db.corp:5432";
/** The tags the machine was asked to kill, and the hung commands by tag. */
const killed: string[] = [];
const hung = new Map<string, () => void>();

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
  signing: Awaited<ReturnType<typeof pinTestDeviceKey>>;
  /** The exec bodies the machine got, with the private hosts their rules carried. */
  execs: { command: string; scope?: { tag?: string; rules?: { privateHosts?: string[] } } }[];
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
  const machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${harness.replicas[0].port}/device/connect`,
    credential,
    hello: { revision: "r1", outsideSandbox: false, openPublic: true },
  });
  cleanups.push(() => machine.close());
  const signing = await pinTestDeviceKey(db, {
    orgId,
    deviceId,
    accountId: account.id,
    origin: "https://cap.example",
  });

  const execs: Scene["execs"] = [];
  machine.onRequest((body) => {
    const { op, args } = body as { op: string; args: Scene["execs"][number] & { tags?: string[] } };
    if (op === "resume") return "resumed";
    if (op === "revokeOperation") return {};
    if (op === "killTagged") {
      killed.push(...(args.tags ?? []));
      for (const tag of args.tags ?? []) hung.get(tag)?.();
      return {};
    }
    if (op !== "exec") return null;
    execs.push(args);
    if (args.command.startsWith("sleep")) {
      // a long command: it ends only when the kernel kills its tag
      const tag = args.scope?.tag ?? "";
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
    const allowed = (args.scope?.rules?.privateHosts ?? []).includes(DB);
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
    .set({ device_id: deviceId, permission_profile: "request-approval" })
    .where("id", "=", conversationId)
    .execute();
  return { db, orgId, deviceId, conversationId, call, execs, machine, signing };
}

const post = (s: Scene, conv: string, input: Record<string, unknown>, replica = 0) =>
  s.call(replica, "POST", `/api/v1/orgs/${s.orgId}/conversations/${conv}/messages`, {
    text: `tool:Bash:${JSON.stringify(input)}`,
  });

const pendingAsk = (s: Scene, conv: string) =>
  waitFor(
    async () =>
      s.db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", conv)
        .where("kind", "=", "network")
        .where("status", "=", "pending")
        .executeTakeFirst(),
    30_000,
    "a pending network ask",
  );

const terminals = (s: Scene, conv: string, n: number) =>
  waitFor(
    async () => {
      const e = await eventsOf(s.db, conv);
      const t = e.filter((x) => ["run_finished", "run_failed", "run_aborted"].includes(x.type));
      return t.length >= n ? e : null;
    },
    60_000,
    `${n} finished run(s)`,
  );

describe("private host revoke (dual replica)", () => {
  it("revoke on replica A kills running commands through replica B's job and new admissions see it at once", async () => {
    const s = await scene();
    const conv = s.conversationId;
    // the owner allows DB on the device from a conversation
    expect((await post(s, conv, { command: `curl ${DB}`, description: "Fetch" })).status).toBe(202);
    const ask = await pendingAsk(s, conv);
    const detail = await s.db
      .selectFrom("approvals")
      .select("detail")
      .where("id", "=", ask.id)
      .executeTakeFirstOrThrow();
    for (const request of approvalSigningRequests(detail.detail)) {
      const asserted = await s.call(
        0,
        "POST",
        `/api/v1/orgs/${s.orgId}/signing-requests/${request.id}/assertion`,
        await s.signing.sign(request.statement),
      );
      expect(asserted.status, JSON.stringify(asserted.json)).toBe(204);
    }
    const decided = await s.call(
      1,
      "POST",
      `/api/v1/orgs/${s.orgId}/approvals/${ask.id}/decision`,
      {
        decision: "approve",
        scope: "always",
      },
    );
    expect(decided.status, JSON.stringify(decided.json)).toBe(200);
    await terminals(s, conv, 1);
    const [host] = await s.db
      .selectFrom("device_private_hosts")
      .select(["id", "host"])
      .where("device_id", "=", s.deviceId)
      .where("revoked_at", "is", null)
      .execute();
    expect(host?.host).toBe(DB);

    // a long command runs on the device
    expect((await post(s, conv, { command: "sleep 600", description: "Wait" })).status).toBe(202);
    const sleeping = await waitFor(
      async () => s.execs.find((x) => x.command.startsWith("sleep")) ?? null,
      30_000,
      "the long command on the machine",
    );
    const tag = sleeping.scope?.tag;
    expect(tag).toBeTruthy();

    // revoked through replica A: the row, the audit, the command's intent revoked at once
    const revoked = await s.call(
      0,
      "DELETE",
      `/api/v1/orgs/${s.orgId}/devices/${s.deviceId}/private-hosts/${host?.id}`,
    );
    expect(revoked.status, JSON.stringify(revoked.json)).toBe(204);
    const row = await s.db
      .selectFrom("device_private_hosts")
      .select("revoked_at")
      .where("id", "=", host?.id as string)
      .executeTakeFirstOrThrow();
    expect(row.revoked_at).not.toBeNull();
    const intent = await s.db
      .selectFrom("sandbox_operation_intents")
      .select("state")
      .where("operation_id", "=", tag as string)
      .executeTakeFirstOrThrow();
    expect(intent.state).toBe("revoked");
    const audits = await s.db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "device.private_host_revoked")
      .where("target", "=", s.deviceId)
      .execute();
    expect(audits).toMatchObject([{ detail: { host: DB, killed: 1 } }]);

    // replica B (the only worker) delivers the owed job: the machine kills the command's tag
    await waitFor(async () => killed.includes(tag as string), 30_000, "the tag killed");
    // the acknowledgement is stored: the kill is owed no more
    await waitFor(
      async () =>
        (
          await s.db
            .selectFrom("device_private_hosts")
            .select("kill_acked_at")
            .where("id", "=", host?.id as string)
            .executeTakeFirstOrThrow()
        ).kill_acked_at !== null,
      30_000,
      "the kill acknowledged",
    );
    await terminals(s, conv, 2);

    // a new admission no longer carries the host: the next command, posted through replica B,
    // asks again
    expect((await post(s, conv, { command: `curl ${DB}`, description: "Fetch" }, 1)).status).toBe(
      202,
    );
    await pendingAsk(s, conv);
    const last = s.execs.filter((x) => x.command.startsWith("curl")).at(-1);
    expect(last?.scope?.rules?.privateHosts ?? []).not.toContain(DB);
  });
});
