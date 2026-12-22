import { randomUUID } from "node:crypto";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { closeKernelApp, createKernelApp } from "../../src/app.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { PermissionProfileStore } from "../../src/conversations/permission-profile-store.js";
import { DeviceAccess } from "../../src/devices/access.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxDispatcher } from "../../src/infra/outbox/outbox.dispatcher.js";
import { createLogger } from "../../src/log.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { instanceLimitsJson } from "../../src/sandbox/modes.js";
import { NetworkGrants } from "../../src/sandbox/network-grants.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { OperationRulesService } from "../../src/sandbox/operation-rules.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionCallGrants } from "../../src/sandbox/permission-call-grants.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import {
  PermissionConfigPublication,
  permissionConfigFingerprint,
} from "../../src/sandbox/permission-config-publication.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { seedCloudInstance } from "../helpers/installed-evidence.js";
import { prepareRlsTestConfig, startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let db: KernelDb;
const log = createLogger("error", { write: () => {} });
const config = (mode: "allowlist" | "open" = "allowlist", hosts = ["a.example"]) =>
  KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 3).toString("base64"),
    roles: ["api"],
    http: { port: 0 },
    marketplaces: { official: { enabled: false } },
    devices: { network: { mode, hosts } },
  });
const publisher = (cfg = config()) =>
  new PermissionConfigPublication(
    db,
    k.app.get(TransactionHost),
    new KernelConfigService({ config: cfg, env: {} }, log),
    k.app.get(PermissionCeilingWrites),
  );
const snapshot = () =>
  asPlatform("Compare publication and queued work across the test deployment", async () => ({
    active: await db.selectFrom("permission_config_publication").selectAll().execute(),
    epochs: await db.selectFrom("permission_authority_epochs").selectAll().execute(),
    outbox: await db.selectFrom("outbox").selectAll().execute(),
  }));
beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(config(), { env: {}, logger: log });
  db = k.app.get(KernelDb);
  // Keep durable obligations in PG while simulating a dropped after-commit delivery hint.
  vi.spyOn(k.app.get(OutboxDispatcher), "dispatchOwn").mockResolvedValue();
});
beforeEach(async () => {
  await db.deleteFrom("permission_config_publication").execute();
  await asPlatform("reset authority fixtures across activation test organizations", async () => {
    await db.deleteFrom("sandbox_operation_intents").execute();
    await db.deleteFrom("outbox").execute();
    await db.deleteFrom("conversation_events").execute();
    await db.deleteFrom("conversations").execute();
    await db.deleteFrom("device_instances").execute();
    await db.deleteFrom("devices").execute();
    await db.deleteFrom("orgs").execute();
    await db.deleteFrom("permission_authority_epochs").execute();
    await db.deleteFrom("permission_config_stage").execute();
    await db
      .deleteFrom("deployment_settings")
      .where("key", "in", [
        "devicesNetwork",
        "devicesAllowedProfiles",
        "devicesProjectReach",
        "devicesOutsideSandbox",
      ])
      .execute();
  });
});
afterAll(async () => {
  await k?.close();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

it("ordinary initialization, matching and mismatch cannot overwrite authority", async () => {
  const a = publisher();
  const b = publisher(config("open"));
  expect(await a.initialize()).toEqual({
    outcome: "initialized",
    activeHash: permissionConfigFingerprint(config()),
  });
  const before = await snapshot();
  expect((await a.initialize()).outcome).toBe("matching");
  expect((await b.initialize()).outcome).toBe("mismatch");
  expect(await snapshot()).toEqual(before);
});
it("explicit CAS refuses absence/stale expectation and same candidate is idempotent", async () => {
  const a = publisher();
  const b = publisher(config("open"));
  const expectedActiveHash = permissionConfigFingerprint(config());
  await expect(b.initialize({ activation: { expectedActiveHash } })).rejects.toThrow(
    /first startup/i,
  );
  await a.initialize();
  await expect(
    b.initialize({ activation: { expectedActiveHash: "0".repeat(64) } }),
  ).rejects.toThrow(/active=/);
  expect((await b.initialize({ activation: { expectedActiveHash } })).outcome).toBe("activated");
  const before = await snapshot();
  expect((await b.initialize({ activation: { expectedActiveHash } })).outcome).toBe(
    "already-active",
  );
  expect(await snapshot()).toEqual(before);
  await expect(a.assertCurrent()).rejects.toThrow();
  await expect(b.assertCurrent()).resolves.toBeUndefined();
});
it("programmatic-invalid-activation-intent", async () => {
  for (const matching of [false, true]) {
    if (matching) await publisher().initialize();
    for (const expectedActiveHash of ["", "force", "A".repeat(64), " ", "a".repeat(64) + "\n"]) {
      const before = await snapshot();
      const result = await createKernelApp(await prepareRlsTestConfig(config()), {
        permissionConfigActivation: { expectedActiveHash },
        logger: log,
      }).then(
        async (app) => {
          await closeKernelApp(app);
          return undefined;
        },
        (e: unknown) => e,
      );
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toMatch(/lowercase 64-hex/);
      await expect(publisher().initialize({ activation: { expectedActiveHash } })).rejects.toThrow(
        /lowercase 64-hex/,
      );
      expect(await snapshot()).toEqual(before);
    }
  }
});

function readers(cfg = config(), env: NodeJS.ProcessEnv = {}) {
  const service = new KernelConfigService({ config: cfg, env }, log);
  const facts = new PermissionFacts(
    db,
    service,
    k.app.get(DeviceProviders),
    k.app.get(DeviceAccess),
  );
  const publication = new PermissionConfigPublication(
    db,
    k.app.get(TransactionHost),
    service,
    k.app.get(PermissionCeilingWrites),
  );
  const authority = new SandboxOperationAuthority(
    k.app.get(PermissionCallGrants),
    publication,
    db,
    k.app.get(TransactionHost),
    k.app.get(PermissionProfileStore),
    facts,
    k.app.get(NetworkGrants),
    k.app.get(PermissionAuthorityLock),
    k.app.get(PermissionAuthorityEpochStore),
    new OperationRulesService(
      db,
      k.app.get(TransactionHost),
      k.app.get(PermissionAuthorityLock),
      facts,
      k.app.get(PermissionProfileStore),
      k.app.get(NetworkGrants),
    ),
  );
  return { service, facts, publication, authority };
}
async function rootFixture(network: "excluded" | "allowlist" = "allowlist") {
  const a = readers();
  await a.publication.initialize();
  const accountId = randomUUID(),
    orgId = randomUUID(),
    agentId = randomUUID(),
    conversationId = randomUUID(),
    deviceId = randomUUID();
  await db
    .insertInto("accounts")
    .values({ id: accountId, display_name: "Activation test", email: null })
    .execute();
  await db
    .insertInto("orgs")
    .values({
      id: orgId,
      slug: orgId,
      name: "Activation test",
      created_by: accountId,
      ...(network === "excluded" && { settings: JSON.stringify({ deviceNetwork: { hosts: [] } }) }),
    })
    .execute();
  await withOrgScope(orgId, async () => {
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: accountId, role: "owner" })
      .execute();
    await db
      .insertInto("agents")
      .values({
        id: agentId,
        org_id: orgId,
        owner_account_id: accountId,
        visibility: "org",
        current_version: 1,
      })
      .execute();
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: accountId,
        provider: "@activation-test",
      })
      .execute();
    await db
      .insertInto("conversations")
      .values({
        id: conversationId,
        org_id: orgId,
        account_id: accountId,
        agent_id: agentId,
        title: null,
        source: "web",
        device_id: deviceId,
      })
      .execute();
  });
  return { a, orgId, accountId, agentId, conversationId, deviceId };
}
async function consentFixture(network: "excluded" | "allowlist" = "allowlist") {
  const { a, orgId, accountId, conversationId, deviceId } = await rootFixture(network);
  k.app.get(DeviceProviders).register({
    plugin: "@activation-test",
    version: "test",
    impl: {
      declarations: {
        owner: false,
        privateHosts: false,
        outsideSandbox: false,
        egressAllowlist: true,
        hostServices: false,
      },
      exec() {
        throw new Error("provider IO forbidden");
      },
      stat() {
        throw new Error("provider IO forbidden");
      },
      readFile() {
        throw new Error("provider IO forbidden");
      },
    } as unknown as DeviceProvider,
  });
  // Provision the instance with the same network as its device.
  await seedCloudInstance(k, {
    orgId,
    deviceId,
    provider: "@activation-test",
    version: "test",
    applied: {
      mode: "auto",
      network:
        network === "allowlist"
          ? { kind: "allowlist", hosts: ["a.example"] }
          : { kind: "allowlist", hosts: [] },
    },
  });
  const preview = await withOrgScope(orgId, () => a.facts.preview(orgId, accountId, deviceId));
  // An ownerless provider keeps its sandbox under Full access.
  expect(preview.outsideSandboxCeiling).toBe(false);
  const consent = { deviceId, scopeRevision: preview.scopeRevision };
  await withOrgScope(orgId, () =>
    db
      .updateTable("conversations")
      .set({ permission_profile: "full-access", permission_consent: JSON.stringify(consent) })
      .where("id", "=", conversationId)
      .execute(),
  );
  const row = () =>
    withOrgScope(orgId, () =>
      db
        .selectFrom("conversations")
        .selectAll()
        .where("id", "=", conversationId)
        .executeTakeFirstOrThrow(),
    );
  const ctx = {
    orgId,
    deviceId,
    holderConversationId: conversationId,
    actor: { accountId, conversationId },
  };
  const view = async (r = a) =>
    withOrgScope(orgId, async () => r.facts.view(orgId, accountId, await row()));
  expect((await view()).profile).toBe("full-access");
  expect(
    (
      await withOrgScope(orgId, () =>
        a.authority.resolve(ctx, "exec", new AbortController().signal),
      )
    ).profile,
  ).toBe("full-access");
  return { a, accountId, orgId, deviceId, conversationId, row, view, consent, ctx };
}

