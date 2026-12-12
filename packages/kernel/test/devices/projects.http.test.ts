import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  type SandboxBrowseScope,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceAccess } from "../../src/devices/access.js";
import {
  DeviceProjectsService,
  MAX_DEVICE_PROJECTS,
} from "../../src/devices/device-projects.service.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { ApiError } from "../../src/errors.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OrgSecuritySettingsService } from "../../src/orgs/security-settings.service.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { SignedOps } from "../../src/signing/signed-ops.js";
import type { SigningRequest } from "../../src/signing/signing-requests.service.js";
import { SigningRequests } from "../../src/signing/signing-requests.service.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { pinTestDeviceKey } from "../helpers/device-signing.js";
import {
  type Answer,
  EnvelopeMachine as FakeMachine,
  type KernelReq,
} from "../helpers/dial-in-machine.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableDeviceProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * A device's projects (project root design §4.1, §4.2): `device_projects` written only by the
 * kernel, owner-only routes, every stored project listed (the provider refuses what it will not
 * serve, with a reason; the kernel hides none), the device asked
 * through its provider's owner browse (`browse`: `stat` / `list` / `scan`). A dial-in device on
 * the `fake-dial-in` provider offers projects (a machine on a real WebSocket answers each relayed
 * browse); a cloud device on `device-fake`, which has no `list` / `scan`, offers none.
 */

const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

const origin = "https://cap.example";
const projectSigners = new Map<string, Awaited<ReturnType<typeof pinTestDeviceKey>>>();
const HOME = "/home/me";

/** Directories the fake machine has; a path ending in `.txt` is a file. */
const DIRS = new Set([HOME, `${HOME}/src`, `${HOME}/src/capybara`]);

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let sandboxRoot: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let machines: DialInMachines;
let devices: DevicesService;
let projects: DeviceProjectsService;
let txHost: TransactionHost;
let ownerId: string;
let orgId: string;
let url: string;
const open: FakeMachine[] = [];

beforeAll(async () => {
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-projects-"));
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        extensions: [SANDBOX_FAKE],
        // limits fixed at the file system: a narrowed cloud device can await a files reset
        extensionConfig: { "device-fake": { root: sandboxRoot, limitsApplyAt: "fileSystem" } },
        devices: { dialIn: { reconnectGraceSeconds: 2, leaseTtlMs: 6000 } },
        http: { publicUrl: origin },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  machines = k.app.get(DialInMachines);
  devices = k.app.get(DevicesService);
  projects = k.app.get(DeviceProjectsService);
  txHost = k.app.get(TransactionHost);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrg(await session(k, "owner"));
  await enableDeviceProviders(k, orgId);
  url = `ws://127.0.0.1:${k.port}/device/connect`;
});

afterEach(() => {
  for (const m of open.splice(0)) m.close();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

const base = (deviceId: string, org: string = orgId) =>
  `/api/v1/orgs/${org}/devices/${deviceId}/projects`;
const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

/** A new member with a session, a dial-in device and a signed-in machine (not connected). */
async function owned() {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Name ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  const d = await withOrgScope(orgId, () =>
    txHost.run(async () => {
      const { id: deviceId } = await devices.createDialIn(orgId, accountId, "fake-dial-in", "Box");
      const issued = await machines.issue({
        orgId,
        deviceId,
        accountId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...issued };
    }),
  );
  const signer = await pinTestDeviceKey(db, { orgId, accountId, deviceId: d.deviceId, origin });
  projectSigners.set(d.deviceId, signer);
  return { accountId, login, req: await session(k, login), signer, ...d };
}

/** A machine with the directories of {@link DIRS} answering the owner browse and `scan`. */
function answering(
  scan: { path: string; suggestedName: string }[] = [],
  opts: { holdList?: boolean } = {},
) {
  return (req: KernelReq): Answer => {
    const p = (req.args as { path?: string }).path as string;
    switch (req.op) {
      case "resume":
        return "resumed";
      case "signed":
        return { applied: true };
      case "browseList":
        // the test answers itself (two adds held at the device at once)
        if (opts.holdList === true) return undefined;
        return listAnswer(p);
      case "browseStat":
        if (p.endsWith("/flaky")) return { error: { kind: "error", message: "EIO" } };
        if (p.endsWith(".txt")) return { size: 3, isDir: false };
        if (p.endsWith("/secret") || DIRS.has(p)) return { size: 0, isDir: true };
        return null;
      case "browseScan":
        return scan;
      default:
        return null;
    }
  };
}

/** What the fake machine's `browseList` answers for `p`. */
function listAnswer(p: string): NonNullable<Answer> | null {
  // a file, an unreadable directory, a failing disk: an ordinary error
  if (p.endsWith(".txt") || p.endsWith("/flaky")) {
    return { error: { kind: "error", message: "cannot list" } };
  }
  // an unreadable directory whose provider passes the machine's own text on in a ToolError
  if (p.endsWith("/secret")) return { error: { kind: "tool", message: "cannot list" } };
  // the provider refuses the path (it will not serve it)
  if (p.endsWith("/locked")) {
    return { error: { kind: "refused", message: "Outside what this device serves" } };
  }
  // the provider refuses another connection's directory, with a localized reason
  if (p.endsWith("/claimed")) {
    return {
      error: {
        kind: "refused",
        message: "Another connection uses this directory",
        zh: "另一个连接在用这个目录",
      },
    };
  }
  if (!DIRS.has(p)) return null;
  return { entries: [], truncated: false };
}

/** Connects the machine (its hello reports `home`) and waits until its lease and report are stored. */
async function connect(
  d: { deviceId: string; credential: string },
  home: string = HOME,
  answer: (req: KernelReq) => Answer = answering(),
) {
  const machine = new FakeMachine(url, d.credential, answer, { hello: false });
  open.push(machine);
  await machine.opened;
  machine.hello({ home });
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(d.deviceId))) !== null,
    10_000,
    "lease held",
  );
  // the hello's device report (the home the picker starts from) is stored right after it
  await waitFor(
    async () =>
      (
        (
          await db
            .selectFrom("devices")
            .select("report")
            .where("id", "=", d.deviceId)
            .executeTakeFirst()
        )?.report as { home?: string } | null
      )?.home === home,
    10_000,
    "device report stored",
  );
  return machine;
}

