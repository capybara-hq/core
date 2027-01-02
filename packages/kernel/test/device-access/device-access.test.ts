import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DeviceAccessError,
  type DeviceAccessScope,
  deviceServiceFilesDigest,
  type ToolCallContext,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AutomationInsert, AutomationStore } from "../../src/automations/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type LoopbackListingSupport, setRouteDeviceAccess } from "../../src/ctx/create-ctx.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  DEVICE_ACCESS_NOT_OWNER_TEXT,
  DEVICE_STREAM_TICKET_PREFIX,
  type DeviceAccessCaller,
  DeviceAccessService,
} from "../../src/device-access/device-access.service.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DeviceProviderSelection } from "../../src/devices/device-provider-selection.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { DEVICE_ACCESS_ROUTE_BUDGET_MS } from "../../src/extensions/isolated/codecs/device-access.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { createListingHost } from "../../src/extensions/isolated/listing-host.js";
import {
  LISTING_CALL_FIELDS,
  type ListingCall,
  type ListingFacts,
  type ListingOutcome,
  LoopbackListing,
} from "../../src/extensions/isolated/loopback-listing.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { routeScopeOf } from "../../src/extensions/isolated/revision.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { RunExecution } from "../../src/runtime/run-execution.js";
import { authorityGrant } from "../../src/sandbox/device-call-authority.js";
import { DeviceServices } from "../../src/sandbox/device-services.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { CommandReviewService } from "../../src/sandbox/review/review.service.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { SandboxProviderUnreachableError } from "../../src/sandbox/unreachable.js";
import type { SandboxUseContext } from "../../src/sandbox/use-context.js";
import { SANDBOX_UNREACHABLE_TEXT } from "../../src/tools/builtins/sandbox/common.js";
import { attachCallScope, callScopeOf, markCallLive } from "../../src/tools/call-scope.js";
import {
  currentRouteDeadline,
  currentRouteSignal,
  currentViewer,
  viewerBinding,
} from "../../src/ui/viewer-binding.js";
import {
  echoServiceSpec,
  fakeListingSupport,
} from "../fixtures/extensions/fake-device-access/index.js";
import {
  fakeServiceStarts,
  readFakeSandboxOps,
  readFakeServiceRules,
  setFakeServiceMode,
} from "../fixtures/plugins/device-fake/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { seedOutsideConsent } from "../helpers/installed-evidence.js";
import { LOOPBACK_PROVIDER, registerLoopbackProvider } from "../helpers/loopback-provider.js";
import { startClaimedRun } from "../helpers/managed-calls.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  enableExtensions,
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
import { childRunsOf } from "../helpers/subagents.js";
import { viewerSession } from "./viewer-session.js";

/**
 * `ctx.deviceAccess` (browser use spec §7): an extension's device services in the conversation's
 * device, only for services its manifest declares and only for the conversation's owner on their
 * own device. Through the `fake-device-access` fixture's tools (the real ctx) and, for the
 * refusals and the scope-based calls, through `DeviceAccessService` directly, on a `device-fake`
 * device with the framed echo service.
 */

const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const ECHO_TOOL = "plugin__fake-device-access__echo";
const HANDOFF_TOOL = "plugin__fake-device-access__handoff";
const GRANT_TOOL = "plugin__fake-device-access__grant";
const CALLER: DeviceAccessCaller = {
  extension: "fake-device-access",
  services: ["echo"],
  loopbackPorts: false,
};
/** The id the provider knows the fixture's service by (`<extension>.<name>`). */
const ID = "fake-device-access.echo";
/** Another extension declaring the same service name. */
const OTHER: DeviceAccessCaller = {
  extension: "other-ext",
  services: ["echo"],
  loopbackPorts: false,
};
const OTHER_ID = "other-ext.echo";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let ownerId: string;
let orgId: string;
let sandboxRoot: string;
let access: DeviceAccessService;

beforeAll(async () => {
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-device-access-"));
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        devices: {
          network: { mode: "allowlist", hosts: ["a.dev", "example.org", "cdn.example.org"] },
        },
        extensions: [
          MODEL_FAKE,
          fileURLToPath(new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url)),
          FAKE_DEVICE_ACCESS,
        ],
        extensionConfig: { "device-fake": { root: sandboxRoot } },
        http: { port: 0, publicUrl: "https://capybara.example.com" },
      },
    ),
  );
  registerLoopbackProvider(k.app.get(DeviceProviders), sandboxRoot);
  access = k.app.get(DeviceAccessService);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  const owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await enableExtensions(raw, orgId, "fake-device-access");
  await sql`UPDATE capybara.orgs
    SET settings = settings || '{"deviceNetwork":{"hosts":["a.dev"]}}'::jsonb
    WHERE id = ${orgId}`.execute(raw);
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

interface Setup {
  accountId: string;
  req: Req;
  deviceId: string;
  conversationId: string;
  agentId: string;
}

let s: Setup;
// These direct calls stand in for the scoped tool and panel entry points. Like the in-process
// ctx, the viewer calls read the current request's viewer into the caller.
const viewing = (caller: DeviceAccessCaller): DeviceAccessCaller =>
  caller.viewer !== undefined ? caller : { ...caller, viewer: currentViewer() ?? null };
const ensureServiceInOrg = (...args: Parameters<DeviceAccessService["ensureService"]>) =>
  withOrgScope(args[1].orgId, () => access.ensureService(...args));
const requestInOrg = (...args: Parameters<DeviceAccessService["request"]>) =>
  withOrgScope(args[1].orgId, () => access.request(viewing(args[0]), args[1], args[2]));
const addNetworkHostsInOrg = (...args: Parameters<DeviceAccessService["addNetworkHosts"]>) =>
  withOrgScope(args[1].orgId, () => access.addNetworkHosts(...args));
const grantLoopbackPortInOrg = (...args: Parameters<DeviceAccessService["grantLoopbackPort"]>) =>
  withOrgScope(args[1].orgId, () => access.grantLoopbackPort(...args));
const revokeLoopbackPortInOrg = (...args: Parameters<DeviceAccessService["revokeLoopbackPort"]>) =>
  withOrgScope(args[1].orgId, () => access.revokeLoopbackPort(...args));

const loopbackPortsInOrg = (...args: Parameters<DeviceAccessService["loopbackPorts"]>) =>
  withOrgScope(args[1].orgId, () => access.loopbackPorts(...args));
const answerHandoffInOrg = (...args: Parameters<DeviceAccessService["answerHandoff"]>) =>
  withOrgScope(args[1].orgId, () => access.answerHandoff(...args));
const mintTicketInOrg = (...args: Parameters<DeviceAccessService["mintTicket"]>) =>
  withOrgScope(args[0].orgId, () => access.mintTicket(args[0], args[1], viewing(args[2])));
const streamTicketInOrg = (...args: Parameters<DeviceAccessService["streamTicket"]>) =>
  withOrgScope(args[1].orgId, () => access.streamTicket(viewing(args[0]), args[1]));

/** Another member of the org (no device of theirs on the conversation). */
let other: { accountId: string; login: string };

const newMember = async (): Promise<{ accountId: string; login: string }> => {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  return { accountId, login };
};

/** A member with a `device-fake` device of their own and a conversation on it. */
beforeEach(async () => {
  const { accountId, login } = await newMember();
  other = await newMember();
  const req = await session(k, login);
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      name: "Box",
      provider: "device-fake",
    })
    .execute();
  const agentId = await createAgent(req, orgId);
  const conversationId = await createConv(req, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId })
    .where("id", "=", conversationId)
    .execute();
  s = { accountId, req, deviceId, conversationId, agentId };
});

const use = (): SandboxUseContext => ({
  orgId,
  deviceId: s.deviceId,
  holderConversationId: s.conversationId,
  actor: { accountId: s.accountId, conversationId: s.conversationId },
});

const stopService = (id: string) =>
  withOrgScope(orgId, () => k.app.get(DeviceServices).stop(use(), id, AbortSignal.timeout(30_000)));

// no service process outlives its test
afterEach(async () => {
  vi.restoreAllMocks();
  await setFakeServiceMode(sandboxRoot, {});
  await stopService(ID);
  await stopService(OTHER_ID);
});

/** A tool call context as the pipeline makes it (with the call scope and its run facts). */
const callOf = (over: Partial<ToolCallContext> = {}): ToolCallContext => {
  const call: ToolCallContext = {
    orgId,
    accountId: s.accountId,
    ownerAccountId: s.accountId,
    agentId: s.agentId,
    conversationId: s.conversationId,
    rootConversationId: s.conversationId,
    callId: `call-${randomUUID().slice(0, 8)}`,
    idempotencyKey: randomUUID().replaceAll("-", "").padEnd(64, "0"),
    signal: AbortSignal.timeout(30_000),
    ...over,
  };
  attachCallScope(call, {
    runId: randomUUID(),
    step: 0,
    rootConversationId: s.conversationId,
    unattended: false,
    agentVersion: 1,
  });
  markCallLive(call);
  return call;
};

it("refuses a detached copy and a forged root before service dispatch", async () => {
  const other = await createConv(s.req, orgId, s.agentId);
  const service = vi.spyOn(k.app.get(DeviceServices), "request");
  const call = callOf({ conversationId: other });
  const request = (at: ToolCallContext) =>
    requestInOrg(CALLER, at, { service: "echo", body: new Uint8Array(), timeoutMs: 10000 });
  expect((await refusal(request({ ...callOf() }))).code).toBe("not_owner");
  expect((await refusal(request(call))).code).toBe("no_device");
  expect(service).not.toHaveBeenCalled();
});

const allowReview = () =>
  vi
    .spyOn(k.app.get(CommandReviewService), "review")
    .mockResolvedValue({ decision: "allow", by: "rule", reason: "test", rule: null });

const status = () =>
  withOrgScope(orgId, () =>
    k.app.get(DeviceServices).status(use(), ID, AbortSignal.timeout(30_000)),
  );

/** The refusal `p` rejects with, as `{ code, message }`. */
const refusal = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    expect(e).toBeInstanceOf(DeviceAccessError);
    return { code: (e as DeviceAccessError).code, message: (e as DeviceAccessError).message };
  }
  throw new Error("expected a DeviceAccessError");
};

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