it("unrelated-config-preserves-full-consent", async () => {
  const f = await consentFixture();
  const next = config();
  next.http.port = 38765;
  next.log.level = "warn";
  const b = readers(next);
  const before = await snapshot();
  const root = await f.row();
  expect((await b.publication.initialize()).outcome).toBe("matching");
  expect(
    (await b.publication.initialize({ activation: { expectedActiveHash: "f".repeat(64) } }))
      .outcome,
  ).toBe("already-active");
  expect(await snapshot()).toEqual(before);
  expect(await f.row()).toEqual(root);
  expect(await f.view(b)).toMatchObject({
    profile: "full-access",
    scopeRevision: f.consent.scopeRevision,
  });
  expect(
    (
      await withOrgScope(f.orgId, () =>
        b.authority.resolve(f.ctx, "exec", new AbortController().signal),
      )
    ).profile,
  ).toBe("full-access");
});

it("restricted-network-activation-preserves-full-consent", async () => {
  const f = await consentFixture();
  const b = readers(config("allowlist", []));
  const before = await f.row();
  const fullScope = await withOrgScope(f.orgId, () =>
    f.a.facts.scope(f.orgId, f.deviceId, null, null),
  );
  expect(
    (await withOrgScope(f.orgId, () => f.a.facts.readDevice(f.orgId, f.deviceId))).policy.network,
  ).toEqual({
    kind: "allowlist",
    hosts: ["a.example"],
  });
  expect(
    (
      await b.publication.initialize({
        activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
      })
    ).outcome,
  ).toBe("activated");
  expect(
    (await withOrgScope(f.orgId, () => b.facts.scope(f.orgId, f.deviceId, null, null)))
      .scopeRevision,
  ).toBe(fullScope.scopeRevision);
  expect(await f.row()).toEqual(before);
  expect((await f.view(b)).profile).toBe("full-access");
  const admit = () =>
    withOrgScope(f.orgId, () => b.authority.resolve(f.ctx, "exec", new AbortController().signal));
  // Consent survives narrowing, but the instance still has a.example until delivery.
  await expect(admit()).rejects.toMatchObject({
    code: "forbidden",
    message: expect.stringContaining("installed environment is not verified"),
  });
  await withOrgScope(f.orgId, async () => {
    const installed = await db
      .selectFrom("device_instances")
      .select(["generation", "instance_limits"])
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    expect(installed.instance_limits).toMatchObject({
      mode: "auto",
      network: { kind: "allowlist", hosts: ["a.example"] },
    });
    // Model the confirmed application on this same instance, leaving its roots and consent intact.
    const generation = installed.generation + 1;
    await db
      .updateTable("device_instances")
      .set({
        generation,
        instance_limits: instanceLimitsJson(
          { mode: "auto", network: { kind: "allowlist", hosts: [] } },
          undefined,
          undefined,
          generation,
        ),
      })
      .where("device_id", "=", f.deviceId)
      .where("generation", "=", installed.generation)
      .returning("device_id")
      .executeTakeFirstOrThrow();
  });
  const admitted = await admit();
  expect(admitted.profile).toBe("full-access");
  expect(admitted.rules.publicNetwork).toEqual({ allowlist: [] });
  expect(await f.row()).toEqual(before);
  await expect(
    withOrgScope(f.orgId, () => f.a.authority.resolve(f.ctx, "exec", new AbortController().signal)),
  ).rejects.toThrow(/current permission configuration/);
});