async function signProjectFailure(
  d: Pick<Awaited<ReturnType<typeof owned>>, "req" | "signer">,
  error: unknown,
): Promise<string> {
  expect(error).toMatchObject({ code: "signature_required" });
  const details = (error as ApiError).details as { signingRequest: SigningRequest }[];
  const [detail] = details;
  if (!detail) throw new Error("Expected a project signing request");
  const { signingRequest } = detail;
  const asserted = await d.req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${signingRequest.id}/assertion`,
    payload: await d.signer.sign(signingRequest.statement),
  });
  expect(asserted.statusCode, asserted.body).toBe(204);
  return signingRequest.id;
}

async function signedProjectInputs(
  d: Awaited<ReturnType<typeof owned>>,
  candidates: { path: string; name: string }[],
  prepared: PromiseSettledResult<unknown>[],
) {
  const inputs = [];
  for (const [index, result] of prepared.entries()) {
    if (result.status !== "rejected") throw new Error("Expected a signing request before adding");
    const candidate = candidates[index];
    if (!candidate) throw new Error("Missing project candidate");
    inputs.push({ ...candidate, signingRequestId: await signProjectFailure(d, result.reason) });
  }
  return inputs;
}

const add = async (req: Req, deviceId: string, payload: Record<string, unknown>) => {
  const response = await req({ method: "POST", url: base(deviceId), payload });
  if (response.statusCode !== 409 || errCode(response) !== "signature_required") return response;
  const signer = projectSigners.get(deviceId);
  if (!signer) throw new Error("The test device has no signing key");
  const signingRequestId = await signProjectFailure({ req, signer }, response.json().error);
  return req({ method: "POST", url: base(deviceId), payload: { ...payload, signingRequestId } });
};
const listOf = async (req: Req, deviceId: string) => {
  const res = await req({ method: "GET", url: base(deviceId) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as {
    projects: { name: string; path: string }[];
    base: string | null;
    supported: boolean;
  };
};
/** The machine's owner-browse requests of one method (`stat`, `list`, `scan`). */
const reqsOf = (m: FakeMachine, method: string) =>
  m.frames.filter(
    (f): f is KernelReq =>
      f.type === "req" && f.op === `browse${method.charAt(0).toUpperCase()}${method.slice(1)}`,
  );
const storedOf = (deviceId: string) =>
  db
    .selectFrom("device_projects")
    .select(["name", "path", "created_by"])
    .where("device_id", "=", deviceId)
    .orderBy("name")
    .execute();

/** An owner browse starts at the provider's reported home (else the workspace). */
const browsed = (deviceId: string) => expect.objectContaining({ deviceId, readRoots: [HOME] });

describe("device projects", () => {
  it("adds a readable directory: relative to the home, stored absolute, named by its basename", async () => {
    const d = await owned();
    const machine = await connect(d);
    const resolves = vi.spyOn(k.app.get(SandboxOperationAuthority), "resolveBrowse");
    const res = await add(d.req, d.deviceId, { path: "src/capybara/" });
    expect(res.statusCode, res.body).toBe(201);
    // the projects routes browse in the owner's whole ceiling: no call narrows it to a project
    expect(resolves).toHaveBeenCalled();
    for (const call of resolves.mock.calls) {
      const narrow = call[2] as { readRoots: string[] } | undefined;
      expect(
        narrow === undefined || narrow.readRoots.every((r) => r === HOME),
        String(narrow),
      ).toBe(true);
    }
    resolves.mockRestore();
    expect(res.json()).toEqual({
      project: { name: "capybara", path: `${HOME}/src/capybara`, createdAt: expect.any(String) },
    });
    // the device was asked for one entry
    expect(reqsOf(machine, "list").map((r) => r.args)).toEqual([
      { path: `${HOME}/src/capybara`, limit: 1, scope: browsed(d.deviceId) },
    ]);
    expect(await storedOf(d.deviceId)).toEqual([
      { name: "capybara", path: `${HOME}/src/capybara`, created_by: d.accountId },
    ]);
    // the home itself is never a write root on a device with an owner, so never a project
    const home = await add(d.req, d.deviceId, { path: "", name: "home dir" });
    expect(home.statusCode, home.body).toBe(422);
    expect(home.json()).toMatchObject({
      error: {
        code: "device.project_refused",
        details: [{ reason: { en: expect.stringContaining("the home directory itself") } }],
      },
    });
    const l = await listOf(d.req, d.deviceId);
    expect(l).toMatchObject({ base: HOME, supported: true });
    expect(l).not.toHaveProperty("hidden");
    expect(l).not.toHaveProperty("mode");
    expect(l.projects.map((p) => [p.name, p.path])).toEqual([["capybara", `${HOME}/src/capybara`]]);
    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "actor_account_id", "detail"])
      .where("target", "=", d.deviceId)
      .where("action", "=", "device.project_added")
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor_account_id).toBe(d.accountId);
  });

  it("refuses a duplicate, a missing path, a file and an invalid name; nothing is stored", async () => {
    const d = await owned();
    const machine = await connect(d);
    expect((await add(d.req, d.deviceId, { path: "src" })).statusCode).toBe(201);

    const dup = await add(d.req, d.deviceId, { path: "src/capybara", name: "src" });
    expect(dup.statusCode, dup.body).toBe(409);
    expect(errCode(dup)).toBe("device.project_name_taken");

    const missing = await add(d.req, d.deviceId, { path: "nope" });
    expect(missing.statusCode, missing.body).toBe(422);
    expect(errCode(missing)).toBe("device.project_path_missing");

    const file = await add(d.req, d.deviceId, { path: "notes.txt" });
    expect(file.statusCode, file.body).toBe(422);
    expect(errCode(file)).toBe("device.project_path_unreadable");

    for (const name of ["a/b", "x".repeat(65), " lead", ".."]) {
      const bad = await add(d.req, d.deviceId, { path: "src/capybara", name });
      expect(bad.statusCode, `${name}: ${bad.body}`).toBe(400);
    }
    const absolute = await add(d.req, d.deviceId, { path: "/etc" });
    expect(absolute.statusCode, absolute.body).toBe(400);

    expect((await storedOf(d.deviceId)).map((r) => r.name)).toEqual(["src"]);
    // the name checks run before the device is asked: only the three real attempts reached it
    expect(reqsOf(machine, "list")).toHaveLength(3);
  });

  it("refuses the 101st project", async () => {
    const d = await owned();
    await connect(d);
    await db
      .insertInto("device_projects")
      .values(
        Array.from({ length: MAX_DEVICE_PROJECTS }, (_, i) => ({
          device_id: d.deviceId,
          name: `p${i}`,
          path: `${HOME}/p${i}`,
          created_by: d.accountId,
        })),
      )
      .execute();
    const res = await add(d.req, d.deviceId, { path: "src" });
    expect(res.statusCode, res.body).toBe(409);
    expect(errCode(res)).toBe("device.project_limit_reached");
  });

  it("candidates: one scan of the base, checked again by the kernel", async () => {
    const d = await owned();
    const machine = await connect(
      d,
      HOME,
      answering([
        { path: HOME, suggestedName: "me" },
        { path: `${HOME}/src/capybara`, suggestedName: "capybara" },
        { path: "/etc/other", suggestedName: "other" },
      ]),
    );
    const res = await d.req({ method: "GET", url: `${base(d.deviceId)}/candidates` });
    expect(res.statusCode, res.body).toBe(200);
    // the home itself (a dotfiles repo) is never a write root on an owner device: not offered
    expect(res.json()).toEqual({
      base: HOME,
      supported: true,
      candidates: [
        { path: `${HOME}/src/capybara`, relativePath: "src/capybara", suggestedName: "capybara" },
      ],
    });
    expect(reqsOf(machine, "scan").map((r) => r.args)).toEqual([
      { base: HOME, scope: browsed(d.deviceId) },
    ]);
  });

  it("add-project accepts a directory under the home on an owner device", async () => {
    // core#1543: the org caps project reach at the workspace, which once dropped the reported
    // home and refused every directory under it; no platform or org setting reaches a device
    // with an owner (device model simplification design, §6.2), so the picker starts from the
    // home and the machine alone refuses what it will not serve
    const before = await db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("orgs")
      .set({
        settings: JSON.stringify({
          ...(before.settings as Record<string, unknown>),
          projectReach: "workspace",
          outsideSandbox: "off",
        }),
      })
      .where("id", "=", orgId)
      .execute();
    try {
      const d = await owned();
      const machine = await connect(
        d,
        HOME,
        answering([{ path: `${HOME}/src`, suggestedName: "src" }]),
      );
      expect(await listOf(d.req, d.deviceId)).toMatchObject({ base: HOME, supported: true });
      const candidates = await d.req({ method: "GET", url: `${base(d.deviceId)}/candidates` });
      expect(candidates.statusCode, candidates.body).toBe(200);
      expect(candidates.json()).toMatchObject({
        base: HOME,
        candidates: [{ path: `${HOME}/src`, relativePath: "src" }],
      });
      const res = await add(d.req, d.deviceId, { path: "src/capybara" });
      expect(res.statusCode, res.body).toBe(201);
      expect(reqsOf(machine, "list").map((r) => r.args)).toEqual([
        { path: `${HOME}/src/capybara`, limit: 1, scope: browsed(d.deviceId) },
      ]);
      expect(reqsOf(machine, "scan").map((r) => r.args)).toEqual([
        { base: HOME, scope: browsed(d.deviceId) },
      ]);
      expect(await storedOf(d.deviceId)).toEqual([
        { name: "capybara", path: `${HOME}/src/capybara`, created_by: d.accountId },
      ]);
    } finally {
      await db
        .updateTable("orgs")
        .set({ settings: JSON.stringify(before.settings ?? {}) })
        .where("id", "=", orgId)
        .execute();
    }
  });

  it("add-project refuses a directory the machine never writes, without asking the device", async () => {
    // a project on a device with an owner is a write root: the kernel never proposes one the
    // machine refuses (machineWriteRootRefusal), and says why, in both languages
    const d = await owned();
    const machine = await connect(d);
    for (const path of ["../../etc", ".ssh", ".config/fish", "../../opt/homebrew/lib"]) {
      const res = await add(d.req, d.deviceId, { path, name: "nope" });
      expect(res.statusCode, `${path}: ${res.body}`).toBe(422);
      expect(res.json()).toMatchObject({
        error: {
          code: "device.project_refused",
          details: [{ reason: { en: expect.any(String), zh: expect.any(String) } }],
        },
      });
    }
    expect(reqsOf(machine, "list")).toEqual([]);
    expect(await storedOf(d.deviceId)).toEqual([]);
  });

  it("refuses a root above the owner's home, without using the device", async () => {
    const d = await owned();
    const machine = await connect(d);
    const sandbox = k.app.get(SandboxService);
    const starts = vi.spyOn(sandbox, "ensureRunningForOwner");
    const uses = vi.spyOn(sandbox, "withBrowse");
    // `/home` (and `/Users`) whatever the home and in any case (a case-insensitive volume), `/`,
    // and every ancestor of the reported home
    try {
      for (const path of ["..", "../..", "../../Users", "../../users", "../../HOME"]) {
        const res = await add(d.req, d.deviceId, { path, name: "wide" });
        expect(res.statusCode, `${path}: ${res.body}`).toBe(422);
        expect(errCode(res)).toBe("device.project_path_too_broad");
      }
      // refused before the device is leased (a cloud device is never started for it)
      expect(starts).not.toHaveBeenCalled();
      expect(uses).not.toHaveBeenCalled();
    } finally {
      starts.mockRestore();
      uses.mockRestore();
    }
    expect(reqsOf(machine, "list")).toEqual([]);
    expect(await storedOf(d.deviceId)).toEqual([]);
  });

  it("never binds a stored project the machine now refuses as a write root", async () => {
    // stored before the rule (or before the home was reported): the home itself, and ~/.ssh
    const d = await owned();
    await connect(d);
    await db
      .insertInto("device_projects")
      .values([
        { device_id: d.deviceId, name: "home", path: HOME, created_by: d.accountId },
        { device_id: d.deviceId, name: "keys", path: `${HOME}/.ssh`, created_by: d.accountId },
        { device_id: d.deviceId, name: "src", path: `${HOME}/src`, created_by: d.accountId },
      ])
      .execute();
    const bind = (name: string) =>
      withOrgScope(orgId, () => projects.resolveForBinding(orgId, d.deviceId, d.accountId, name));
    await expect(bind("home")).rejects.toMatchObject({
      code: "device.project_refused",
      details: [{ reason: { en: expect.stringContaining("the home directory itself") } }],
    });
    await expect(bind("keys")).rejects.toMatchObject({ code: "device.project_refused" });
    await expect(bind("src")).resolves.toEqual({ name: "src", path: `${HOME}/src` });
  });

  it("refuses every ancestor of a home outside /home and /Users", async () => {
    const d = await owned();
    const machine = await connect(d, "/var/lib/svc");
    const res = await add(d.req, d.deviceId, { path: "..", name: "lib" });
    expect(res.statusCode, res.body).toBe(422);
    expect(errCode(res)).toBe("device.project_path_too_broad");
    // named by the project, never by its absolute path
    const message = (res.json() as { error: { message: string } }).error.message;
    expect(message).toContain('"lib"');
    expect(message).not.toContain("/var/lib");
    expect(reqsOf(machine, "list")).toEqual([]);
  });

  it("only the owner reads or changes them; remove is idempotent", async () => {
    const d = await owned();
    await connect(d);
    expect((await add(d.req, d.deviceId, { path: "src" })).statusCode).toBe(201);
    const other = await owned();
    for (const res of [
      await other.req({ method: "GET", url: base(d.deviceId) }),
      await other.req({ method: "GET", url: `${base(d.deviceId)}/candidates` }),
      await add(other.req, d.deviceId, { path: "src/capybara" }),
      await other.req({ method: "DELETE", url: `${base(d.deviceId)}/src` }),
    ]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errCode(res)).toBe("device.not_found");
    }
    await expect(
      withOrgScope(orgId, () =>
        projects.resolveForBinding(orgId, d.deviceId, other.accountId, "src"),
      ),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect(await storedOf(d.deviceId)).toHaveLength(1);
    expect((await k.http.inject({ method: "GET", url: base(d.deviceId) })).statusCode).toBe(401);

    const removed = await d.req({ method: "DELETE", url: `${base(d.deviceId)}/src` });
    expect(removed.statusCode, removed.body).toBe(204);
    const again = await d.req({ method: "DELETE", url: `${base(d.deviceId)}/src` });
    expect(again.statusCode, again.body).toBe(204);
    expect(await storedOf(d.deviceId)).toEqual([]);
    const audits = await db
      .selectFrom("audit_events")
      .select("action")
      .where("target", "=", d.deviceId)
      .where("action", "=", "device.project_removed")
      .execute();
    expect(audits).toHaveLength(1);
    const unknown = withOrgScope(orgId, () =>
      projects.resolveForBinding(orgId, d.deviceId, d.accountId, "src"),
    );
    await expect(unknown).rejects.toBeInstanceOf(ApiError);
    await expect(unknown).rejects.toMatchObject({ code: "device.project_not_found" });
  });

  it("an offline machine is a readable refusal, never a 500", async () => {
    const d = await owned();
    const machine = await connect(d);
    machine.close();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(d.deviceId))) === null,
      15_000,
      "lease released",
    );
    const res = await add(d.req, d.deviceId, { path: "src" });
    expect(res.statusCode, res.body).toBe(503);
    expect(errCode(res)).toBe("device.offline");
    const cand = await d.req({ method: "GET", url: `${base(d.deviceId)}/candidates` });
    expect(cand.statusCode, cand.body).toBe(503);
    expect(errCode(cand)).toBe("device.offline");
    expect(await storedOf(d.deviceId)).toEqual([]);
  });

  it("a cloud device whose provider has no list / scan offers none", async () => {
    const d = await owned();
    const created = await d.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/devices`,
      payload: { name: "Cloud", provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { device: { id: string } }).device.id;
    const l = await listOf(d.req, id);
    expect(l).toMatchObject({ supported: false, projects: [], base: "/workspace" });
    const res = await add(d.req, id, { path: "app" });
    expect(res.statusCode, res.body).toBe(409);
    expect(errCode(res)).toBe("device.projects_unsupported");
  });

  it("tells a path the device refuses from a device that cannot be asked", async () => {
    const d = await owned();
    const machine = await connect(d);
    // a directory the device cannot list: its error, then stat says it is a directory
    const secret = await add(d.req, d.deviceId, { path: "secret" });
    expect(secret.statusCode, secret.body).toBe(422);
    expect(errCode(secret)).toBe("device.project_path_unreadable");
    // the machine is not trusted: its own error text never reaches the person
    expect((secret.json() as { error: { message: string } }).error.message).toBe(
      `${HOME}/secret is a directory the device cannot read`,
    );
    expect(secret.body).not.toContain("cannot list");
    // the provider refusing the path, with the provider's text
    const locked = await add(d.req, d.deviceId, { path: "locked" });
    expect(locked.statusCode, locked.body).toBe(422);
    expect(errCode(locked)).toBe("device.project_refused");
    expect(locked.body).toContain("Outside what this device serves");
    // an error on the machine that stat cannot explain either: the device could not be asked
    const flaky = await add(d.req, d.deviceId, { path: "flaky" });
    expect(flaky.statusCode, flaky.body).toBe(503);
    expect(errCode(flaky)).toBe("device.projects_unavailable");
    expect(reqsOf(machine, "stat").map((r) => (r.args as { path: string }).path)).toEqual([
      `${HOME}/secret`,
      `${HOME}/flaky`,
    ]);
    expect(await storedOf(d.deviceId)).toEqual([]);
  });

  it("lists every stored project; no hidden count, no mode", async () => {
    const d = await owned();
    await connect(d);
    await db
      .insertInto("device_projects")
      .values(
        ["a", "b"].map((name) => ({
          device_id: d.deviceId,
          name,
          path: `${HOME}/${name}`,
          created_by: d.accountId,
        })),
      )
      .execute();
    // the provider stops reporting a home: the base falls back to the workspace and the stored
    // projects outside it stay listed (the provider refuses what it will not serve)
    await db
      .updateTable("devices")
      .set({ report: JSON.stringify({}) })
      .where("id", "=", d.deviceId)
      .execute();
    const r = await listOf(d.req, d.deviceId);
    expect(r).not.toHaveProperty("hidden");
    expect(r).not.toHaveProperty("mode");
    expect(r.base).toBe(DEFAULT_SANDBOX_ROOTS.workspace);
    expect(r.projects.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("machine refusal carries its reason", async () => {
    const d = await owned();
    await connect(d);
    const res = await add(d.req, d.deviceId, { path: "claimed" });
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json()).toEqual({
      error: {
        code: "device.project_refused",
        message: "Another connection uses this directory",
        details: [
          {
            reason: {
              en: "Another connection uses this directory",
              zh: "另一个连接在用这个目录",
            },
          },
        ],
      },
    });
    expect(await storedOf(d.deviceId)).toEqual([]);
  });

  it("two concurrent adds of one name: exactly one is stored, the other is name_taken", async () => {
    const d = await owned();
    const machine = await connect(d, HOME, answering([], { holdList: true }));
    const candidates = [
      { path: "src", name: "same" },
      { path: "src/capybara", name: "same" },
    ];
    const preparing = withOrgScope(orgId, () =>
      Promise.allSettled(
        candidates.map((input) => projects.add(orgId, d.accountId, d.deviceId, input)),
      ),
    );
    await waitFor(async () => reqsOf(machine, "list").length === 2, 10_000, "two lists held");
    for (const r of reqsOf(machine, "list"))
      machine.respond(r.id, listAnswer((r.args as { path: string }).path));
    const inputs = await signedProjectInputs(d, candidates, await preparing);
    const out = await withOrgScope(orgId, () =>
      Promise.allSettled(
        inputs.map((input) => projects.add(orgId, d.accountId, d.deviceId, input)),
      ),
    );
    expect(out.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = out.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(failed.map((r) => (r.reason as ApiError).code)).toEqual(["device.project_name_taken"]);
    expect((await storedOf(d.deviceId)).map((r) => r.name)).toEqual(["same"]);
  });

  it("an org narrowing project reach never revokes an owner's browse in flight", async () => {
    // no platform or org setting reaches a device with an owner (device model simplification
    // design, §5.2): its browse binds no org epoch, so the reach narrowing leaves it running
    const d = await owned();
    const machine = await connect(d, HOME, answering([], { holdList: true }));
    const input = { path: "src/capybara", name: "held" };
    const prepared = withOrgScope(orgId, () =>
      projects.add(orgId, d.accountId, d.deviceId, input).catch((error: unknown) => error),
    );
    await waitFor(async () => reqsOf(machine, "list").length === 1, 10_000, "the list held");
    const intents = () =>
      db
        .selectFrom("sandbox_operation_intents")
        .select(["state", "epochs"])
        .where("device_id", "=", d.deviceId)
        .execute();
    expect(await intents()).toMatchObject([{ state: "dispatching", epochs: { org: null } }]);
    const security = k.app.get(OrgSecuritySettingsService);
    const before = await db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    try {
      await withOrgScope(orgId, async () => {
        const { revision } = await security.view(orgId, { page: 1, size: 1 } as never);
        await security.update(
          orgId,
          { expectedRevision: revision, projectReach: "workspace" } as never,
          ownerId,
          {},
        );
      });
      expect(await intents()).toMatchObject([{ state: "dispatching" }]);
      const [held] = reqsOf(machine, "list");
      machine.respond(held?.id as string, listAnswer(`${HOME}/src/capybara`));
      const signingRequestId = await signProjectFailure(d, await prepared);
      await expect(
        withOrgScope(orgId, () =>
          projects.add(orgId, d.accountId, d.deviceId, { ...input, signingRequestId }),
        ),
      ).resolves.toMatchObject({ name: "held" });
    } finally {
      await db
        .updateTable("orgs")
        .set({ settings: JSON.stringify(before.settings ?? {}) })
        .where("id", "=", orgId)
        .execute();
    }
  });

  it("two concurrent adds at 99 projects: exactly one is stored, the other is limit_reached", async () => {
    const d = await owned();
    const machine = await connect(d, HOME, answering([], { holdList: true }));
    await db
      .insertInto("device_projects")
      .values(
        Array.from({ length: MAX_DEVICE_PROJECTS - 1 }, (_, i) => ({
          device_id: d.deviceId,
          name: `p${i}`,
          path: `${HOME}/p${i}`,
          created_by: d.accountId,
        })),
      )
      .execute();
    const candidates = [
      { path: "src", name: "one" },
      { path: "src/capybara", name: "two" },
    ];
    const preparing = withOrgScope(orgId, () =>
      Promise.allSettled(
        candidates.map((input) => projects.add(orgId, d.accountId, d.deviceId, input)),
      ),
    );
    await waitFor(async () => reqsOf(machine, "list").length === 2, 10_000, "two lists held");
    for (const r of reqsOf(machine, "list"))
      machine.respond(r.id, listAnswer((r.args as { path: string }).path));
    const inputs = await signedProjectInputs(d, candidates, await preparing);
    const out = await withOrgScope(orgId, () =>
      Promise.allSettled(
        inputs.map((input) => projects.add(orgId, d.accountId, d.deviceId, input)),
      ),
    );
    expect(out.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = out.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(failed.map((r) => (r.reason as ApiError).code)).toEqual([
      "device.project_limit_reached",
    ]);
    expect(await storedOf(d.deviceId)).toHaveLength(MAX_DEVICE_PROJECTS);
  });

  it("an org owner or admin gets device.not_found on someone else's device, on all four routes", async () => {
    const d = await owned();
    await connect(d);
    expect((await add(d.req, d.deviceId, { path: "src" })).statusCode).toBe(201);
    const adminLogin = `a-${randomUUID().slice(0, 8)}`;
    const adminId = (
      await accountsFor(db).createLocal({ login: adminLogin, password: PW, displayName: "A" })
    ).id;
    await testMembers(db).add(orgId, adminId, "admin", ownerId);
    for (const req of [await session(k, "owner"), await session(k, adminLogin)]) {
      for (const res of [
        await req({ method: "GET", url: base(d.deviceId) }),
        await req({ method: "GET", url: `${base(d.deviceId)}/candidates` }),
        await add(req, d.deviceId, { path: "src/capybara" }),
        await req({ method: "DELETE", url: `${base(d.deviceId)}/src` }),
      ]) {
        expect(res.statusCode, res.body).toBe(404);
        expect(errCode(res)).toBe("device.not_found");
      }
    }
    await expect(
      withOrgScope(orgId, () => projects.resolveForBinding(orgId, d.deviceId, ownerId, "src")),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect((await storedOf(d.deviceId)).map((r) => r.name)).toEqual(["src"]);
  });

  it("the device's own owner cannot reach it from another org", async () => {
    const d = await owned();
    await connect(d);
    expect((await add(d.req, d.deviceId, { path: "src" })).statusCode).toBe(201);
    const otherOrg = await createOrg(d.req, `Other ${randomUUID().slice(0, 6)}`);
    for (const res of [
      await d.req({ method: "GET", url: base(d.deviceId, otherOrg) }),
      await d.req({ method: "GET", url: `${base(d.deviceId, otherOrg)}/candidates` }),
      await d.req({
        method: "POST",
        url: base(d.deviceId, otherOrg),
        payload: { path: "src/capybara" },
      }),
      await d.req({ method: "DELETE", url: `${base(d.deviceId, otherOrg)}/src` }),
    ]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(errCode(res)).toBe("device.not_found");
    }
    await expect(
      withOrgScope(otherOrg, () =>
        projects.resolveForBinding(otherOrg, d.deviceId, d.accountId, "src"),
      ),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect((await storedOf(d.deviceId)).map((r) => r.name)).toEqual(["src"]);
  });

  it("a cloud device is browsed in its workspace at its effective mode, not a wider one", async () => {
    const d = await owned();
    const created = await d.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/devices`,
      payload: { name: `Cloud ${randomUUID().slice(0, 6)}`, provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { device: { id: string } }).device.id;
    const workspace = DEFAULT_SANDBOX_ROOTS.workspace;
    const seen: { op: string; path: string }[] = [];
    const scopes: SandboxBrowseScope[] = [];
    // admission reads the app's provider (the fixture offers no list / scan): this provider
    // stands in for it there too, so only its support differs; reach and workspace stay real
    const facts = k.app.get(PermissionFacts);
    const projectScope = facts.projectScope.bind(facts);
    vi.spyOn(facts, "projectScope").mockImplementation(async (...a) => ({
      ...(await projectScope(...a)),
      supported: true,
    }));
    // the owner browse the activated route opens (its scope is SandboxService.withBrowse's: the
    // effective policy's, never the instance's wider applied mode), on a stand-in provider
    // the stand-in enforces the workspace-only browse scope as a real provider does
    const browse = {
      stat: async () => ({ size: 0, isDir: true }),
      list: async (path: string) => {
        seen.push({ op: "list", path });
        if (path !== workspace && !path.startsWith(`${workspace}/`)) {
          throw new SandboxScopeDeniedError(`${path} is outside the browse scope`);
        }
        return { entries: [], truncated: false };
      },
      scan: async (path: string) => {
        seen.push({ op: "scan", path });
        return [{ path: `${workspace}/app`, suggestedName: "app" }];
      },
    };
    // a provider that can list and scan offers projects (the calls go through `browse` above)
    const impl = { list: browse.list, scan: browse.scan } as unknown as DeviceProvider;
    const cloud = k.app.get(DeviceProviders).forDevice("device-fake");
    if (!cloud) throw new Error("device-fake is not loaded");
    const service = new DeviceProjectsService(
      k.app.get(KernelDb),
      txHost,
      {
        // the owner browse scope admission gives each call (SandboxService.withBrowse admits it
        // the same way), then the stand-in provider
        withBrowse: async (ctx, fn, signal) => {
          scopes.push(await k.app.get(SandboxOperationAuthority).resolveBrowse(ctx, signal));
          return fn(browse as never, signal);
        },
        ensureRunningForOwner: async () => {},
      },
      k.app.get(DeviceAccess),
      new PermissionFacts(
        k.app.get(KernelDb),
        k.app.get(KernelConfigService),
        { forDevice: () => ({ plugin: cloud.plugin, version: cloud.version, impl }) },
        k.app.get(DeviceAccess),
      ),
      k.app.get(PermissionCeilingWrites),
      { warn: () => {} },
      k.app.get(SigningRequests),
      k.app.get(SignedOps),
    );
    // its files were made in auto mode with the open network, then the device was narrowed to
    // sandbox mode: the kernel-only mode is no dimension of a cloud instance's limits (it has no
    // outside of its sandbox), so no files reset is pending and modeLevel reports the effective mode
    await db
      .insertInto("device_instances")
      .values({
        device_id: id,
        org_id: orgId,
        provider: cloud.plugin,
        fs_handle: JSON.stringify({ id: `fs-${id}` }),
        fs_status: "ready",
        instance_limits: JSON.stringify({
          mode: "auto",
          network: { kind: "open-public", hosts: [] },
        }),
      })
      .execute();
    await db.updateTable("devices").set({ mode: "sandbox" }).where("id", "=", id).execute();
    expect((await withOrgScope(orgId, () => devices.modeLevel(orgId, id)))?.mode).toBe("sandbox");
    // the ceiling and the scope follow the effective policy: sandbox
    expect(
      await withOrgScope(orgId, () => service.add(orgId, d.accountId, id, { path: "app" })),
    ).toMatchObject({
      path: `${workspace}/app`,
    });
    expect(
      (await withOrgScope(orgId, () => service.candidates(orgId, d.accountId, id))).candidates,
    ).toHaveLength(1);
    expect(seen).toEqual([
      { op: "list", path: `${workspace}/app` },
      { op: "scan", path: workspace },
    ]);
    // asked at the effective (sandbox) policy: the workspace only, never the instance's wider
    // applied auto mode
    expect(scopes.map((x) => x.readRoots)).toEqual([[workspace], [workspace]]);
    // auto mode (the platform allows it) widens the ceiling, never the scope: still the workspace;
    // the kernel no longer narrows the path itself, the device's browse scope refuses it, with
    // the kernel's reason (the scope gives none the person may read)
    await db.updateTable("devices").set({ mode: null }).where("id", "=", id).execute();
    const outside = withOrgScope(orgId, () =>
      service.add(orgId, d.accountId, id, { path: "../etc" }),
    );
    await expect(outside).rejects.toMatchObject({ code: "device.project_refused" });
    // the device's own text never reaches the person
    await expect(outside).rejects.not.toMatchObject({
      message: expect.stringContaining("outside the browse scope"),
    });
    expect(seen.at(-1)).toEqual({ op: "list", path: "/etc" });
    expect(
      await withOrgScope(orgId, () =>
        service.add(orgId, d.accountId, id, { path: "", name: "ws" }),
      ),
    ).toMatchObject({
      path: workspace,
    });
    expect(seen.at(-1)).toEqual({ op: "list", path: workspace });
    // auto mode widens the ceiling, never a cloud device's browse scope: still the workspace
    expect(new Set(scopes.map((x) => JSON.stringify(x.readRoots)))).toEqual(
      new Set([JSON.stringify([workspace])]),
    );
    expect(
      (await withOrgScope(orgId, () => service.list(orgId, d.accountId, id))).projects.map(
        (p) => p.name,
      ),
    ).toEqual(["app", "ws"]);
  });
});

describe("the device view's host services consent", () => {
  const view = async (req: Req, id: string) => {
    const res = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/devices/${id}` });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { device: { hostServices: unknown } }).device.hostServices;
  };
  const DIGEST = `sha256:${"a".repeat(64)}`;

  it("an owner device shows its machine's stored consent; none stored, unreadable or no machine is a null state", async () => {
    const d = await owned();
    // signed in, no consent reported yet
    expect(await view(d.req, d.deviceId)).toEqual({ state: null, services: [] });
    await sql`UPDATE capybara.device_machines SET consent = ${JSON.stringify({
      epoch: "e1",
      revision: 3,
      outsideSandbox: "off",
      hostServices: "on",
      services: [{ id: "local-agents.claude", digest: DIGEST }],
    })}::jsonb WHERE device_id = ${d.deviceId}`.execute(raw);
    expect(await view(d.req, d.deviceId)).toEqual({
      state: "on",
      services: [{ id: "local-agents.claude", digest: DIGEST }],
    });
    // a stored consent the kernel cannot read is never a 500
    await sql`UPDATE capybara.device_machines SET consent = '{"epoch": 1}'::jsonb
      WHERE device_id = ${d.deviceId}`.execute(raw);
    expect(await view(d.req, d.deviceId)).toEqual({ state: null, services: [] });
    // the machine signed out: no machine row
    await sql`UPDATE capybara.device_machines SET revoked_at = now()
      WHERE device_id = ${d.deviceId}`.execute(raw);
    expect(await view(d.req, d.deviceId)).toEqual({ state: null, services: [] });
  });

  it("a device without an owner has none", async () => {
    const d = await owned();
    const created = await d.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/devices`,
      payload: { name: "Cloud", provider: "device-fake" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { device: { id: string } }).device.id;
    expect(await view(d.req, id)).toBeNull();
  });
});