describe("ctx.deviceAccess", () => {
  it.each(["takeover", "lease loss", "generation change", "missing intent"] as const)(
    "launch receipt after %s",
    async (change) => {
      allowReview();
      const sandbox = k.app.get(SandboxService);
      const dispatch = sandbox.withDeviceServices.bind(sandbox);
      const { claim, runId } = await startClaimedRun(k, raw, s.conversationId, s.accountId);
      let confirmed = false;
      const events = (action: string) =>
        db
          .selectFrom("audit_events")
          .select(["id", "detail"])
          .where("org_id", "=", orgId)
          .where("target", "=", s.deviceId)
          .where("action", "=", action)
          .execute();
      vi.spyOn(sandbox, "withDeviceServices").mockImplementation((ctx, admit, fn, signal) =>
        dispatch(
          ctx,
          admit,
          (h, p, sig, receipt) =>
            fn(h, p, sig, async (start) => {
              // The provider has confirmed a new process, and the sandbox is still held.
              confirmed = true;
              if (change === "takeover") {
                await db
                  .updateTable("runs")
                  .set({ execution_id: randomUUID() })
                  .where("id", "=", runId)
                  .execute();
                await receipt(start);
                // Replay the exact confirmation under the same lease.
                return receipt(start);
              }
              if (change === "generation change")
                await db
                  .updateTable("device_instances")
                  .set({ generation: sql<number>`generation + 1` })
                  .where("device_id", "=", s.deviceId)
                  .execute();
              if (change === "lease loss") await redis.del(`capk:sandbox-users:${s.deviceId}`);
              return receipt(change === "missing intent" ? { ...start, intentId: "-1" } : start);
            }),
          signal,
        ),
      );
      const launch = k.app.get(RunExecution).withClaim(
        claim,
        () => true,
        () => ensureServiceInOrg(CALLER, callOf(), echoServiceSpec()),
      );
      if (change === "takeover") await expect(launch).resolves.toMatchObject({ state: "running" });
      else await expect(launch).rejects.toThrow();
      expect(confirmed).toBe(true);
      const receipts = await events("device.service_started");
      if (change !== "takeover") {
        expect(receipts).toEqual([]);
        return;
      }
      const [intent] = await events("device.service_launch_authorized");
      expect(intent?.detail).toMatchObject({
        serviceId: ID,
        decision: "allow",
        argv: expect.any(Array),
        filesDigest: expect.any(String),
      });
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.detail).toMatchObject({
        intentId: String(intent?.id),
        serviceId: ID,
        startedAt: expect.any(String),
      });
    },
  );

  it.each(["device-local", "device-fake"])(
    "derives the private launch facts from the bound %s provider and recorded workspace",
    async (provider) => {
      const deviceId = randomUUID();
      const workspace = `/Users/u/.capybara/workspace/${deviceId}`;
      await db
        .insertInto("devices")
        .values({
          id: deviceId,
          org_id: orgId,
          owner_kind: "personal",
          owner_account_id: s.accountId,
          name: "Facts",
          provider,
        })
        .execute();
      const conversationId = await createConv(s.req, orgId, s.agentId);
      await db
        .updateTable("conversations")
        .set({ device_policy: "auto", device_id: deviceId })
        .where("id", "=", conversationId)
        .execute();
      // Registration is outside this test. Keep the real device lookup, owner and workspace.
      vi.spyOn(k.app.get(DeviceProviderSelection), "isOnInOrg").mockResolvedValue(true);
      const providers = k.app.get(DeviceProviders);
      const lookup = providers.forDevice.bind(providers);
      const fake = lookup("device-fake");
      if (!fake) throw Error("Missing fake device provider");
      vi.spyOn(providers, "forDevice").mockImplementation((id) =>
        id === "device-local" ? { ...fake, plugin: id } : lookup(id),
      );
      const facts = await withOrgScope(orgId, async () => {
        await k.app.get(EventLog).append(conversationId, [
          {
            type: "device_paths",
            payload: {
              permissionContextVersion: 1,
              deviceId,
              roots: { workspace, skills: "/skills", tmp: "/tmp" },
              workingRoot: workspace,
            },
          },
        ]);
        return k.app.get(ConversationDevices).reviewFacts(orgId, conversationId);
      });
      expect(facts).toMatchObject({ deviceId, workspace, deviceHome: "/Users/u" });
      if (provider === "device-local") expect(facts).toHaveProperty("localDevice", true);
      else expect(facts).not.toHaveProperty("localDevice");
    },
  );

  it("rejects oversized service file totals in process before device dispatch", async () => {
    const spec = echoServiceSpec();
    const half = new Uint8Array(32 * 1024 * 1024);
    await expect(
      ensureServiceInOrg(CALLER, callOf(), {
        ...spec,
        files: { [spec.entry]: half, "lib.js": half, extra: new Uint8Array(1) },
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message:
        "Service files total 67108865 bytes. Reduce the combined file size to 67108864 bytes or less.",
    });
  });

  it("reviews a real-layout fake device launch under the device home", async () => {
    const home = await realpath(sandboxRoot);
    await setFakeServiceMode(sandboxRoot, { localDeviceId: s.deviceId });
    const devices = k.app.get(ConversationDevices);
    const facts = devices.reviewFacts.bind(devices);
    vi.spyOn(devices, "reviewFacts").mockImplementation(async (...args) => {
      const result = await facts(...args);
      return result && { ...result, deviceHome: home, home, localDevice: true, mode: "auto" };
    });
    const call = callOf();
    const result = await ensureServiceInOrg(CALLER, call, echoServiceSpec());
    const root = join(home, ".capybara", "devices", s.deviceId);
    expect(result).toMatchObject({
      state: "running",
      stateDir: join(root, "svc", ID),
      codeDir: join(root, "svc-files", ID),
    });
    expect(callScopeOf(call)?.review).toMatchObject({
      decision: "allow",
      by: "rule",
      rule: "allow.service",
    });
  });

  it("refuses malformed service entries before review or launch", async () => {
    const review = allowReview();
    const starts = await fakeServiceStarts(sandboxRoot);
    for (const entry of ["/tmp/x", "../x", "lib/../../x", "lib//x", "lib/./x", "x\0.js"]) {
      await expect(
        ensureServiceInOrg(CALLER, callOf(), {
          ...echoServiceSpec(),
          entry,
          files: { [entry]: new Uint8Array(1) },
        }),
      ).rejects.toThrow(/Invalid device service spec/);
    }
    expect(review).not.toHaveBeenCalled();
    expect(await fakeServiceStarts(sandboxRoot)).toBe(starts);
  });

  it("ensureService runs the command review once per start and starts the service", async () => {
    const review = allowReview();
    const spec = { ...echoServiceSpec(), args: ["--title", "a b"] };
    const call = callOf();
    const first = await ensureServiceInOrg(CALLER, call, spec);
    expect(first.state).toBe("running");
    expect(review).toHaveBeenCalledTimes(1);
    // the command as it runs: node <stateDir>/<entry> <args…>, in the state directory
    expect(first.name).toBe("echo");
    expect(first.stateDir).toMatch(/\/\.svc\/fake-device-access\.echo$/);
    expect(review.mock.calls[0]?.[0]).toMatchObject({
      toolKey: "Bash",
      input: { command: `node ${first.stateDir}/echo.mjs --title 'a b'` },
      // reviewed as the declared service launch it is (allow.service), not as a dev command
      serviceEntry: `${first.stateDir}/echo.mjs`,
      workspace: first.stateDir,
      orgId,
      conversationId: s.conversationId,
      accountId: s.accountId,
      attended: true,
    });
    // the verdict is recorded on the call, the start audited
    expect(callScopeOf(call)?.review).toEqual({
      decision: "allow",
      by: "rule",
      rule: null,
      reason: "test",
    });
    const audits = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "org_id", "detail"])
      .where("action", "=", "device.service_started")
      .where("target", "=", s.deviceId)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_account_id: s.accountId, org_id: orgId });
    expect(audits[0]?.detail).toEqual({
      extension: "fake-device-access",
      service: "echo",
      serviceId: ID,
      deviceId: s.deviceId,
      argv: ["node", `${first.stateDir}/echo.mjs`, "--title", "a b"],
      decision: "allow",
      rule: null,
      reason: "start",
      intentId: expect.any(String),
      startedAt: first.startedAt,
      filesDigest: deviceServiceFilesDigest(spec.files),
    });
    // running: found, not reviewed again
    const second = await ensureServiceInOrg(CALLER, callOf(), spec);
    expect(second).toEqual(first);
    expect(review).toHaveBeenCalledTimes(1);
    // the service died since: the ifRunning ensure finds it stopped, so it is reviewed again
    await stopService(ID);
    const third = await ensureServiceInOrg(CALLER, callOf(), spec);
    expect(third.state).toBe("running");
    expect(review).toHaveBeenCalledTimes(2);
  });

  describe("a service running other files (an upgraded extension)", () => {
    const v2Of = (v1: ReturnType<typeof echoServiceSpec>) => {
      const script = new TextDecoder().decode(v1.files["echo.mjs"]);
      return { ...v1, files: { "echo.mjs": new TextEncoder().encode(`${script}\n// v2\n`) } };
    };
    const startAudits = () =>
      db
        .selectFrom("audit_events")
        .select(["detail"])
        .where("action", "=", "device.service_started")
        .where("target", "=", s.deviceId)
        .orderBy("at")
        .execute();

    it("is reviewed, restarted on the new files and audited as a roll", async () => {
      const review = allowReview();
      const v1 = echoServiceSpec();
      const first = await ensureServiceInOrg(CALLER, callOf(), v1);
      expect(first.state).toBe("running");
      const reviews = review.mock.calls.length;
      const starts = await fakeServiceStarts(sandboxRoot);
      // the same files: kept, no review
      expect(await ensureServiceInOrg(CALLER, callOf(), v1)).toEqual(first);
      expect(review).toHaveBeenCalledTimes(reviews);
      const v2 = v2Of(v1);
      const second = await ensureServiceInOrg(CALLER, callOf(), v2);
      expect(second.state).toBe("running");
      expect(second.startedAt).not.toBe(first.startedAt);
      expect(second.filesDigest).toBe(deviceServiceFilesDigest(v2.files));
      expect(review).toHaveBeenCalledTimes(reviews + 1);
      expect(await fakeServiceStarts(sandboxRoot)).toBe(starts + 1);
      // one row per start: a start, then a roll naming what it replaced
      const rows = await startAudits();
      expect(rows.map((r) => (r.detail as { reason: string }).reason)).toEqual([
        "start",
        "files_changed",
      ]);
      expect(rows[0]?.detail).toMatchObject({ filesDigest: deviceServiceFilesDigest(v1.files) });
      expect(rows[1]?.detail).toMatchObject({
        filesDigest: deviceServiceFilesDigest(v2.files),
        replacedStartedAt: first.startedAt,
        replacedFilesDigest: deviceServiceFilesDigest(v1.files),
      });
      // and it answers
      const answer = await requestInOrg(CALLER, callOf(), {
        service: "echo",
        body: new TextEncoder().encode("ping"),
        timeoutMs: 10_000,
      });
      expect(new TextDecoder().decode(answer)).toBe("ping");
    });

    it("a denied review keeps the running service as it is", async () => {
      allowReview();
      const v1 = echoServiceSpec();
      const first = await ensureServiceInOrg(CALLER, callOf(), v1);
      const starts = await fakeServiceStarts(sandboxRoot);
      vi.restoreAllMocks();
      vi.spyOn(k.app.get(CommandReviewService), "review").mockResolvedValue({
        decision: "deny",
        by: "rule",
        reason: "not now",
        rule: "deny.test",
      });
      await expect(ensureServiceInOrg(CALLER, callOf(), v2Of(v1))).rejects.toBeInstanceOf(
        ToolError,
      );
      expect(await status()).toMatchObject({ state: "running", startedAt: first.startedAt });
      expect(await fakeServiceStarts(sandboxRoot)).toBe(starts);
    });

    it("a provider that reports no digest keeps the running service (no review)", async () => {
      const review = allowReview();
      await setFakeServiceMode(sandboxRoot, { digest: false });
      const v1 = echoServiceSpec();
      const first = await ensureServiceInOrg(CALLER, callOf(), v1);
      const reviews = review.mock.calls.length;
      const starts = await fakeServiceStarts(sandboxRoot);
      expect(await ensureServiceInOrg(CALLER, callOf(), v2Of(v1))).toMatchObject({
        state: "running",
        startedAt: first.startedAt,
      });
      expect(review).toHaveBeenCalledTimes(reviews);
      expect(await fakeServiceStarts(sandboxRoot)).toBe(starts);
    });

    it("a provider that keeps the old files after the start is refused with the cause", async () => {
      allowReview();
      const v1 = echoServiceSpec();
      await ensureServiceInOrg(CALLER, callOf(), v1);
      await setFakeServiceMode(sandboxRoot, { roll: false });
      const e = await ensureServiceInOrg(CALLER, callOf(), v2Of(v1)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ToolError);
      expect((e as Error).message).toMatch(/still runs its earlier files/);
    });

    it("is kept while the service answers the roll check busy, and rolled once it is not", async () => {
      const review = allowReview();
      const v1 = echoServiceSpec();
      const first = await ensureServiceInOrg(CALLER, callOf(), v1);
      const reviews = review.mock.calls.length;
      await writeFile(join(first.stateDir, "busy"), "takeover");
      const v2 = v2Of(v1);
      expect(await ensureServiceInOrg(CALLER, callOf(), v2)).toEqual(first);
      expect(review).toHaveBeenCalledTimes(reviews);
      await rm(join(first.stateDir, "busy"));
      const rolled = await ensureServiceInOrg(CALLER, callOf(), v2);
      expect(rolled.startedAt).not.toBe(first.startedAt);
      expect(rolled.filesDigest).toBe(deviceServiceFilesDigest(v2.files));
    });

    it("a busy answer holds a roll for an hour at most", async () => {
      allowReview();
      const v1 = echoServiceSpec();
      const first = await ensureServiceInOrg(CALLER, callOf(), v1);
      await writeFile(join(first.stateDir, "busy"), "a handoff nobody ends");
      const v2 = v2Of(v1);
      expect(await ensureServiceInOrg(CALLER, callOf(), v2)).toEqual(first);
      // the first busy answer, as if it came an hour ago
      const key = `capk:device-service-roll-held:${s.deviceId}:${ID}:${deviceServiceFilesDigest(v2.files)}`;
      expect(await redis.hget(key, "first")).not.toBeNull();
      expect(await redis.pttl(key)).toBeGreaterThan(0);
      await redis.hset(key, "first", String(Date.now() - 60 * 60_000 - 1));
      const rolled = await ensureServiceInOrg(CALLER, callOf(), v2);
      expect(rolled.startedAt).not.toBe(first.startedAt);
      expect(rolled.filesDigest).toBe(deviceServiceFilesDigest(v2.files));
    });

    it("a takeover that begins during the review still holds the roll", async () => {
      const v1 = echoServiceSpec();
      allowReview();
      const first = await ensureServiceInOrg(CALLER, callOf(), v1);
      vi.restoreAllMocks();
      // the person takes over while the review runs
      vi.spyOn(k.app.get(CommandReviewService), "review").mockImplementation(async () => {
        await writeFile(join(first.stateDir, "busy"), "takeover");
        return { decision: "allow", by: "rule", reason: "test", rule: null };
      });
      const starts = await fakeServiceStarts(sandboxRoot);
      expect(await ensureServiceInOrg(CALLER, callOf(), v2Of(v1))).toMatchObject({
        state: "running",
        startedAt: first.startedAt,
      });
      expect(await fakeServiceStarts(sandboxRoot)).toBe(starts);
    });

    it("is never rolled to the files of an instance that is not the current one", async () => {
      const review = allowReview();
      const v1 = echoServiceSpec();
      const v2 = v2Of(v1);
      const running = await ensureServiceInOrg(CALLER, callOf(), v2);
      const reviews = review.mock.calls.length;
      // a draining instance (its successor is loaded) asks with its older files
      const draining: DeviceAccessCaller = { ...CALLER, superseded: () => true };
      expect(await ensureServiceInOrg(draining, callOf(), v1)).toEqual(running);
      // an instance of another package than the one this replica runs now
      const otherPackage: DeviceAccessCaller = { ...CALLER, sha256: "0".repeat(64) };
      expect(await ensureServiceInOrg(otherPackage, callOf(), v1)).toEqual(running);
      expect(review).toHaveBeenCalledTimes(reviews);
    });
  });

  it("a provider that cannot be reached reaches the extension as the sandbox tools say it", async () => {
    allowReview();
    const services = k.app.get(DeviceServices);
    const down = new SandboxProviderUnreachableError(
      "connect",
      new Error("connect ECONNREFUSED 127.0.0.1:2375"),
    );
    vi.spyOn(services, "ensure").mockRejectedValue(down);
    await expect(ensureServiceInOrg(CALLER, callOf(), echoServiceSpec())).rejects.toMatchObject({
      name: "ToolError",
      message: SANDBOX_UNREACHABLE_TEXT,
    });
    vi.spyOn(services, "request").mockRejectedValue(down);
    await expect(
      requestInOrg(CALLER, callOf(), {
        service: "echo",
        body: new Uint8Array(1),
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ name: "ToolError", message: SANDBOX_UNREACHABLE_TEXT });
  });

  it("two extensions declaring the same service name run and reach separate services", async () => {
    allowReview();
    const starts = await fakeServiceStarts(sandboxRoot);
    const mine = await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    const theirs = await ensureServiceInOrg(OTHER, callOf(), echoServiceSpec());
    // each extension sees its own name; the provider keyed them apart
    expect(mine.name).toBe("echo");
    expect(theirs.name).toBe("echo");
    expect(theirs.stateDir).not.toBe(mine.stateDir);
    expect(await fakeServiceStarts(sandboxRoot)).toBe(starts + 2);
    const startLines = (await readFakeSandboxOps(sandboxRoot))
      .filter((l) => l[0] === "service-start")
      .map((l) => l[2]);
    expect(startLines.slice(-2)).toEqual([ID, OTHER_ID]);
    // stopping one leaves the other running and reachable
    await stopService(OTHER_ID);
    expect((await status())?.state).toBe("running");
    const answer = await requestInOrg(CALLER, callOf(), {
      service: "echo",
      body: new TextEncoder().encode("ping"),
      timeoutMs: 5_000,
    });
    expect(new TextDecoder().decode(answer)).toContain("ping");
    await expect(
      requestInOrg(OTHER, callOf(), {
        service: "echo",
        body: new TextEncoder().encode("ping"),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/not running/);
  });

  it("the launch is reviewed at the service's code directory when the provider reports one", async () => {
    const review = allowReview();
    const services = k.app.get(DeviceServices);
    const original = services.ensure.bind(services);
    const codeDir = "/opt/device/svc-files/echo";
    // a provider keeping code apart from state reports codeDir on every status
    const spy = vi
      .spyOn(services, "ensure")
      .mockImplementation(async (...args) => ({ ...(await original(...args)), codeDir }));
    try {
      const status = await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
      expect(status.codeDir).toBe(codeDir);
      expect(review.mock.calls[0]?.[0]).toMatchObject({
        input: { command: `node ${codeDir}/echo.mjs` },
        // the working directory stays the state directory
        workspace: status.stateDir,
      });
    } finally {
      spy.mockRestore();
      await stopService(ID);
    }
  });

  it("the env reaches the review as `env K=V`, and a spec that would change what runs is refused", async () => {
    const review = allowReview();
    const withEnv = { ...echoServiceSpec(), env: { MODE: "a b" } };
    const status = await ensureServiceInOrg(CALLER, callOf(), withEnv);
    expect(review.mock.calls[0]?.[0]).toMatchObject({
      input: { command: `env 'MODE=a b' node ${status.stateDir}/echo.mjs` },
    });
    review.mockClear();
    for (const bad of [
      {
        ...echoServiceSpec(),
        files: { ...echoServiceSpec().files, "../x.mjs": new Uint8Array(1) },
      },
      { ...echoServiceSpec(), env: { NODE_OPTIONS: "--require /tmp/x.js" } },
    ]) {
      await expect(ensureServiceInOrg(CALLER, callOf(), bad)).rejects.toThrow(
        /Invalid device service spec/,
      );
    }
    expect(review).not.toHaveBeenCalled();
  });

  it("review refusal fails closed", async () => {
    for (const decision of ["ask", "deny"] as const) {
      const review = vi
        .spyOn(k.app.get(CommandReviewService), "review")
        .mockResolvedValue({ decision, by: "rule", reason: "not this", rule: "ask.test" });
      const call = callOf();
      await expect(ensureServiceInOrg(CALLER, call, echoServiceSpec())).rejects.toThrow(
        /command review did not allow/,
      );
      expect(review).toHaveBeenCalledTimes(1);
      expect((await status())?.state).toBe("stopped");
      // the refusal is the call's review record (an ask nobody can answer here is a deny)
      expect(callScopeOf(call)?.review).toEqual({
        decision: "deny",
        by: "rule",
        rule: "ask.test",
        reason: "not this",
      });
      review.mockRestore();
    }
    // and it reaches the tool_result's review record through the extension's own ctx
    vi.spyOn(k.app.get(CommandReviewService), "review").mockResolvedValue({
      decision: "deny",
      by: "rule",
      reason: "not this",
      rule: "deny.test",
    });
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:${ECHO_TOOL}:${JSON.stringify({ text: "hello" })}`,
    );
    await waitForTerminal(db, s.conversationId, 1, 30_000);
    const [r] = ofType(await eventsOf(db, s.conversationId), "tool_result").map((e) => e.payload);
    expect(r?.isError).toBe(true);
    expect(r?.content).toMatch(/command review did not allow/);
    expect(r?.review).toEqual({
      decision: "deny",
      by: "rule",
      rule: "deny.test",
      reason: "not this",
    });
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "device.service_started")
        .where("target", "=", s.deviceId)
        .execute(),
    ).toEqual([]);
  });

  it("a launch another call started during the review is not audited as this call's start", async () => {
    const services = k.app.get(DeviceServices);
    // while this call is being reviewed, another call starts the service
    vi.spyOn(k.app.get(CommandReviewService), "review").mockImplementation(async () => {
      await withOrgScope(orgId, () =>
        services.ensure(use(), { ...echoServiceSpec(), name: ID }, AbortSignal.timeout(30_000)),
      );
      return { decision: "allow", by: "rule", reason: "test", rule: null };
    });
    const status = await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    expect(status.state).toBe("running");
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "device.service_started")
        .where("target", "=", s.deviceId)
        .execute(),
    ).toEqual([]);
  });

  it("non-owner trigger is refused", async () => {
    const review = allowReview();
    // a run another member triggered in the owner's conversation
    const call = callOf({ accountId: other.accountId });
    for (const attempt of [
      () => ensureServiceInOrg(CALLER, call, echoServiceSpec()),
      () =>
        requestInOrg(CALLER, call, { service: "echo", body: new Uint8Array(1), timeoutMs: 1000 }),
      () => access.reportBlockedHosts(CALLER, call, [{ host: "example.org", layer: "device" }]),
    ]) {
      expect(await refusal(attempt)).toEqual({
        code: "not_owner",
        message: "Browser tools only run for the conversation's owner on their own device.",
      });
    }
    expect(DEVICE_ACCESS_NOT_OWNER_TEXT).toBe(
      "Browser tools only run for the conversation's owner on their own device.",
    );
    expect(review).not.toHaveBeenCalled();
    expect(callScopeOf(call)?.blocked).toBeNull();
  });

  it("a call whose root conversation belongs to someone else is refused", async () => {
    const review = allowReview();
    // a sub-agent tree rooted in another member's conversation (a group's), trigger == owner field
    const otherReq = await session(k, other.login);
    const otherConv = await createConv(otherReq, orgId, await createAgent(otherReq, orgId));
    const call: ToolCallContext = {
      orgId,
      accountId: s.accountId,
      ownerAccountId: s.accountId,
      agentId: s.agentId,
      conversationId: s.conversationId,
      rootConversationId: s.conversationId,
      callId: "group-call",
      signal: AbortSignal.timeout(30_000),
    };
    attachCallScope(call, {
      runId: randomUUID(),
      step: 0,
      rootConversationId: otherConv,
      unattended: false,
      agentVersion: 1,
    });
    expect(await refusal(ensureServiceInOrg(CALLER, call, echoServiceSpec()))).toEqual({
      code: "not_owner",
      message: DEVICE_ACCESS_NOT_OWNER_TEXT,
    });
    expect(review).not.toHaveBeenCalled();
  });

  it("a scope naming another org than the conversation's is refused", async () => {
    expect(
      (
        await refusal(
          streamTicketInOrg(CALLER, {
            orgId: randomUUID(),
            conversationId: s.conversationId,
            accountId: s.accountId,
            service: "echo",
          }),
        )
      ).code,
    ).toBe("no_device");
  });

  it("undeclared service name is refused", async () => {
    const review = allowReview();
    const spec = { ...echoServiceSpec(), name: "other" };
    expect((await refusal(ensureServiceInOrg(CALLER, callOf(), spec))).code).toBe(
      "service_not_declared",
    );
    expect(
      (
        await refusal(
          requestInOrg(CALLER, callOf(), {
            service: "other",
            body: new Uint8Array(1),
            timeoutMs: 1000,
          }),
        )
      ).code,
    ).toBe("service_not_declared");
    expect(
      (
        await refusal(
          streamTicketInOrg(CALLER, {
            orgId,
            conversationId: s.conversationId,
            accountId: s.accountId,
            service: "other",
          }),
        )
      ).code,
    ).toBe("service_not_declared");
    expect(review).not.toHaveBeenCalled();
  });

  it("request round-trips to the echo service", async () => {
    allowReview();
    // through the extension's own ctx: the fixture's echo tool starts the service and asks it
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:${ECHO_TOOL}:${JSON.stringify({ text: "hello device" })}`,
    );
    await waitForTerminal(db, s.conversationId, 1, 30_000);
    const [r] = ofType(await eventsOf(db, s.conversationId), "tool_result").map((e) => e.payload);
    expect(r?.isError).toBeFalsy();
    expect(r?.content).toBe("hello device");
    // the launch's review is recorded with the call's result, as a reviewed Bash call's is
    expect(r?.review).toEqual({ decision: "allow", by: "rule", rule: null, reason: "test" });
    // and directly, once running
    const direct = callOf();
    const answer = await requestInOrg(CALLER, direct, {
      service: "echo",
      body: new TextEncoder().encode("again"),
      timeoutMs: 10_000,
    });
    expect(new TextDecoder().decode(answer)).toBe("again");
    // the call reached the service: a later timeout never claims nothing was sent
    expect(callScopeOf(direct)?.reached).toBe(true);
  });

  it("a refusal reaches the model as its own actionable text", async () => {
    // the conversation's device was deleted: the extension's call is refused with no_device
    await db
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", s.deviceId)
      .execute();
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:${ECHO_TOOL}:${JSON.stringify({ text: "hello device" })}`,
    );
    await waitForTerminal(db, s.conversationId, 1, 30_000);
    const [r] = ofType(await eventsOf(db, s.conversationId), "tool_result").map((e) => e.payload);
    expect(r?.isError).toBe(true);
    expect(r?.content).toBe("This device does not exist or was deleted.");
  });

  it("reportBlockedHosts lands in the call scope", async () => {
    allowReview();
    const device = (host: string) => ({ host, layer: "device" as const });
    // before any service call of this call: no device named (the pipeline asks about the
    // conversation's)
    const before = callOf();
    access.reportBlockedHosts(CALLER, before, [device("example.org")], {
      url: "https://example.org/a",
    });
    expect(callScopeOf(before)?.blocked).toEqual({
      deviceId: null,
      hosts: new Map([["example.org", "device"]]),
      url: "https://example.org/a",
      loopback: null,
    });
    // after the call's service calls: the device they resolved; reports accumulate
    const call = callOf();
    await ensureServiceInOrg(CALLER, call, echoServiceSpec());
    access.reportBlockedHosts(CALLER, call, [device("example.org")]);
    access.reportBlockedHosts(CALLER, call, [device("cdn.example.org")], {
      url: "https://example.org/b",
    });
    const blocked = callScopeOf(call)?.blocked;
    expect(blocked?.deviceId).toBe(s.deviceId);
    expect(blocked?.hosts).toEqual(
      new Map([
        ["example.org", "device"],
        ["cdn.example.org", "device"],
      ]),
    );
    expect(blocked?.url).toBe("https://example.org/b");
    // a context the pipeline did not make gets a scope attached
    const bare: ToolCallContext = {
      orgId,
      accountId: s.accountId,
      ownerAccountId: s.accountId,
      agentId: s.agentId,
      conversationId: s.conversationId,
      rootConversationId: s.conversationId,
      callId: "bare",
      signal: AbortSignal.timeout(30_000),
    };
    expect(callScopeOf(bare)).toBeNull();
    access.reportBlockedHosts(CALLER, bare, [device("example.org")]);
    expect(callScopeOf(bare)?.blocked?.hosts).toEqual(new Map([["example.org", "device"]]));
  });

  it("reportBlockedHosts keeps the most restrictive layer of a host and drops malformed entries", () => {
    const call = callOf();
    // a private-resolving name the proxy refused for its address; a later device-layer report of
    // the same host (another spelling) never makes it grantable again
    access.reportBlockedHosts(CALLER, call, [{ host: "intranet.example.org", layer: "address" }]);
    access.reportBlockedHosts(CALLER, call, [
      { host: "Intranet.Example.org.", layer: "device" },
      { host: "cdn.example.org", layer: "unknown" },
      { host: "cdn.example.org", layer: "device" },
      // malformed: dropped
      "bare.example.org" as never,
      { host: "", layer: "device" },
      { host: "odd.example.org", layer: "nope" } as never,
    ]);
    expect(callScopeOf(call)?.blocked?.hosts).toEqual(
      new Map([
        ["intranet.example.org", "address"],
        ["cdn.example.org", "device"],
      ]),
    );
  });

  it("refuses viewer minting outside the exact authenticated invocation and live binding", async () => {
    const scope = { orgId, accountId: s.accountId, conversationId: s.conversationId };
    const pair = await viewerSession(k.app, redis, scope);
    const key = `capk:viewer-binding:${pair.binding}`;
    const original = JSON.parse((await redis.get(key)) as string);
    const elsewhere = await viewerSession(k.app, redis, { ...scope, accountId: other.accountId });
    const issue = () => mintTicketInOrg(scope, "echo", CALLER);
    const wrongConversation = await viewerSession(k.app, redis, {
      ...scope,
      conversationId: randomUUID(),
    });
    expect((await refusal(wrongConversation.run(issue))).code).toBe("not_owner");
    await pair.run(async () => {
      const viewer = currentViewer();
      expect(await viewerBinding(redis, scope, "another", viewer)).toBeNull();
      expect(
        await viewerBinding(
          redis,
          { ...scope, accountId: other.accountId },
          CALLER.extension,
          viewer,
        ),
      ).toBeNull();
      expect(
        await viewerBinding(redis, { ...scope, orgId: randomUUID() }, CALLER.extension, viewer),
      ).toBeNull();
      // no viewer passed: nothing is read from the request
      expect(await viewerBinding(redis, scope, CALLER.extension, null)).toBeNull();
      expect((await issue()).id).toBeTruthy();
    });
    for (const mismatch of [
      { contribution: "different" },
      { accountId: other.accountId },
      { orgId: randomUUID() },
      { conversationId: randomUUID() },
      { extension: "other" },
      { sessionId: elsewhere.sessionId },
      { exp: 1 },
    ]) {
      await redis.set(key, JSON.stringify({ ...original, ...mismatch }), "EX", 60);
      expect((await refusal(pair.run(issue))).code).toBe("not_owner");
    }
    await redis.del(key);
    expect((await refusal(pair.run(issue))).code).toBe("not_owner");
  });

  it("bounds both the viewer URL expiry and Redis lifetime by the remaining proof lifetime", async () => {
    const scope = { orgId, accountId: s.accountId, conversationId: s.conversationId };
    const exp = Math.floor(Date.now() / 1000) + 25;
    const pair = await viewerSession(k.app, redis, scope, exp);
    const before = Date.now();
    const minted = await pair.run(() => mintTicketInOrg(scope, "echo", CALLER));
    const ttl = await redis.pttl(DEVICE_STREAM_TICKET_PREFIX + minted.id);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(exp * 1000 - before);
    expect(Date.parse(minted.expiresAt)).toBe(exp * 1000);
  });

  it("streamTicket refuses a non-owner and mints a single-use 60 s ticket", async () => {
    const scope = { orgId, conversationId: s.conversationId, service: "echo" };
    expect(
      await refusal(streamTicketInOrg(CALLER, { ...scope, accountId: other.accountId })),
    ).toEqual({ code: "not_owner", message: DEVICE_ACCESS_NOT_OWNER_TEXT });
    const before = Date.now();
    const exact = { orgId, conversationId: s.conversationId, accountId: s.accountId };
    expect((await refusal(streamTicketInOrg(CALLER, { ...exact, service: "echo" }))).code).toBe(
      "not_owner",
    );
    const pair = await viewerSession(k.app, redis, exact);
    const minted = await pair.run(() =>
      mintTicketInOrg(
        { orgId, conversationId: s.conversationId, accountId: s.accountId },
        "echo",
        CALLER,
      ),
    );
    expect(minted.id).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(minted.url).toBe(`https://capybara.example.com/device/stream?ticket=${minted.id}`);
    const expires = Date.parse(minted.expiresAt);
    expect(expires).toBeGreaterThanOrEqual(before + 59_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 60_000);
    const key = `${DEVICE_STREAM_TICKET_PREFIX}${minted.id}`;
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    expect(JSON.parse((await redis.get(key)) as string)).toEqual({
      binding: pair.binding,
      sessionId: pair.sessionId,
      proofHash: expect.any(String),
      proofExp: expect.any(Number),
      orgId,
      accountId: s.accountId,
      conversationId: s.conversationId,
      rootConversationId: s.conversationId,
      deviceId: s.deviceId,
      providerName: "device-fake",
      service: "echo",
      extension: "fake-device-access",
    });
    // single use: taken once, then gone
    expect((await access.takeTicket(minted.id, pair.viewerProof))?.deviceId).toBe(s.deviceId);
    expect(await access.takeTicket(minted.id, pair.viewerProof)).toBeNull();
    // the ctx form answers the URL and the expiry only
    const viaCtx = await pair.run(() =>
      streamTicketInOrg(CALLER, { ...scope, accountId: s.accountId }),
    );
    expect(Object.keys(viaCtx).sort()).toEqual(["expiresAt", "url"]);
  });

  it("addNetworkHosts checks ownership and refuses per-device changes without an audit", async () => {
    expect(
      await refusal(
        addNetworkHostsInOrg(CALLER, {
          orgId,
          conversationId: s.conversationId,
          accountId: other.accountId,
          hosts: ["example.org"],
        }),
      ),
    ).toEqual({ code: "not_owner", message: DEVICE_ACCESS_NOT_OWNER_TEXT });
    const settings = () =>
      db.selectFrom("orgs").select("settings").where("id", "=", orgId).executeTakeFirstOrThrow();
    const before = await settings();
    for (const host of ["a.dev", "example.org", "outside.example"]) {
      await expect(
        addNetworkHostsInOrg(CALLER, {
          orgId,
          conversationId: s.conversationId,
          accountId: s.accountId,
          hosts: [host],
        }),
      ).rejects.toMatchObject({ name: "ApiError", code: "device.network_not_allowed" });
    }
    expect(await settings()).toEqual(before);
    const audits = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "action", "detail"])
      .where("target", "=", s.deviceId)
      .where("action", "=", "device.network_changed")
      .execute();
    expect(audits).toEqual([]);
  });

  it("addNetworkHosts still rejects a wildcard before resolving the device", async () => {
    await expect(
      addNetworkHostsInOrg(CALLER, {
        orgId,
        conversationId: randomUUID(),
        accountId: s.accountId,
        hosts: ["example.org", "*.example.org"],
      }),
    ).rejects.toThrow(/exact host names/);
  });

  it("a refused host addition neither refreshes a running service nor restarts a stopped one", async () => {
    allowReview();
    const ifRunning = async () =>
      (await readFakeSandboxOps(sandboxRoot)).filter(
        (l) => l[0] === "service-if-running" && l[2] === ID,
      );
    const scope = { orgId, conversationId: s.conversationId, accountId: s.accountId };
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    const before = await ifRunning();
    const rules = await readFakeServiceRules(sandboxRoot);
    const starts = await fakeServiceStarts(sandboxRoot);
    const check = async (host: string) => {
      await expect(addNetworkHostsInOrg(CALLER, { ...scope, hosts: [host] })).rejects.toMatchObject(
        { code: "device.network_not_allowed" },
      );
      expect(await ifRunning()).toEqual(before);
      expect(await readFakeServiceRules(sandboxRoot)).toEqual(rules);
      expect(await fakeServiceStarts(sandboxRoot)).toBe(starts);
    };
    await check("example.org");
    await stopService(ID);
    await check("cdn.example.org");
    expect((await status())?.state).toBe("stopped");
  });

  it("a launch reviewed in a round that asks for input keeps its review record and refused hosts", async () => {
    allowReview();
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tool:${HANDOFF_TOOL}:${JSON.stringify({ service: true, blocked: ["example.org"] })}`,
    );
    const q = await waitFor(
      async () =>
        db
          .selectFrom("questions")
          .select(["id", "call_id"])
          .where("conversation_id", "=", s.conversationId)
          .where("status", "=", "pending")
          .executeTakeFirst(),
      15_000,
      "a pending question",
    );
    expect(await fakeServiceStarts(sandboxRoot)).toBeGreaterThan(0);
    await answerHandoffInOrg(CALLER, {
      orgId,
      conversationId: s.conversationId,
      accountId: s.accountId,
      callId: q.call_id,
      handoffConversationId: s.conversationId,
      done: true,
    });
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const events = await eventsOf(db, s.conversationId);
    expect(ofType(events, "approval_requested")).toEqual([]);
    expect(
      ofType(events, "network_blocked").map((e) => e.payload.hosts.map((h) => h.host)),
    ).toEqual([["example.org"]]);
    expect(
      await db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", s.conversationId)
        .where("kind", "=", "network")
        .execute(),
    ).toEqual([]);
    const [r, ...rest] = ofType(events, "tool_result").map((e) => e.payload);
    expect(rest).toEqual([]);
    expect(r?.content).toContain("example.org was blocked by this device's network policy");
    expect(r?.content).toMatch(/done: true/);
    expect(r?.review).toEqual({ decision: "allow", by: "rule", rule: null, reason: "test" });
  });

  it("answerHandoff answers the call's question with done=true", async () => {
    await postMessage(s.req, orgId, s.conversationId, `tool:${HANDOFF_TOOL}:{}`);
    const q = await waitFor(
      async () =>
        db
          .selectFrom("questions")
          .select(["id", "call_id", "status"])
          .where("conversation_id", "=", s.conversationId)
          .where("status", "=", "pending")
          .executeTakeFirst(),
      15_000,
      "a pending question",
    );
    const scope = {
      orgId,
      conversationId: s.conversationId,
      callId: q.call_id,
      handoffConversationId: s.conversationId,
      done: true,
    };
    expect(
      await refusal(answerHandoffInOrg(CALLER, { ...scope, accountId: other.accountId })),
    ).toEqual({ code: "not_owner", message: DEVICE_ACCESS_NOT_OWNER_TEXT });
    // a question another extension's tool raised is not this extension's to answer
    const raw = await db
      .selectFrom("questions")
      .select("spec")
      .where("id", "=", q.id)
      .executeTakeFirstOrThrow();
    const spec = raw.spec as Record<string, unknown>;
    const setKey = (toolKey: unknown) =>
      db
        .updateTable("questions")
        .set({ spec: JSON.stringify({ ...spec, toolKey }) })
        .where("id", "=", q.id)
        .execute();
    await setKey("plugin__other-ext__handoff");
    await expect(
      answerHandoffInOrg(CALLER, { ...scope, accountId: s.accountId }),
    ).rejects.toMatchObject({ code: "question.not_found" });
    await setKey(spec.toolKey);
    await answerHandoffInOrg(CALLER, { ...scope, accountId: s.accountId });
    const after = await db
      .selectFrom("questions")
      .select(["status", "answer"])
      .where("id", "=", q.id)
      .executeTakeFirstOrThrow();
    expect(after.status).toBe("answered");
    expect(after.answer).toEqual({ done: true });
    await waitForTerminal(db, s.conversationId, 1, 20_000);
    const results = ofType(await eventsOf(db, s.conversationId), "tool_result");
    expect(results.at(-1)?.payload.content).toBe("done: true");
  });
});

/**
 * `answerHandoff` from the root's panel (browser tab ownership spec §5, ruling 11): the question
 * a sub-agent's tool call raised lives in the sub-agent's conversation, named by
 * `handoffConversationId`; only the scope conversation and its descendants are answerable.
 */
describe("ctx.deviceAccess in a watcher's scope and ifRunning (browser long waits spec §5.3)", () => {
  /** A watcher's call context: the call scope marked `watch`. */
  const watchCallOf = (): ToolCallContext => {
    const call = callOf();
    attachCallScope(
      call,
      {
        runId: randomUUID(),
        step: 0,
        rootConversationId: s.conversationId,
        unattended: false,
        agentVersion: 1,
      },
      { watch: true },
    );
    markCallLive(call);
    return call;
  };
  const ask = (call: ToolCallContext, ifRunning?: boolean) =>
    requestInOrg(CALLER, call, {
      service: "echo",
      body: new TextEncoder().encode("ping"),
      timeoutMs: 10_000,
      ...(ifRunning !== undefined && { ifRunning }),
    });
  const instance = () =>
    db
      .selectFrom("device_instances")
      .select(["status", "last_used_at"])
      .where("device_id", "=", s.deviceId)
      .executeTakeFirst();

  it("a request on a device without an instance rejects not_running and creates nothing", async () => {
    expect((await refusal(ask(watchCallOf()))).code).toBe("not_running");
    expect((await refusal(ask(callOf(), true))).code).toBe("not_running");
    expect(await instance()).toBeUndefined();
  });

  it("a request on a suspended device rejects not_running and resumes nothing", async () => {
    allowReview();
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    // past every idle and running limit: the sweep suspends it
    await k.app.get(SandboxService).suspendIdle(new Date(Date.now() + 30 * 24 * 3_600_000));
    expect((await instance())?.status).toBe("suspended");
    expect((await refusal(ask(watchCallOf()))).code).toBe("not_running");
    // a handler's own ifRunning request behaves the same
    expect((await refusal(ask(callOf(), true))).code).toBe("not_running");
    expect((await instance())?.status).toBe("suspended");
  });

  it("a request on a running device answers and counts as its use", async () => {
    allowReview();
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    const before = (await instance())?.last_used_at as Date;
    const answer = await ask(watchCallOf());
    expect(new TextDecoder().decode(answer)).toBe("ping");
    const after = (await instance())?.last_used_at as Date;
    expect(after.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it("a stopped service on a running instance rejects not_running and starts nothing", async () => {
    allowReview();
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    await stopService(ID);
    expect((await refusal(ask(watchCallOf()))).code).toBe("not_running");
    expect((await status())?.state).not.toBe("running");
  });

  it("a watcher's request binds no device to an unbound conversation", async () => {
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: null })
      .where("id", "=", s.conversationId)
      .execute();
    expect((await refusal(ask(watchCallOf()))).code).toBe("not_running");
    const conv = await db
      .selectFrom("conversations")
      .select("device_id")
      .where("id", "=", s.conversationId)
      .executeTakeFirstOrThrow();
    expect(conv.device_id).toBeNull();
  });

  it("ensureService is refused in a watcher's scope", async () => {
    const review = allowReview();
    await expect(ensureServiceInOrg(CALLER, watchCallOf(), echoServiceSpec())).rejects.toThrow(
      /not allowed in a tool watcher/,
    );
    expect(review).not.toHaveBeenCalled();
  });

  it("refused hosts reported in a watcher's scope are dropped", () => {
    const call = watchCallOf();
    access.reportBlockedHosts(CALLER, call, [{ host: "x.dev", layer: "device" }]);
    expect(callScopeOf(call)?.blocked).toBeNull();
  });
});

/**
 * A viewer's panel request (5.1e PR 3b'): `request` with the viewer's own scope instead of a tool
 * call, only inside a unary route of that verified viewer, against the real backend, in process
 * (the ctx's caller from the request) and brokered for an isolated child (#2275 F1).
 */
describe("ctx.deviceAccess.request with a viewer scope in a route (5.1e PR 3b')", () => {
  const scopeOf = () => ({ orgId, accountId: s.accountId, conversationId: s.conversationId });
  const ping = { service: "echo", body: new TextEncoder().encode("ping"), timeoutMs: 10_000 };
  /** The caller the in-process ctx builds for a call made in the current request. */
  const inRoute = (): DeviceAccessCaller => {
    const routeDeadline = currentRouteDeadline();
    const routeSignal = currentRouteSignal();
    return {
      ...CALLER,
      viewer: currentViewer() ?? null,
      ...(routeDeadline !== undefined && { routeDeadline }),
      ...(routeSignal !== undefined && { routeSignal }),
    };
  };
  const ask = (caller: DeviceAccessCaller, at: DeviceAccessScope) =>
    withOrgScope(at.orgId, () => access.request(caller, at, ping));
  const unary = () => ({ deadline: performance.now() + DEVICE_ACCESS_ROUTE_BUDGET_MS });
  const running = async () => {
    allowReview();
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
  };

  it("answers in process, inside the viewer's unary route", async () => {
    await running();
    const pair = await viewerSession(k.app, redis, scopeOf());
    const answer = await pair.run(() => ask(inRoute(), scopeOf()), unary());
    expect(new TextDecoder().decode(answer)).toBe("ping");
  });

  it("answers through the isolated broker on the host's scope, with the real backend", async () => {
    await running();
    const pair = await viewerSession(k.app, redis, scopeOf());
    const brokerCtx = { log: createLogger("info", { write: () => {} }) } as never;
    // the revision's route ctx, as `deviceAccessFor(route)` builds it: the route's viewer and
    // deadline in the caller
    setRouteDeviceAccess(brokerCtx, (route) => {
      const caller = { ...CALLER, viewer: route.viewer, routeDeadline: route.deadline };
      return {
        request: (at: DeviceAccessScope | ToolCallContext, req: typeof ping) =>
          access.request(caller, at, req),
        streamTicket: (at: DeviceAccessScope & { service: string }) =>
          access.streamTicket(caller, at),
      } as never;
    });
    const broker = createIsolatedBroker({
      ctx: brokerCtx,
      modelUploadBudget: new CodecSinkBudget(1024 * 1024),
      observer: new IsolationObserver("fake-device-access", "test", () => "other"),
      plugin: "fake-device-access",
      current: () => true,
      network: async () => false,
      effects: () => ({}) as never,
      keys: () => {
        throw new Error("No keyring in this fixture");
      },
    });
    const scope = scopeOf();
    await pair.run(async () => {
      const invocation = {
        mode: "org",
        orgId,
        role: "api",
        cleanup: new Set(),
        signal: new AbortController().signal,
        route: routeScopeOf(
          {
            access: "embed",
            scope: "org",
            ...scope,
            role: "member",
            contribution: "viewer",
            exp: Math.floor(Date.now() / 1000) + 300,
            config: {},
          } as never,
          "unary",
        ),
      } as unknown as Invocation;
      const dispatch = (method: string, frame: Record<string, unknown>, bytes?: Uint8Array) =>
        withOrgScope(orgId, () =>
          broker(
            `broker.deviceAccess.route.${method}`,
            bytes === undefined ? [{ scope, ...frame }] : [{ scope, ...frame }, bytes],
            invocation,
            new AbortController().signal,
          ),
        );
      const message =
        "Set the device service request timeout to an integer from 1 through 600000 ms.";
      await expect(
        withOrgScope(orgId, () => access.request(inRoute(), scope, { ...ping, timeoutMs: 600001 })),
      ).rejects.toMatchObject({ code: "invalid_request", message });
      expect(
        await dispatch("request", { service: "echo", timeoutMs: 600001 }, ping.body),
      ).toMatchObject({ ok: false, error: { code: "invalid_request", message } });
      const reply = await dispatch("request", { service: "echo", timeoutMs: 10_000 }, ping.body);
      expect(reply).toBeInstanceOf(RpcByteChunk);
      expect(new TextDecoder().decode((reply as RpcByteChunk).bytes)).toBe("ping");
      // a scope method crosses the same way
      expect(await dispatch("streamTicket", { service: "echo" })).toMatchObject({
        ok: true,
        value: { url: expect.stringContaining("ticket=") },
      });
    }, unary());
  });

  it("refuses outside a route, without a viewer, with any differing field, or a lapsed binding", async () => {
    await running();
    const scope = scopeOf();
    const pair = await viewerSession(k.app, redis, scope);
    // a scope from a job, a tool handler or a stream route: no route deadline
    expect((await refusal(ask(CALLER, scope))).code).toBe("not_owner");
    expect((await refusal(pair.run(() => ask(inRoute(), scope)))).code).toBe("not_owner");
    // a unary route without a verified viewer
    const { viewer: _none, ...noViewer } = await pair.run(async () => inRoute(), unary());
    expect(
      (await refusal(ask({ ...noViewer, routeDeadline: performance.now() + 10_000 }, scope))).code,
    ).toBe("not_owner");
    // each scope field must be the viewer's own
    for (const changed of [
      { orgId: randomUUID() },
      { accountId: other.accountId },
      { conversationId: randomUUID() },
    ])
      expect(
        (await refusal(pair.run(() => ask(inRoute(), { ...scope, ...changed }), unary()))).code,
      ).toBe("not_owner");
    // the viewer's binding has lapsed
    const key = `capk:viewer-binding:${pair.binding}`;
    const record = JSON.parse((await redis.get(key)) as string);
    await redis.set(key, JSON.stringify({ ...record, exp: 1 }), "EX", 60);
    expect((await refusal(pair.run(() => ask(inRoute(), scope), unary()))).code).toBe("not_owner");
    // a spent route budget sends nothing
    await redis.set(key, JSON.stringify(record), "EX", 60);
    expect(
      (await refusal(pair.run(() => ask(inRoute(), scope), { deadline: performance.now() - 1 })))
        .code,
    ).toBe("not_running");
  });

  it("stops as soon as the route's client leaves (#2275 D1)", async () => {
    await running();
    const services = k.app.get(DeviceServices);
    let seen: AbortSignal | undefined;
    const held = vi.spyOn(services, "request").mockImplementation(
      (_use, _name, _body, _ms, signal) =>
        new Promise((_resolve, reject) => {
          seen = signal;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    try {
      const pair = await viewerSession(k.app, redis, scopeOf());
      const client = new AbortController();
      const asked = pair.run(() => ask(inRoute(), scopeOf()), {
        ...unary(),
        signal: client.signal,
      });
      await vi.waitFor(() => expect(seen).toBeDefined());
      expect(seen?.aborted).toBe(false);
      client.abort();
      await expect(asked).rejects.toBeDefined();
      // the request's own signal followed the route's, well before its 10 s timeout
      expect(seen?.aborted).toBe(true);
      expect((seen?.reason as Error | undefined)?.name).toBe("AbortError");
    } finally {
      held.mockRestore();
    }
  });

  it("runs Browser's panel request ifRunning, attended by nobody, trusted only while the proof lives", async () => {
    const BROWSER: DeviceAccessCaller = {
      extension: "browser",
      services: ["browser"],
      loopbackPorts: true,
    };
    const services = k.app.get(DeviceServices);
    const seen: { opts?: Parameters<DeviceServices["request"]>[5]; name?: string } = {};
    const answered = vi
      .spyOn(services, "request")
      .mockImplementation(async (_use, name, _body, _ms, _signal, opts) => {
        seen.opts = opts;
        seen.name = name;
        return new TextEncoder().encode("ok");
      });
    try {
      const exp = Math.floor(Date.now() / 1000) + 300;
      const pair = await viewerSession(k.app, redis, scopeOf(), exp, "browser");
      const answer = await pair.run(
        () =>
          withOrgScope(orgId, () =>
            access.request(
              {
                ...BROWSER,
                viewer: currentViewer() ?? null,
                routeDeadline: performance.now() + 30_000,
              },
              scopeOf(),
              { service: "browser", body: new TextEncoder().encode("{}"), timeoutMs: 5_000 },
            ),
          ),
        unary(),
      );
      expect(new TextDecoder().decode(answer)).toBe("ok");
      expect(seen.name).toBe("browser.browser");
      const browser = seen.opts?.browser;
      expect(seen.opts?.ifRunning).toBe(true);
      expect(browser).toMatchObject({
        orgId,
        accountId: s.accountId,
        conversationId: s.conversationId,
        attended: false,
        activity: false,
      });
      expect(browser?.trusted()).toBe(true);
      // past the viewer proof's expiry the daemon no longer trusts the request
      vi.useFakeTimers({ now: (exp + 1) * 1000, toFake: ["Date"] });
      try {
        expect(browser?.trusted()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
      // another extension's viewer cannot make a Browser request
      const elsewhere = await viewerSession(k.app, redis, scopeOf());
      expect(
        (
          await refusal(
            elsewhere.run(
              () =>
                withOrgScope(orgId, () =>
                  access.request(
                    {
                      ...BROWSER,
                      viewer: currentViewer() ?? null,
                      routeDeadline: performance.now() + 30_000,
                    },
                    scopeOf(),
                    { service: "browser", body: new Uint8Array(0), timeoutMs: 5_000 },
                  ),
                ),
              unary(),
            ),
          )
        ).code,
      ).toBe("not_owner");
    } finally {
      answered.mockRestore();
    }
  });

  it("binds no device to an unbound conversation (#2275 F2)", async () => {
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: null })
      .where("id", "=", s.conversationId)
      .execute();
    const pair = await viewerSession(k.app, redis, scopeOf());
    expect((await refusal(pair.run(() => ask(inRoute(), scopeOf()), unary()))).code).toBe(
      "not_running",
    );
    const conv = await db
      .selectFrom("conversations")
      .select("device_id")
      .where("id", "=", s.conversationId)
      .executeTakeFirstOrThrow();
    expect(conv.device_id).toBeNull();
  });
});

describe("ctx.deviceAccess.answerHandoff across a conversation tree", () => {
  const HANDOFF_PROMPT = `tool:${HANDOFF_TOOL}:{}`;

  interface Pending {
    id: string;
    conversationId: string;
    callId: string;
  }

  /** The pending question of conversation `conversationId`, waited for. */
  const pendingIn = (conversationId: string): Promise<Pending> =>
    waitFor(
      async () => {
        const q = await db
          .selectFrom("questions")
          .select(["id", "conversation_id", "call_id"])
          .where("conversation_id", "=", conversationId)
          .where("status", "=", "pending")
          .executeTakeFirst();
        return q ? { id: q.id, conversationId: q.conversation_id, callId: q.call_id } : null;
      },
      20_000,
      `a pending question in ${conversationId}`,
    );

  const statusOf = async (id: string) =>
    (
      await db
        .selectFrom("questions")
        .select("status")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).status;

  /**
   * Makes the root conversation (`s`) one of an agent that may dispatch sub-agents, on the same
   * device, then has it dispatch
   * `n` identical general-purpose sub-agents in one step, each calling the handoff tool first:
   * their pending questions (the same prompt gives the same call id in each).
   */
  const dispatchHandoffs = async (n: number): Promise<Pending[]> => {
    const res = await s.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: {
          name: "Lead",
          instructions: "Lead the work.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: builtinsOff("Agent"),
        },
        visibility: "org",
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const agentId = (res.json() as { agent: { id: string } }).agent.id;
    const conversationId = await createConv(s.req, orgId, agentId);
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: s.deviceId })
      .where("id", "=", conversationId)
      .execute();
    s = { ...s, agentId, conversationId };
    const call = {
      name: "Agent",
      input: { description: "Hand off", prompt: HANDOFF_PROMPT, subagent_type: "general-purpose" },
    };
    await postMessage(
      s.req,
      orgId,
      s.conversationId,
      `tools:${JSON.stringify(Array.from({ length: n }, () => call))}`,
    );
    const children = await waitFor(
      async () => {
        const c = await childRunsOf(db, s.conversationId);
        return c.length >= n ? c : null;
      },
      20_000,
      `${n} sub-agent(s) dispatched`,
    );
    return Promise.all(children.map((c) => pendingIn(c.conversationId)));
  };

  const root = () => ({ orgId, conversationId: s.conversationId, accountId: s.accountId });

  /**
   * Writes a pending question into `conversationId` under `from`'s call id and tool, as if that
   * conversation's run `runId` had raised it (`attempt` keeps it apart from `from` in one run).
   */
  const plantQuestion = async (
    conversationId: string,
    from: Pending,
    runId: string,
    attempt = 1,
  ): Promise<string> => {
    const src = await db
      .selectFrom("questions")
      .select(["spec", "expires_at"])
      .where("id", "=", from.id)
      .executeTakeFirstOrThrow();
    const id = randomUUID();
    await db
      .insertInto("questions")
      .values({
        id,
        org_id: orgId,
        conversation_id: conversationId,
        run_id: runId,
        call_id: from.callId,
        spec: JSON.stringify(src.spec),
        expires_at: src.expires_at,
        attempt,
      })
      .execute();
    return id;
  };

  const runOf = async (conversationId: string) =>
    (
      await db
        .selectFrom("runs")
        .select("id")
        .where("conversation_id", "=", conversationId)
        .orderBy("created_at", "desc")
        .executeTakeFirstOrThrow()
    ).id;

  it("the root answers the named sub-agent's question, never a sibling's with the same call id", async () => {
    const [a, b] = (await dispatchHandoffs(2)) as [Pending, Pending];
    expect(a.conversationId).not.toBe(b.conversationId);
    // callId is unique only within a run: both sub-agents wait under the same one
    expect(a.callId).toBe(b.callId);
    // Use the run whose terminal write already committed. A newer run can start before the
    // fixture is inserted and would cancel the question when it finishes.
    const [dispatchEnd] = await waitForTerminal(db, s.conversationId);
    if (!dispatchEnd?.runId) throw new Error("Missing terminal event for the dispatch run");
    const inRoot = await plantQuestion(s.conversationId, b, dispatchEnd.runId);
    // a sub-agent's scope answers only its own descendants: not its sibling, not its parent
    for (const handoffConversationId of [b.conversationId, s.conversationId]) {
      await expect(
        answerHandoffInOrg(CALLER, {
          orgId,
          conversationId: a.conversationId,
          accountId: s.accountId,
          callId: b.callId,
          handoffConversationId,
          done: true,
        }),
      ).rejects.toMatchObject({ code: "question.not_found" });
    }
    expect(await statusOf(inRoot)).toBe("pending");
    // another extension's question in the tree is not this extension's to answer
    const { spec } = await db
      .selectFrom("questions")
      .select("spec")
      .where("id", "=", b.id)
      .executeTakeFirstOrThrow();
    const setKey = (toolKey: unknown) =>
      db
        .updateTable("questions")
        .set({ spec: JSON.stringify({ ...(spec as Record<string, unknown>), toolKey }) })
        .where("id", "=", b.id)
        .execute();
    await setKey("plugin__other-ext__handoff");
    await expect(
      answerHandoffInOrg(CALLER, {
        ...root(),
        callId: b.callId,
        handoffConversationId: b.conversationId,
        done: true,
      }),
    ).rejects.toMatchObject({ code: "question.not_found" });
    await setKey((spec as Record<string, unknown>).toolKey);
    expect(await statusOf(b.id)).toBe("pending");
    await answerHandoffInOrg(CALLER, {
      ...root(),
      callId: b.callId,
      handoffConversationId: b.conversationId,
      done: true,
    });
    expect(await statusOf(b.id)).toBe("answered");
    expect(await statusOf(a.id)).toBe("pending");
    // a sub-agent's own scope answers its own question
    await answerHandoffInOrg(CALLER, {
      orgId,
      conversationId: a.conversationId,
      accountId: s.accountId,
      callId: a.callId,
      handoffConversationId: a.conversationId,
      done: true,
    });
    expect(await statusOf(a.id)).toBe("answered");
  });

  it("a conversation outside the scope's tree is not found: another root, another org, deleted", async () => {
    // another root conversation of the same owner, waiting on its own handoff
    const otherRoot = await createConv(s.req, orgId, s.agentId);
    await db
      .updateTable("conversations")
      .set({ device_policy: "selected", device_id: s.deviceId })
      .where("id", "=", otherRoot)
      .execute();
    await postMessage(s.req, orgId, otherRoot, HANDOFF_PROMPT);
    const q = await pendingIn(otherRoot);
    await expect(
      answerHandoffInOrg(CALLER, {
        ...root(),
        callId: q.callId,
        handoffConversationId: otherRoot,
        done: true,
      }),
    ).rejects.toMatchObject({
      code: "question.not_found",
      message: `No pending question of tool call ${q.callId} in this conversation`,
    });
    expect(await statusOf(q.id)).toBe("pending");
    // a chain through another org: root <- a conversation of org 2 <- a conversation of this org
    // waiting on a question of the call id; the walk stops at the other org's link
    const owner = await session(k, "owner");
    const org2 = await createOrgWithProviders(k, owner, "Other");
    const conv2 = await createConv(owner, org2, await createAgent(owner, org2));
    await db
      .updateTable("conversations")
      .set({ kind: "subagent", parent_conversation_id: s.conversationId })
      .where("id", "=", conv2)
      .execute();
    const below = randomUUID();
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, parent_conversation_id)
      VALUES (${below}, ${orgId}, ${s.agentId}, ${s.accountId}, 'subagent', ${conv2})`.execute(db);
    const belowQ = await plantQuestion(below, q, await runOf(otherRoot), 2);
    await expect(
      answerHandoffInOrg(CALLER, {
        ...root(),
        callId: q.callId,
        handoffConversationId: below,
        done: true,
      }),
    ).rejects.toMatchObject({ code: "question.not_found" });
    expect(await statusOf(belowQ)).toBe("pending");
    // a deleted sub-agent of the tree
    const [child] = (await dispatchHandoffs(1)) as [Pending];
    await db
      .updateTable("conversations")
      .set({ deleted_at: new Date() })
      .where("id", "=", child.conversationId)
      .execute();
    await expect(
      answerHandoffInOrg(CALLER, {
        ...root(),
        callId: child.callId,
        handoffConversationId: child.conversationId,
        done: true,
      }),
    ).rejects.toMatchObject({ code: "question.not_found" });
    expect(await statusOf(child.id)).toBe("pending");
  });
});