it("source labels normalize while delegated identity resolves current DB semantics", async () => {
  const f = await consentFixture();
  const same = config("allowlist", ["a.example", "a.example"]);
  expect(permissionConfigFingerprint(same)).toBe(permissionConfigFingerprint(config()));
  const env = { CAPYBARA_DEVICES__NETWORK__MODE: "allowlist" };
  const winning = resolveConfig({ ...config("open"), log: { level: "error" } }, env);
  const envReader = readers(winning, env);
  expect((await envReader.publication.initialize()).outcome).toBe("matching");
  expect((await f.view(envReader)).profile).toBe("full-access");
  const delegated = config();
  delete delegated.devices.network.hosts;
  expect(permissionConfigFingerprint(delegated)).not.toBe(permissionConfigFingerprint(config()));
  await db
    .insertInto("deployment_settings")
    .values({
      key: "devicesNetwork",
      value: JSON.stringify({ mode: "allowlist", hosts: ["a.example"] }),
    })
    .execute();
  const d = readers(delegated);
  await d.publication.initialize({
    activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
  });
  expect((await f.view(d)).profile).toBe("full-access");
  expect((await f.view(d)).scopeRevision).toBe(f.consent.scopeRevision);
  // Restoring the explicit host now widens the delegated empty list.
  await db
    .updateTable("deployment_settings")
    .set({ value: JSON.stringify({ mode: "allowlist", hosts: [] }) })
    .where("key", "=", "devicesNetwork")
    .execute();
  const explicit = readers(config());
  await explicit.publication.initialize({
    activation: { expectedActiveHash: permissionConfigFingerprint(delegated) },
  });
  expect((await f.view(explicit)).profile).toBe("approve-for-me");
});

it("abort-after-authority-before-commit rolls back the complete authority write", async () => {
  await publisher().initialize();
  const before = await snapshot();
  const staged = deferred();
  const resume = deferred();
  const abort = new AbortController();
  const ceilings = k.app.get(PermissionCeilingWrites);
  const original = ceilings.publishLocked.bind(ceilings);
  const spy = vi.spyOn(ceilings, "publishLocked").mockImplementation(async (...args) => {
    await original(...args);
    staged.resolve();
    await resume.promise;
  });
  const run = publisher(config("open")).initialize({
    activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
    startup: { signal: abort.signal, remainingMs: () => 30_000 },
  });
  const result = run.catch((e: unknown) => e);
  try {
    await staged.promise;
    abort.abort();
    expect(await result).toBeInstanceOf(Error);
    resume.resolve();
    expect(await snapshot()).toEqual(before);
  } finally {
    resume.resolve();
    spy.mockRestore();
  }
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it("shutdown-after-commit-dispatch-lost-ack resolves by idempotent authoritative retry", async () => {
  await publisher().initialize();
  const abort = new AbortController();
  const committed = deferred();
  const ack = deferred();
  const candidate = permissionConfigFingerprint(config("open"));
  let writer: pg.Client | undefined;
  const original = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const result = Reflect.apply(original, this, args);
    const [sql, values] = args;
    if (
      typeof sql === "string" &&
      /^update .*"permission_config_publication" set /i.test(sql) &&
      Array.isArray(values) &&
      values.includes(candidate)
    )
      writer = this;
    if (sql === "commit" && this === writer)
      return (result as Promise<unknown>).then(async (value) => {
        committed.resolve();
        await ack.promise;
        return value;
      });
    return result;
  } as typeof original);
  try {
    // An unrelated transaction can commit before the activation starts.
    await k.app.get(TransactionHost).run(async () => {});
    const b = publisher(config("open"));
    const activation = { expectedActiveHash: permissionConfigFingerprint(config()) };
    const run = b.initialize({
      activation,
      startup: { signal: abort.signal, remainingMs: () => 30_000 },
    });
    const result = run.catch((e: unknown) => e);
    await Promise.race([committed.promise, run]);
    abort.abort();
    expect(await result).toMatchObject({ outcome: "uncertain" });
    const before = await snapshot();
    expect(before.active).toMatchObject([{ fingerprint: candidate }]);
    spy.mockRestore();
    ack.resolve();
    expect((await b.initialize({ activation })).outcome).toBe("already-active");
    expect(await snapshot()).toEqual(before);
  } finally {
    ack.resolve();
    spy.mockRestore();
  }
});