describe("ctx.deviceAccess loopback port grants", () => {
  beforeEach(async () => {
    await db
      .updateTable("devices")
      .set({ provider: LOOPBACK_PROVIDER })
      .where("id", "=", s.deviceId)
      .execute();
    await seedOutsideConsent(db, { orgId, deviceId: s.deviceId, accountId: s.accountId });
  });
  const LOOPBACK: DeviceAccessCaller = { ...CALLER, loopbackPorts: true };
  const scopeOf = (over: { accountId?: string; conversationId?: string } = {}) => ({
    orgId,
    accountId: over.accountId ?? s.accountId,
    conversationId: over.conversationId ?? s.conversationId,
    service: "echo",
  });
  const auditsOf = (action: string) =>
    db
      .selectFrom("audit_events")
      .select(["actor_account_id", "detail"])
      .where("target", "=", s.deviceId)
      .where("action", "=", action)
      .execute();
  /** Baselines carried on service refreshes after the grant change. */
  const sentSince = async (from: number) => (await readFakeServiceRules(sandboxRoot)).slice(from);
  const sentCount = async () => (await readFakeServiceRules(sandboxRoot)).length;

  it("keeps port and class only for an extension declaring loopbackPorts", () => {
    const loopback = {
      host: "127.0.0.1",
      port: 3999,
      layer: "address" as const,
      class: "loopback" as const,
    };
    // not declared: an address host like any other
    const plain = callOf();
    access.reportBlockedHosts(CALLER, plain, [loopback], { url: "http://127.0.0.1:3999/" });
    expect(callScopeOf(plain)?.blocked).toEqual({
      deviceId: null,
      hosts: new Map([["127.0.0.1", "address"]]),
      url: "http://127.0.0.1:3999/",
      loopback: null,
    });
    // declared: the first loopback entry, with the only declared service
    const call = callOf();
    access.reportBlockedHosts(LOOPBACK, call, [
      { host: "intranet.example.org", layer: "address", class: "private" },
      { host: "::1", port: 4000, layer: "address", class: "private" },
      { host: "127.0.0.2", port: 4000, layer: "address", class: "loopback" },
      { host: "localhost", port: 3.5, layer: "address", class: "loopback" },
      { ...loopback, layer: "device" },
      loopback,
    ]);
    access.reportBlockedHosts(LOOPBACK, call, [{ ...loopback, host: "localhost", port: 5000 }]);
    expect(callScopeOf(call)?.blocked?.loopback).toEqual({
      serviceId: ID,
      host: "127.0.0.1",
      port: 3999,
    });
    expect(callScopeOf(call)?.blocked?.hosts.get("127.0.0.1")).toBe("address");
    // a named service must be declared; with two services one must be named
    const undeclared = callOf();
    access.reportBlockedHosts(LOOPBACK, undeclared, [loopback], { service: "other" });
    expect(callScopeOf(undeclared)?.blocked?.loopback).toBeNull();
    const two: DeviceAccessCaller = { ...LOOPBACK, services: ["echo", "recorder"] };
    const unnamed = callOf();
    access.reportBlockedHosts(two, unnamed, [loopback]);
    expect(callScopeOf(unnamed)?.blocked?.loopback).toBeNull();
    const named = callOf();
    access.reportBlockedHosts(two, named, [loopback], { service: "recorder" });
    expect(callScopeOf(named)?.blocked?.loopback).toEqual({
      serviceId: "fake-device-access.recorder",
      host: "127.0.0.1",
      port: 3999,
    });
  });

  it("refuses an extension that does not declare loopbackPorts", async () => {
    for (const attempt of [
      () => grantLoopbackPortInOrg(CALLER, { ...scopeOf(), port: 3999 }),
      () => revokeLoopbackPortInOrg(CALLER, { ...scopeOf(), port: 3999 }),
      () => loopbackPortsInOrg(CALLER, scopeOf()),
    ])
      expect(await refusal(attempt)).toEqual({
        code: "loopback_not_declared",
        message: "This extension does not declare permissions.deviceAccess.loopbackPorts.",
      });
  });

  it("grants a loopback port from the owner panel and refreshes the running service", async () => {
    allowReview();
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    const from = await sentCount();
    const view = await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    expect(view).toMatchObject({ port: 3999, source: "owner-panel", database: false });
    const expires = Date.parse(view.expiresAt);
    expect(expires).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
    const audits = await auditsOf("device.loopback_granted");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor_account_id).toBe(s.accountId);
    expect(audits[0]?.detail).toMatchObject({
      source: "owner-panel",
      port: 3999,
      serviceId: ID,
      conversationId: s.conversationId,
    });
    expect(await loopbackPortsInOrg(LOOPBACK, scopeOf())).toEqual([view]);
    // Ordinary service refreshes carry the baseline without private host grants; the refresh the
    // grant owes may still be on its way.
    await expect.poll(async () => (await sentSince(from)).at(-1)?.privateHosts).toEqual([]);
    // granting it again answers the live grant
    const again = await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    expect(again).toEqual(view);
    expect(await auditsOf("device.loopback_granted")).toHaveLength(1);
    // a database port says so
    expect((await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 5432 })).database).toBe(
      true,
    );
    // not a port: a refusal the SDK's error union names
    for (const port of [70000, 0, 39.5])
      expect(await refusal(grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port }))).toEqual({
        code: "invalid_request",
        message: `${port} is not a port: a loopback port is an integer from 1 to 65535.`,
      });
  });

  it("refreshes after a panel grant as the route's verified viewer only (#2272)", async () => {
    const refresh = vi.spyOn(k.app.get(DeviceServices), "refreshLoopback");
    try {
      const scope = scopeOf();
      const viewer = (over: { conversationId?: string } = {}) => ({
        ...scope,
        ...over,
        extension: LOOPBACK.extension,
        contribution: "panel",
        binding: "b1",
      });
      const authorities = async (caller: DeviceAccessCaller, port: number) => {
        refresh.mockClear();
        await grantLoopbackPortInOrg(caller, { ...scope, port });
        // the panel's own refresh: the owed refresh job (its narrow entry) may run meanwhile
        return refresh.mock.calls
          .map(([, , , , authority]) => authorityGrant(authority))
          .filter((g) => g?.narrow === undefined)
          .map((g) => g?.base);
      };
      // exactly the panel scope: its account acts for the ifRunning reapply
      expect(await authorities({ ...LOOPBACK, viewer: viewer() }, 4101)).toEqual([
        { kind: "account", accountId: s.accountId, conversationId: s.conversationId },
      ]);
      // no viewer, or a viewer of another conversation: no authority (the owed job is the backstop)
      expect(await authorities({ ...LOOPBACK, viewer: null }, 4102)).toEqual([undefined]);
      expect(
        await authorities({ ...LOOPBACK, viewer: viewer({ conversationId: randomUUID() }) }, 4103),
      ).toEqual([undefined]);
    } finally {
      refresh.mockRestore();
    }
  });

  it("compares the listing's expected key inside the lookup (5.1e PR 3a)", async () => {
    const view = await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    const { service } = scopeOf();
    const expected = {
      orgId,
      ownerAccountId: s.accountId,
      conversationId: s.conversationId,
      rootConversationId: s.conversationId,
      deviceId: s.deviceId,
      serviceId: ID,
    };
    const lookup = (key: typeof expected, svc = service) =>
      withOrgScope(orgId, () => access.loopbackListing(LOOPBACK, key, svc));
    await expect(lookup(expected)).resolves.toEqual({
      key: expected,
      unattended: false,
      views: [view],
    });
    // any field that differs from what the backend resolves refuses, before any row is read
    for (const changed of [
      { rootConversationId: randomUUID() },
      { deviceId: randomUUID() },
      { serviceId: "fake-device-access.other" },
    ])
      expect((await refusal(lookup({ ...expected, ...changed }))).code).toBe("invalid_request");
    expect((await refusal(lookup({ ...expected, ownerAccountId: other.accountId }))).code).toBe(
      "not_owner",
    );
    // a replaced device is never followed
    const replacement = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: replacement,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: s.accountId,
        name: "Replacement",
        provider: "device-fake",
      })
      .execute();
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: replacement })
      .where("id", "=", s.conversationId)
      .execute();
    expect((await refusal(lookup(expected))).code).toBe("invalid_request");
    const live = await withOrgScope(orgId, () =>
      access.listingLive({ orgId, conversationId: s.conversationId }),
    );
    expect(live).toEqual({
      conversation: { orgId, accountId: s.accountId, rootConversationId: s.conversationId },
      root: { accountId: s.accountId, deviceId: replacement },
      unattended: false,
    });
    // another org's conversation reads as missing
    await expect(
      withOrgScope(orgId, () =>
        access.listingLive({ orgId: "other-org", conversationId: s.conversationId }),
      ),
    ).resolves.toEqual({ conversation: undefined, root: undefined, unattended: false });
  });

  it("reads a listing history scope: the chain to the root and the device's provider (5.1e PR 3a)", async () => {
    const child = randomUUID();
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, parent_conversation_id)
      VALUES (${child}, ${orgId}, ${s.agentId}, ${s.accountId}, 'subagent', ${s.conversationId})`.execute(
      db,
    );
    const scope = (conversationId: string, deviceId = s.deviceId, org = orgId) =>
      withOrgScope(orgId, () =>
        access.listingHistoryScope({ orgId: org, conversationId, deviceId }),
      );
    await expect(scope(child)).resolves.toEqual({
      chain: [child, s.conversationId],
      provider: LOOPBACK_PROVIDER,
    });
    await expect(scope(s.conversationId)).resolves.toEqual({
      chain: [s.conversationId],
      provider: LOOPBACK_PROVIDER,
    });
    // a device that is gone, or of another org, has no provider
    await expect(scope(s.conversationId, randomUUID())).resolves.toEqual({
      chain: [s.conversationId],
      provider: null,
    });
    await expect(scope(s.conversationId, s.deviceId, "other-org")).resolves.toMatchObject({
      provider: null,
    });
  });

  it("delivers through the production listing host and refuses after a PG change (5.1e PR 3a)", async () => {
    const support = fakeListingSupport() as LoopbackListingSupport;
    expect(support).toBeDefined();
    const view = await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    const origin = {};
    const facts: ListingFacts = {
      entry: "tool",
      origin,
      invocation: "inv-1",
      lane: "inv-1",
      role: "api",
      mode: "org",
      extension: support.extension,
      revision: support.revision,
      orgId,
      accountId: s.accountId,
      ownerAccountId: s.accountId,
      conversationId: s.conversationId,
      rootConversationId: s.conversationId,
      deviceId: s.deviceId,
      service: "echo",
      action: "loopbackPorts",
      deadline: Date.now() + 60_000,
    };
    const listing = new LoopbackListing(createListingHost(support, "echo"), facts);
    const reference = await withOrgScope(orgId, () =>
      listing.bind({
        kind: "tool",
        origin,
        toolCall: {
          orgId,
          accountId: s.accountId,
          conversationId: s.conversationId,
          rootConversationId: s.conversationId,
        },
      }),
    );
    const call = Object.fromEntries(
      LISTING_CALL_FIELDS.map((field) => [field, facts[field]]),
    ) as unknown as ListingCall;
    const read = async () => {
      let outcome: ListingOutcome | undefined;
      await withOrgScope(orgId, () =>
        listing.read(
          { method: "loopbackPorts", reference, service: "echo" },
          call,
          new AbortController().signal,
          (o) => {
            outcome = o;
          },
        ),
      );
      return outcome;
    };
    await expect(read()).resolves.toEqual({ ok: true, views: [view] });
    // a device update the trigger records refuses every later read, even once restored
    await db
      .updateTable("devices")
      .set({ name: "Renamed", deleted_at: new Date() })
      .where("id", "=", s.deviceId)
      .execute();
    await db
      .updateTable("devices")
      .set({ deleted_at: null })
      .where("id", "=", s.deviceId)
      .execute();
    await expect(read()).rejects.toMatchObject({ code: "refused" });
  });

  it("clamps the refresh to 8 s under a route deadline, leaving the answer a second (5.1e PR 3b)", async () => {
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    try {
      await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
      expect(timeouts.mock.calls.map(([ms]) => ms)).toContain(30_000);
      timeouts.mockClear();
      await grantLoopbackPortInOrg(
        { ...LOOPBACK, routeDeadline: performance.now() + 30_000 },
        { ...scopeOf(), port: 4000 },
      );
      // the refresh's own bound (another 30 s timeout on this path is not the refresh's)
      expect(timeouts.mock.calls.map(([ms]) => ms)).toContain(8_000);
      timeouts.mockClear();
      // a route with less left than that gets what is left less the answer's second (#2275 F6)
      await revokeLoopbackPortInOrg(
        { ...LOOPBACK, routeDeadline: performance.now() + 3_000 },
        { ...scopeOf(), port: 4000 },
      );
      const ms = timeouts.mock.calls.map(([v]) => v);
      expect(ms.some((v) => v > 0 && v <= 2_000)).toBe(true);
      expect(ms.some((v) => v > 2_000 && v <= 3_000)).toBe(false);
    } finally {
      timeouts.mockRestore();
    }
  });

  it("refuses a non-owner", async () => {
    await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    const theirs = scopeOf({ accountId: other.accountId });
    for (const attempt of [
      () => grantLoopbackPortInOrg(LOOPBACK, { ...theirs, port: 4000 }),
      () => revokeLoopbackPortInOrg(LOOPBACK, { ...theirs, port: 3999 }),
      () => loopbackPortsInOrg(LOOPBACK, theirs),
    ])
      expect(await refusal(attempt)).toEqual({
        code: "not_owner",
        message: DEVICE_ACCESS_NOT_OWNER_TEXT,
      });
    expect((await loopbackPortsInOrg(LOOPBACK, scopeOf())).map((g) => g.port)).toEqual([3999]);
  });

  it("refuses after the owner withdraws outside-sandbox consent", async () => {
    await db
      .deleteFrom("device_owner_consents")
      .where("device_id", "=", s.deviceId)
      .where("kind", "=", "outsideSandbox")
      .execute();
    const r = await refusal(grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 }));
    expect(r.code).toBe("loopback_unavailable");
    expect(r.message).toContain("cannot open a local port");
    expect(await auditsOf("device.loopback_granted")).toHaveLength(0);
  });

  it("lists the root's live grants for a sub-agent scope", async () => {
    const child = randomUUID();
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, parent_conversation_id)
      VALUES (${child}, ${orgId}, ${s.agentId}, ${s.accountId}, 'subagent', ${s.conversationId})`.execute(
      db,
    );
    // granted from the sub-agent's panel: the root holds it
    await grantLoopbackPortInOrg(LOOPBACK, {
      ...scopeOf({ conversationId: child }),
      port: 4000,
    });
    await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    const fromChild = await loopbackPortsInOrg(LOOPBACK, scopeOf({ conversationId: child }));
    expect(fromChild.map((g) => g.port)).toEqual([3999, 4000]);
    expect(await loopbackPortsInOrg(LOOPBACK, scopeOf())).toEqual(fromChild);
    const rows = await db
      .selectFrom("device_loopback_grants")
      .select("conversation_id")
      .where("device_id", "=", s.deviceId)
      .execute();
    expect(rows.map((r) => r.conversation_id)).toEqual([s.conversationId, s.conversationId]);
  });

  it("lists no grants while the tree is unattended; the grants stay live", async () => {
    await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    const task = await new AutomationStore().insertTask(db, {
      id: randomUUID(),
      orgId,
      accountId: s.accountId,
      agentId: s.agentId,
      name: "nightly",
      prompt: "nightly",
      trigger: { kind: "cron", expr: "*/5 * * * *", timeZone: "UTC" },
      mode: "new",
      conversationId: null,
      chat: null,
      model: null,
      effort: null,
      deviceId: null,
      status: "paused",
      nextRunAt: null,
      jitterSeconds: 0,
      expiresAt: null,
    } satisfies AutomationInsert);
    const setAutomation = (id: string | null) =>
      db
        .updateTable("conversations")
        .set({ automation_id: id })
        .where("id", "=", s.conversationId)
        .execute();
    await setAutomation(task.id);
    try {
      expect(await loopbackPortsInOrg(LOOPBACK, scopeOf())).toEqual([]);
      // the grant itself is not revoked
      expect(
        await db
          .selectFrom("device_loopback_grants")
          .select("revoked_at")
          .where("device_id", "=", s.deviceId)
          .execute(),
      ).toEqual([{ revoked_at: null }]);
    } finally {
      await setAutomation(null);
    }
    expect((await loopbackPortsInOrg(LOOPBACK, scopeOf())).map((g) => g.port)).toEqual([3999]);
  });

  it("revokes and narrows", async () => {
    allowReview();
    await ensureServiceInOrg(CALLER, callOf(), echoServiceSpec());
    await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    const from = await sentCount();
    // the revoke's own send (the service's private step, not an owed refresh job's)
    const direct = vi.spyOn(
      access as unknown as { refreshLoopback(d: unknown, serviceId: string): Promise<void> },
      "refreshLoopback",
    );
    await revokeLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
    expect(direct.mock.calls.map((c) => c[1])).toEqual([ID]);
    expect(await loopbackPortsInOrg(LOOPBACK, scopeOf())).toEqual([]);
    await expect.poll(async () => (await sentSince(from)).at(-1)?.privateHosts).toEqual([]);
    const audits = await auditsOf("device.loopback_revoked");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor_account_id).toBe(s.accountId);
    expect(audits[0]?.detail).toMatchObject({ port: 3999, reason: "revoked" });
    // revoking what is not granted succeeds
    await revokeLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 });
  });

  it("refuses an unattended tree; an attended tree is granted", async () => {
    const UNATTENDED =
      "this is an unattended run (an automation) where no one can approve a local port";
    const store = new AutomationStore();
    // an automation's conversation
    const task = await store.insertTask(db, {
      id: randomUUID(),
      orgId,
      accountId: s.accountId,
      agentId: s.agentId,
      name: "nightly",
      prompt: "nightly",
      trigger: { kind: "cron", expr: "*/5 * * * *", timeZone: "UTC" },
      mode: "new",
      conversationId: null,
      chat: null,
      model: null,
      effort: null,
      deviceId: null,
      status: "paused",
      nextRunAt: null,
      jitterSeconds: 0,
      expiresAt: null,
    } satisfies AutomationInsert);
    const scheduled = await createConv(s.req, orgId, s.agentId);
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: s.deviceId, automation_id: task.id })
      .where("id", "=", scheduled)
      .execute();
    const r = await refusal(
      grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf({ conversationId: scheduled }), port: 3999 }),
    );
    expect(r.code).toBe("loopback_unavailable");
    expect(r.message).toContain(UNATTENDED);
    // a person's conversation while an automation's run is active in it (no person joined)
    const taskRun = await store.insertRun(db, {
      id: randomUUID(),
      taskId: task.id,
      orgId,
      scheduledFor: new Date(),
      trial: false,
    });
    expect(taskRun).not.toBeNull();
    const runId = randomUUID();
    await db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: s.conversationId,
        status: "waiting",
        agent_version: 1,
        trigger_account_id: s.accountId,
        trigger_seq: 0,
        automation_run_id: taskRun?.id ?? null,
      })
      .execute();
    try {
      const busy = await refusal(grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 }));
      expect(busy.code).toBe("loopback_unavailable");
      expect(busy.message).toContain(UNATTENDED);
    } finally {
      await db.updateTable("runs").set({ status: "completed" }).where("id", "=", runId).execute();
    }
    // attended again: granted
    expect((await grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 })).port).toBe(3999);
    expect(await auditsOf("device.loopback_granted")).toHaveLength(1);
  });

  it("refuses a grant made from inside a tool call", async () => {
    await postMessage(s.req, orgId, s.conversationId, `tool:${GRANT_TOOL}:{"port":4000}`);
    await waitForTerminal(db, s.conversationId, 1, 30_000);
    const [r] = ofType(await eventsOf(db, s.conversationId), "tool_result").map((e) => e.payload);
    expect(r?.content).toContain("loopback_unavailable: Port 4000 on the device cannot be opened");
    expect(r?.content).toContain("a tool call cannot grant a local port as the owner's panel");
    expect(await auditsOf("device.loopback_granted")).toHaveLength(0);
  });

  it("refuses while the device's runtime cannot run outside its sandbox", async () => {
    const facts = k.app.get(PermissionFacts);
    const original = facts.deviceSandboxFacts.bind(facts);
    vi.spyOn(facts, "deviceSandboxFacts").mockImplementation(async (...args) => ({
      ...(await original(...args)),
      availability: {
        state: "unsupported" as const,
        reason: "Seatbelt is missing",
        cause: { kind: "runtime" as const },
      },
    }));
    const r = await refusal(grantLoopbackPortInOrg(LOOPBACK, { ...scopeOf(), port: 3999 }));
    expect(r.code).toBe("loopback_unavailable");
    expect(r.message).toContain(
      "running outside the sandbox is not possible here (this device cannot run commands outside its sandbox now (Seatbelt is missing))",
    );
    expect(await auditsOf("device.loopback_granted")).toHaveLength(0);
  });
});