async function intent(
  f: Awaited<ReturnType<typeof consentFixture>>,
  restricted = false,
  method: "exec" | "backgroundStart" = "exec",
) {
  return withOrgScope(f.orgId, async () => {
    if (restricted)
      await db
        .updateTable("conversations")
        .set({ permission_profile: "approve-for-me", permission_consent: null })
        .where("id", "=", f.conversationId)
        .execute();
    const scope = await f.a.authority.resolve(f.ctx, method, new AbortController().signal);
    await db
      .insertInto("sandbox_operation_intents")
      .values({
        operation_id: scope.operationId,
        org_id: f.orgId,
        account_id: f.accountId,
        device_id: f.deviceId,
        root_conversation_id: f.conversationId,
        conversation_id: f.conversationId,
        run_id: null,
        call_id: null,
        ordinal: 0,
        method: method === "backgroundStart" ? "background" : method,
        input_hash: "a".repeat(64),
        tag: deviceExecTag(Date.now(), randomUUID()),
        input: "{}",
        rules: JSON.stringify(scope.rules),
        epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
        provider: "@activation-test",
        provider_version: "test",
        instance_id: f.deviceId,
        instance_created_at: new Date(),
        deadline: new Date(Date.now() + 30_000),
        retain_until: new Date(Date.now() + 60_000),
        state: "admitted",
        execution_id: randomUUID(),
      })
      .execute();
    return scope.operationId;
  });
}
it.each(["exec", "backgroundStart"] as const)(
  "a host removal revokes the affected %s intents under every profile with one epoch and durable outbox",
  async (method) => {
    const full = await consentFixture("allowlist"),
      restricted = await consentFixture("allowlist"),
      excluded = await consentFixture("excluded");
    const fullId = await intent(full, false, method),
      restrictedId = await intent(restricted, true, method),
      excludedId = await intent(excluded, false, method);
    const operation = (orgId: string, id: string) =>
      withOrgScope(orgId, () =>
        db
          .selectFrom("sandbox_operation_intents")
          .select(["state", "rules", "revoke_acknowledged", "outcome_unknown"])
          .where("operation_id", "=", id)
          .executeTakeFirstOrThrow(),
      );
    const affected = [
      [full.orgId, fullId],
      [restricted.orgId, restrictedId],
    ] as const;
    for (const [orgId, id] of affected)
      expect((await operation(orgId, id)).rules.publicNetwork).toEqual({
        allowlist: ["a.example"],
      });
    expect((await operation(excluded.orgId, excludedId)).rules.publicNetwork).toEqual({
      allowlist: [],
    });
    const epoch = await db
      .selectFrom("permission_authority_epochs")
      .selectAll()
      .where("kind", "=", "platform")
      .executeTakeFirstOrThrow();
    await publisher(config("allowlist", [])).initialize({
      activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
    });
    const after = await db
      .selectFrom("permission_authority_epochs")
      .selectAll()
      .where("kind", "=", "platform")
      .executeTakeFirstOrThrow();
    expect(after.revision).toBe(epoch.revision + 1);
    expect(after.full_revision).toBe(epoch.full_revision);
    // Revocation owes an exact stop. No provider has acknowledged it here.
    for (const [orgId, id] of affected) {
      expect(await operation(orgId, id)).toMatchObject({
        state: "revoked",
        revoke_acknowledged: false,
        outcome_unknown: false,
      });
    }
    expect((await operation(excluded.orgId, excludedId)).state).toBe("admitted");
    const jobs = await asPlatform("Read the deployment-wide operation revocation fixture", () =>
      db
        .selectFrom("outbox")
        .select("job_id")
        .where(
          "job_id",
          "in",
          [fullId, restrictedId, excludedId].map((id) => `sandbox-operation-revoke-${id}`),
        )
        .execute(),
    );
    expect(jobs.map((job) => job.job_id).sort()).toEqual(
      affected.map(([, id]) => `sandbox-operation-revoke-${id}`).sort(),
    );
  },
);
it.each(["before-outbox", "before-commit"])(
  "activation fault %s rolls back publication, epochs and revokes",
  async (phase) => {
    const f = await consentFixture();
    await intent(f);
    const before = await snapshot();
    const root = await f.row();
    const ceilings = k.app.get(PermissionCeilingWrites);
    const original = ceilings.publishLocked.bind(ceilings);
    const spy = vi.spyOn(ceilings, "publishLocked").mockImplementation(async (...args) => {
      if (phase === "before-commit") await original(...args);
      throw new Error("injected activation fault");
    });
    try {
      await expect(
        publisher(config("open")).initialize({
          activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
        }),
      ).rejects.toThrow("injected activation fault");
      expect(await snapshot()).toEqual(before);
      expect(await f.row()).toEqual(root);
    } finally {
      spy.mockRestore();
    }
  },
);
it("candidate remains frozen when the source changes after load and before authority", async () => {
  await publisher().initialize();
  const next = config("open", ["b.example"]);
  const r = readers(next);
  const acquired = deferred(),
    resume = deferred();
  const ceilings = k.app.get(PermissionCeilingWrites);
  const original = ceilings.lock.bind(ceilings);
  const spy = vi.spyOn(ceilings, "lock").mockImplementation(async (...args) => {
    await original(...args);
    acquired.resolve();
    await resume.promise;
  });
  const run = r.publication.initialize({
    activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
  });
  try {
    await acquired.promise;
    next.devices.network.hosts = ["future.example"];
    resume.resolve();
    expect((await run).activeHash).toBe(permissionConfigFingerprint(config("open", ["b.example"])));
  } finally {
    resume.resolve();
    spy.mockRestore();
  }
});

it("activation conflict diagnostics expose only fingerprints and the command template", async () => {
  await publisher().initialize();
  const candidate = config("open", ["secret-host-sentinel.example"]);
  candidate.db.url = "postgres://secret-user:secret-password@secret-host/secret-database";
  const result = await publisher(candidate)
    .initialize({ activation: { expectedActiveHash: "0".repeat(64) } })
    .catch((e: unknown) => e);
  expect(result).toBeInstanceOf(Error);
  const message = (result as Error).message;
  expect(message).toContain(`active=${permissionConfigFingerprint(config())}`);
  expect(message).toContain(`candidate=${permissionConfigFingerprint(candidate)}`);
  expect(message).toContain("capybara start --activate-permission-config");
  expect(message).not.toContain("secret-");
});

it("already aborted startup leaves an absent or matching publication untouched", async () => {
  const abort = new AbortController();
  abort.abort();
  for (const initialized of [false, true]) {
    if (initialized) await publisher().initialize();
    const before = await snapshot();
    await expect(
      publisher().initialize({
        activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
        startup: { signal: abort.signal, remainingMs: () => 30_000 },
      }),
    ).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  }
});

it.each(["exec", "backgroundStart"] as const)(
  "actual org writer narrows %s authority under every profile",
  async (method) => {
    const f = await consentFixture();
    const fullId = await intent(f, false, method);
    const restrictedId = await intent(f, true, method);
    await withOrgScope(f.orgId, () =>
      k.app.get(OrgSettingsService).update(f.orgId, { deviceNetwork: { hosts: [] } }, f.accountId),
    );
    const rows = await withOrgScope(f.orgId, () =>
      db
        .selectFrom("sandbox_operation_intents")
        .select(["operation_id", "state"])
        .where("operation_id", "in", [fullId, restrictedId])
        .execute(),
    );
    // the sandbox is the same under every profile: Full access work loses the host too
    expect(rows.find((r) => r.operation_id === fullId)?.state).toBe("revoked");
    expect(rows.find((r) => r.operation_id === restrictedId)?.state).toBe("revoked");
  },
);

it("a platform host list that grows resets Full consent; one that only shrinks keeps it", async () => {
  const f = await consentFixture();
  await publisher(config("allowlist", [])).initialize({
    activation: { expectedActiveHash: permissionConfigFingerprint(config()) },
  });
  expect((await f.row()).permission_profile).toBe("full-access");
  expect((await f.view()).profile).toBe("full-access");
  await publisher(config("allowlist", ["b.example"])).initialize({
    activation: { expectedActiveHash: permissionConfigFingerprint(config("allowlist", [])) },
  });
  expect((await f.row()).permission_profile).toBe("approve-for-me");
  const changed = await withOrgScope(f.orgId, () =>
    db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", f.conversationId)
      .where("type", "=", "permission_profile_changed")
      .execute(),
  );
  expect(changed.at(-1)?.payload).toMatchObject({ newProfile: "approve-for-me" });
});

it("a widening preserves owner consent and resets ownerless consent", async () => {
  const f = await rootFixture();
  const row = () =>
    withOrgScope(f.orgId, () =>
      db
        .selectFrom("conversations")
        .select(["permission_profile", "permission_consent"])
        .where("id", "=", f.conversationId)
        .executeTakeFirstOrThrow(),
    );
  const activate = (from: ReturnType<typeof config>, to: ReturnType<typeof config>) =>
    publisher(to).initialize({
      activation: { expectedActiveHash: permissionConfigFingerprint(from) },
    });
  const markOwner = (owner: boolean) =>
    withOrgScope(f.orgId, () =>
      db
        .updateTable("conversations")
        .set({
          permission_profile: "full-access",
          permission_consent: JSON.stringify({
            deviceId: f.deviceId,
            scopeRevision: "test",
            ...(owner && { owner: true }),
          }),
        })
        .where("id", "=", f.conversationId)
        .execute(),
    );
  const fullRevision = async () =>
    (
      await db
        .selectFrom("permission_authority_epochs")
        .select("full_revision")
        .where("kind", "=", "device")
        .where("id", "=", f.deviceId)
        .executeTakeFirst()
    )?.full_revision ?? 0;
  await markOwner(true);
  const revision = await fullRevision();
  const consent = await row();
  await activate(config(), config("open"));
  expect(await row()).toEqual(consent);
  expect(await fullRevision()).toBe(revision);
  await activate(config("open"), config());
  await markOwner(false);
  await activate(config(), config("open"));
  expect(await row()).toEqual({ permission_profile: "approve-for-me", permission_consent: null });
  expect(await fullRevision()).toBe(revision + 1);
});