import * as policy from "../../src/devices/conversation-policy.js";
import { ToolRegistry } from "../../src/tools/registry.js";

it("boundary discovery hides deviceAccess plugins and pre-creation sandbox tools", async () => {
  const registry = k.app.get(ToolRegistry);
  const list = (noComputer: boolean) =>
    withOrgScope(orgId, () =>
      registry.forAgent(orgId, { source: "web", disabledTools: [], noComputer }),
    );
  const keys = async (restricted: boolean) => (await list(restricted)).tools.map((t) => t.key);
  expect(await keys(false)).toEqual(expect.arrayContaining([ECHO_TOOL, "Bash"]));
  const restricted = await keys(true);
  expect(restricted).not.toContain(ECHO_TOOL);
  expect(restricted).not.toContain("Bash");
});
it.each(["callUse", "scopedDevice"])(
  "boundary device access %s refuses even a stale binding",
  async (method) => {
    const scope = { orgId, accountId: s.accountId, conversationId: s.conversationId };
    const root = await policy.deviceRoot(db, orgId, s.conversationId);
    if (!root) throw new Error("missing root");
    // A stale device snapshot must not mask removal of the explicit policy check.
    const lookup = vi
      .spyOn(policy, "deviceRoot")
      .mockResolvedValue({ ...root, device_policy: "none" });
    const probe = vi.spyOn(access["access"], "usable");
    const bind = vi.spyOn(access["devices"], "forTool");
    try {
      const invoke = async () => {
        if (method === "callUse") return access["callUse"](scope as never, root.id, {} as never);
        return access["scopedDevice"](CALLER, scope);
      };
      await expect(withOrgScope(orgId, invoke)).rejects.toMatchObject({ code: "no_device" });
      expect(probe).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      probe.mockRestore();
      bind.mockRestore();
    }
  },
);
