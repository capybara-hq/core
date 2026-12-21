import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRlsTestDb, startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import {
  checkGrantRealms,
  ExtensionRevisionGrants,
  effectiveKeys,
  effectiveRealms,
  fullAccessKey,
  type NewRevisionGrant,
  purposesDigest,
  type RevisionGrant,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";

/**
 * The revision grant store (plan task 1.2a): grants bound to an exact package revision and its
 * review generation, their state transitions, per-realm full access, the approved and candidate
 * revision of an install, the grant epoch bump of every write, erasure and RLS. Shadow mode:
 * nothing here is read by admission yet.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let grants: ExtensionRevisionGrants;
let txHost: ReturnType<typeof databaseHandles>["txHost"];

const hex = (seed: string) => createHash("sha512").update(seed).digest("hex");
const revision = (plugin: string, version: string): RevisionIdentity => ({
  plugin,
  version,
  sha512: hex(`${plugin}@${version}`),
});

const purposes = [
  { key: "permissions.storage", zh: "存储附件", en: "Stores attachments" },
  { key: "permissions.network:api.example.com", zh: "调用接口", en: "Calls the API" },
  { key: "table:todos", zh: "保存待办", en: "Keeps the to-dos" },
];
const serverFullAccess = {
  key: fullAccessKey("server"),
  zh: "在内核进程中运行",
  en: "Runs in the kernel process",
};

const publisher = {
  evidence: "verified",
  identity: { issuer: "https://token.actions.githubusercontent.com", identity: "repo:acme/x" },
} as const;

const grant = (
  rev: RevisionIdentity,
  overrides: Partial<NewRevisionGrant> = {},
): NewRevisionGrant => ({
  revision: rev,
  purposes,
  reviewHash: `review-${rev.version}`,
  approvalScope: { mode: "all" },
  source: "review",
  publisher: { evidence: "none" },
  approvedBy: "admin",
  ...overrides,
});

async function seedInstall(db: ReturnType<typeof createDb>, plugin: string, version: string) {
  const sha256 = createHash("sha256").update(`${plugin}@${version}`).digest("hex");
  await sql`INSERT INTO capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
    VALUES (${sha256}, ${plugin}, ${`@acme/plugin-${plugin}`}, ${version}, 1, '{}', 'pg', 'file', 'upload')
    ON CONFLICT DO NOTHING`.execute(db);
  await sql`INSERT INTO capybara.extension_installs (name, sha256, version, source)
    VALUES (${plugin}, ${sha256}, ${version}, 'file')`.execute(db);
}

const readEpoch = async (db: Parameters<ReturnType<typeof sql>["execute"]>[0]) =>
  BigInt(
    (
      await sql<{
        epoch: string;
      }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(db)
    ).rows[0]?.epoch ?? "0",
  );
/** Sessions of this database matching a pg_stat_activity condition. */
const sessions = async (condition: string) =>
  Number(
    (
      await sql<{ count: string }>`SELECT count(*)::text AS count FROM pg_stat_activity
        WHERE datname = current_database() AND ${sql.raw(condition)}`.execute(raw)
    ).rows[0]?.count ?? 0,
  );
const moved = async (write: () => Promise<unknown>) => {
  const before = await readEpoch(raw);
  await write();
  return (await readEpoch(raw)) - before;
};

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 4);
  const handles = databaseHandles(raw, createLogger("error"));
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
  txHost = handles.txHost;
  await sql`INSERT INTO capybara.accounts (id, display_name)
    VALUES ('admin', 'Admin'), ('leaver', 'Leaver')`.execute(raw);
  await sql`INSERT INTO capybara.orgs (id, slug, name)
    VALUES ('org-a', 'a', 'A'), ('org-b', 'b', 'B'), ('org-gone', 'gone', 'Gone')`.execute(raw);
});
afterAll(async () => {
  await raw?.destroy();
  await pgc?.stop();
});

describe("record and read", () => {
  it("round-trips a grant with sorted keys, its digest, a realm and a named scope", async () => {
    const rev = revision("roundtrip", "1.0.0");
    const stored = await grants.record(
      grant(rev, {
        purposes: [...purposes, serverFullAccess],
        realms: { server: ["host.no-isolation", "host.no-isolation"] },
        approvalScope: { mode: "named", orgs: ["org-b", "org-a"] },
        publisher: {
          evidence: "verified",
          identity: {
            issuer: "https://token.actions.githubusercontent.com",
            identity: "repo:acme/x",
          },
        },
      }),
    );
    expect(stored).toMatchObject({
      revision: rev,
      generation: 1,
      keys: [
        fullAccessKey("server"),
        "permissions.network:api.example.com",
        "permissions.storage",
        "table:todos",
      ],
      purposesDigest: purposesDigest([...purposes, serverFullAccess]),
      realms: { server: ["host.no-isolation"] },
      approvalScope: { mode: "named", orgs: ["org-a", "org-b"] },
      source: "review",
      authority: "super_admin",
      publisherEvidence: "verified",
      state: "approved",
      disabledKeys: [],
      retiredKeys: [],
      approvedBy: "admin",
    });
    expect(effectiveRealms(stored)).toEqual({ server: ["host.no-isolation"] });
    expect(await grants.get(rev)).toEqual(stored);
    expect(await grants.live(rev)).toEqual(stored);
    expect(await grants.forPlugin("roundtrip")).toEqual([stored]);
  });

  it("returns the stored grant for the same review and refuses another review while live", async () => {
    const rev = revision("idempotent", "1.0.0");
    const first = await grants.record(grant(rev));
    expect(await grants.record(grant(rev))).toEqual(first);
    await expect(grants.record(grant(rev, { reviewHash: "other" }))).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("another review"),
    });
  });

  it.each([
    ["the same review: both get the winner's grant", "review-1.0.0", "fulfilled"],
    ["another review: the loser gets a typed conflict", "other-review", "rejected"],
  ])("records concurrently with %s", async (_name, secondReview, outcome) => {
    const rev = revision(`racing-${outcome}`, "1.0.0");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const firstInserted = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    // The first transaction inserts and stays open, so the second really waits on its row. The
    // second starts only once the first's record has returned (its row is written): an idle
    // session alone is no such signal, since a transaction is idle between its own statements.
    const first = txHost.run(async () => {
      const recorded = await grants.record(grant(rev));
      inserted();
      await barrier;
      return recorded;
    });
    await firstInserted;
    const second = grants.record(grant(rev, { reviewHash: secondReview }));
    second.catch(() => {});
    await vi.waitFor(
      async () => expect(await sessions("wait_event_type = 'Lock'")).toBeGreaterThan(0),
      { timeout: 10_000 },
    );
    release();
    const winner = await first;
    const [result] = await Promise.allSettled([second]);
    expect(result?.status).toBe(outcome);
    if (result?.status === "fulfilled") expect(result.value).toEqual(winner);
    else expect(result?.reason).toMatchObject({ code: "conflict" });
    expect(await grants.history(rev)).toHaveLength(1);
  });

  it.each(["revoke", "retireKeys", "retireForcing"] as const)(
    "uses the successor when %s races a scope replacement",
    async (operation) => {
      const rev = revision(`scope-race-${operation}`, "1.0.0");
      const prior = grant(rev, {
        approvalScope: { mode: "optional" },
        purposes: [...purposes, serverFullAccess],
        realms: { server: ["host.no-isolation"] },
      });
      const previous = await grants.record(prior);
      const next = { ...prior, approvalScope: { mode: "all" } as const, reviewHash: "wider" };
      await expect(
        txHost.run(() => grants.replaceApprovalScope(next, previous, "token")),
      ).rejects.toMatchObject({ code: "invalid" });
      let locked!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let replace!: () => void;
      const mayReplace = new Promise<void>((resolve) => {
        replace = resolve;
      });
      const replacing = txHost.run(async () => {
        const tx = txHost.current();
        if (!tx) throw new Error("Expected the replacement transaction");
        await sql`SELECT generation FROM capybara.extension_revision_grants
          WHERE plugin = ${rev.plugin} FOR NO KEY UPDATE`.execute(tx);
        locked();
        await mayReplace;
        return grants.replaceApprovalScope(next, previous);
      });
      await lockHeld;
      const withdrawal =
        operation === "revoke"
          ? grants.revoke(rev, "admin")
          : operation === "retireKeys"
            ? grants.retireKeys(rev, [purposes[0]?.key as string], "admin")
            : grants.retireForcing(rev, "server", "host.no-isolation", "admin");
      withdrawal.catch(() => {});
      try {
        await vi.waitFor(
          async () => expect(await sessions("wait_event_type = 'Lock'")).toBeGreaterThan(0),
          { timeout: 10_000 },
        );
      } finally {
        replace();
      }
      expect((await replacing).generation).toBe(2);
      const withdrawn = await withdrawal;
      expect(withdrawn.generation).toBe(2);
      switch (operation) {
        case "revoke":
          expect(withdrawn.state).toBe("revoked");
          break;
        case "retireKeys":
          expect(withdrawn.retiredKeys).toEqual([purposes[0]?.key]);
          break;
        case "retireForcing":
          expect(withdrawn.retiredForcing).toEqual({ server: ["host.no-isolation"] });
          break;
      }
    },
  );

  it("digests purposes independently of row order, and a changed string changes the digest", () => {
    expect(purposesDigest([...purposes].reverse())).toBe(purposesDigest(purposes));
    expect(
      purposesDigest(purposes.map((row, i) => (i === 0 ? { ...row, en: `${row.en}.` } : row))),
    ).not.toBe(purposesDigest(purposes));
  });

  it.each([
    ["a missing purpose language", { purposes: [{ key: "k", zh: "", en: "x" }] }],
    ["a duplicate key", { purposes: [purposes[0], purposes[0]] as NewRevisionGrant["purposes"] }],
    ["a realm without forcing keys", { realms: { server: [] } }],
    ["a realm without its full-access key", { realms: { server: ["host.no-isolation"] } }],
    ["a full-access key without its realm", { purposes: [...purposes, serverFullAccess] }],
    ["an empty named scope", { approvalScope: { mode: "named", orgs: [] } as const }],
    ["continuity without a source", { source: "continuity" } as const],
  ])("refuses %s", async (_name, overrides) => {
    await expect(
      grants.record(grant(revision("invalid", "1.0.0"), overrides as Partial<NewRevisionGrant>)),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it.each([
    ["permissions.deviceaccess.host:agents", "device"],
    ["permissions.fullaccess.rawegress", "server"],
    ["permissions.client", "browser"],
  ] as const)("rejects %s without the %s realm", async (key, missing) => {
    const other = missing === "device" ? "server" : "device";
    const host = key.includes(".host:");
    await expect(
      grants.record(
        grant(revision("missing-realm", "1.0.0"), {
          purposes: [
            { key, zh: "服务", en: "Service" },
            ...(host ? [{ ...serverFullAccess, key: fullAccessKey(other) }] : []),
          ],
          realms: host ? { [other]: [key] } : {},
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining(missing) });
  });

  it.each([false, true])(
    "records service access without a server grant (host: %s)",
    async (host) => {
      const key = "permissions.deviceaccess.host:agents";
      const recorded = await grants.record(
        grant(revision(host ? "host-agent" : "sandbox-agent", "1.0.0"), {
          purposes: [
            { key: "permissions.deviceaccess:agents", zh: "服务", en: "Service" },
            ...(host
              ? [
                  { key, zh: "本机服务", en: "Host service" },
                  { ...serverFullAccess, key: fullAccessKey("device") },
                ]
              : []),
          ],
          realms: host ? { device: [key] } : {},
        }),
      );
      expect(effectiveRealms(recorded)).toEqual(host ? { device: [key] } : {});
    },
  );

  it("reports only live grants missing required realms without changing the grant epoch", async () => {
    const rev = revision("old-host-grant", "1.0.0");
    const retired = revision("old-revoked", "1.0.0");
    await grants.record(grant(rev));
    await grants.record(grant(retired));
    await grants.revoke(retired, "admin");
    // Model grants persisted before the store checked the realms forced by permission keys.
    await sql`UPDATE capybara.extension_revision_grants
      SET keys = '["permissions.deviceaccess.host:agents"]'::jsonb
      WHERE plugin IN (${rev.plugin}, ${retired.plugin})`.execute(raw);
    const before = await readEpoch(raw);
    expect(await checkGrantRealms(kernelDb(raw))).toEqual([
      { ...rev, generation: 1, missing: ["device"] },
    ]);
    expect(await readEpoch(raw)).toBe(before);
  });

  it("refuses a revision whose sha512 is not lowercase hex", async () => {
    await expect(
      grants.record(grant({ plugin: "bad", version: "1.0.0", sha512: "sha512-abc" })),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("carries the source grant's authority through continuity, from a live grant only", async () => {
    const source = revision("continued", "1.0.0");
    await grants.record(grant(source, { source: "operator_cli", approvedBy: null, publisher }));
    const next = revision("continued", "1.1.0");
    const continued = await grants.record(
      grant(next, { source: "continuity", continuedFrom: source, approvedBy: null, publisher }),
    );
    expect(continued).toMatchObject({
      source: "continuity",
      authority: "operator",
      continuedFrom: { ...source, generation: 1 },
    });
    const third = await grants.record(
      grant(revision("continued", "1.2.0"), {
        source: "continuity",
        continuedFrom: next,
        approvedBy: null,
        publisher,
      }),
    );
    expect(third.authority).toBe("operator");
    await grants.revoke(source, "admin");
    // Each revision has its own grant: revoking the source leaves its continuations live.
    expect((await grants.live(next))?.state).toBe("approved");
    await expect(
      grants.record(
        grant(revision("continued", "1.3.0"), {
          source: "continuity",
          continuedFrom: source,
          publisher,
        }),
      ),
    ).rejects.toMatchObject({ code: "not_live" });
    await expect(
      grants.record(
        grant(revision("continued", "1.4.0"), {
          source: "continuity",
          continuedFrom: revision("elsewhere", "1.0.0"),
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  describe("continuity conditions", () => {
    const base = revision("cont-base", "1.0.0");
    const named = revision("cont-named", "1.0.0");
    beforeAll(async () => {
      await grants.record(
        grant(base, {
          purposes: [...purposes, serverFullAccess],
          realms: { server: ["host.no-isolation", "unsupported provider contract"] },
          publisher,
        }),
      );
      await grants.revokeKeys(base, ["permissions.storage"], "admin");
      await grants.retireForcing(base, "server", "host.no-isolation", null);
      await grants.record(
        grant(named, { approvalScope: { mode: "named", orgs: ["org-a"] }, publisher }),
      );
    });
    const continuing = (from: RevisionIdentity, overrides: Partial<NewRevisionGrant>) =>
      grants.record(
        grant(revision(from.plugin, `2.${Math.random().toString(36).slice(2, 8)}`), {
          source: "continuity",
          continuedFrom: from,
          publisher,
          purposes: purposes.filter((row) => row.key !== "permissions.storage"),
          ...overrides,
        }),
      );

    it("accepts a subset with identical purposes, the remaining realm and the same publisher", async () => {
      const ok = await continuing(base, {
        purposes: [...purposes.filter((r) => r.key !== "permissions.storage"), serverFullAccess],
        realms: { server: ["unsupported provider contract"] },
      });
      expect(ok).toMatchObject({ source: "continuity", authority: "super_admin" });
    });

    it.each<[string, Partial<NewRevisionGrant>]>([
      ["a revoked key of the source", { purposes }],
      [
        "a key the source never had",
        {
          purposes: [{ key: "permissions.secrets", zh: "密钥", en: "Secrets" }],
        },
      ],
      [
        "a changed purpose",
        {
          purposes: [{ key: "table:todos", zh: "保存待办", en: "Keeps to-dos" }],
        },
      ],
      [
        "a retired forcing key",
        {
          purposes: [serverFullAccess],
          realms: { server: ["host.no-isolation"] },
        },
      ],
      ["no publisher evidence", { publisher: { evidence: "none" } }],
      [
        "another publisher",
        {
          publisher: { evidence: "verified", identity: { issuer: "x", identity: "someone-else" } },
        },
      ],
    ])("refuses %s", async (_name, overrides) => {
      await expect(continuing(base, overrides)).rejects.toMatchObject({ code: "not_continuous" });
    });

    it("refuses a wider scope and new named orgs", async () => {
      await expect(
        continuing(named, { approvalScope: { mode: "optional" } }),
      ).rejects.toMatchObject({ code: "not_continuous" });
      await expect(
        continuing(named, { approvalScope: { mode: "named", orgs: ["org-a", "org-b"] } }),
      ).rejects.toMatchObject({ code: "not_continuous" });
      await expect(
        continuing(named, { approvalScope: { mode: "named", orgs: ["org-a"] } }),
      ).resolves.toMatchObject({ approvalScope: { mode: "named", orgs: ["org-a"] } });
    });
  });
});

describe("state transitions", () => {
  it("partially revokes, then revokes when every key is withdrawn", async () => {
    const rev = revision("partial", "1.0.0");
    await grants.record(grant(rev));
    const partial = await grants.revokeKeys(rev, ["permissions.storage"], "admin");
    expect(partial).toMatchObject({
      state: "partially_revoked",
      disabledKeys: ["permissions.storage"],
    });
    expect(partial.purposes).toHaveLength(3);
    expect(effectiveKeys(partial)).toEqual(["permissions.network:api.example.com", "table:todos"]);
    expect(await grants.live(rev)).toBeDefined();
    const revoked = await grants.revokeKeys(
      rev,
      ["permissions.network:api.example.com", "table:todos"],
      "admin",
    );
    expect(revoked).toMatchObject({ state: "revoked", stateChangedBy: "admin" });
    expect(await grants.live(rev)).toBeUndefined();
  });

  it("revokes one full-access realm and keeps the rest of the grant serving", async () => {
    const rev = revision("realm-revoke", "1.0.0");
    await grants.record(
      grant(rev, { purposes: [...purposes, serverFullAccess], realms: { server: ["x"] } }),
    );
    const after = await grants.revokeKeys(rev, [fullAccessKey("server")], "admin");
    expect(after.state).toBe("partially_revoked");
    expect(effectiveRealms(after)).toEqual({});
    expect(effectiveKeys(after)).toHaveLength(3);
  });

  it("retires the host reason per realm and only then the realm, keeping the grant live", async () => {
    const rev = revision("realm-retire", "1.0.0");
    await grants.record(
      grant(rev, {
        purposes: [...purposes, serverFullAccess],
        realms: { server: ["host.no-isolation", "unsupported provider contract"] },
      }),
    );
    const first = await grants.retireForcing(rev, "server", "host.no-isolation", null);
    expect(first.state).toBe("approved");
    expect(effectiveRealms(first)).toEqual({ server: ["unsupported provider contract"] });
    const second = await grants.retireForcing(rev, "server", "unsupported provider contract", null);
    expect(second).toMatchObject({ state: "approved", retiredKeys: [fullAccessKey("server")] });
    expect(effectiveRealms(second)).toEqual({});
    expect(effectiveKeys(second)).toHaveLength(3);
    await expect(grants.retireForcing(rev, "browser", "x", null)).rejects.toMatchObject({
      code: "unknown_keys",
    });
    // Revoking the remaining keys revokes the grant; retired keys do not keep it alive.
    const revoked = await grants.revokeKeys(rev, effectiveKeys(second), "admin");
    expect(revoked.state).toBe("revoked");
  });

  it("refuses unknown keys and transitions out of a terminal state", async () => {
    const rev = revision("terminal", "1.0.0");
    await grants.record(grant(rev));
    await expect(grants.revokeKeys(rev, ["nope"], null)).rejects.toMatchObject({
      code: "unknown_keys",
    });
    await expect(grants.revokeKeys(rev, [], null)).rejects.toMatchObject({ code: "unknown_keys" });
    await grants.retire(rev, null);
    expect((await grants.get(rev))?.state).toBe("retired");
    await expect(grants.revoke(rev, null)).rejects.toMatchObject({ code: "terminal" });
    await expect(grants.retire(rev, null)).rejects.toMatchObject({ code: "terminal" });
    await expect(grants.retireKeys(rev, ["table:todos"], null)).rejects.toMatchObject({
      code: "terminal",
    });
    await expect(grants.revoke(revision("absent", "1.0.0"), null)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it.each([
    ["automatic approval", { source: "auto" as const }],
    ["an operator preseed", { source: "operator_config" as const }],
  ])("never revives a revoked revision through %s", async (_name, overrides) => {
    const rev = revision(`revive-${overrides.source}`, "1.0.0");
    await grants.record(grant(rev));
    await grants.revoke(rev, "admin");
    await expect(
      grants.record(grant(rev, { ...overrides, approvedBy: null, reviewHash: "again" })),
    ).rejects.toMatchObject({ code: "terminal" });
  });

  it("never revives a retired revision through continuity; the operator CLI may", async () => {
    const source = revision("revive-cont", "1.0.0");
    const target = revision("revive-cont", "1.1.0");
    await grants.record(grant(source, { publisher }));
    await grants.record(grant(target, { publisher }));
    await grants.retire(target, null);
    await expect(
      grants.record(grant(target, { source: "continuity", continuedFrom: source, publisher })),
    ).rejects.toMatchObject({ code: "terminal" });
    await expect(
      grants.record(grant(target, { source: "operator_cli", approvedBy: null, reviewHash: "cli" })),
    ).resolves.toMatchObject({ generation: 2, authority: "operator" });
  });

  it.each(["test", "production"])(
    "a person's review supersedes an automatic grant (NODE_ENV=%s)",
    async (env) => {
      const rev = revision(`supersede-auto-${env}`, "1.0.0");
      const auto = await grants.record(
        grant(rev, { source: "auto", approvedBy: null, reviewHash: "auto" }),
      );
      expect(auto).toMatchObject({ generation: 1, authority: "auto" });
      // a key revoked from the automatic generation stays revoked in the review's
      const key = auto.keys[0] as string;
      await grants.revokeKeys(rev, [key], "admin");
      const nodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = env;
      try {
        const person = await grants.record(grant(rev, { reviewHash: "person" }));
        expect(person).toMatchObject({
          generation: 2,
          authority: "super_admin",
          state: "partially_revoked",
          disabledKeys: [key],
        });
        expect((await grants.history(rev)).map((g) => [g.generation, g.state])).toEqual([
          [1, "retired"],
          [2, "partially_revoked"],
        ]);
      } finally {
        process.env.NODE_ENV = nodeEnv;
      }
    },
  );

  it("restores only what was reviewed: another revocation since refuses the restore", async () => {
    const rev = revision("restore-bound", "1.0.0");
    const first = await grants.record(grant(rev));
    const [a, b] = first.keys as [string, string];
    const revoked = await grants.revokeKeys(rev, [a], "admin");
    // reviewed with `a` revoked; the super admin revokes `b` before the operator restores
    await grants.revokeKeys(rev, [b], "admin");
    await expect(
      grants.restoreKeys(rev, [a], null, {
        generation: revoked.generation,
        disabledKeys: revoked.disabledKeys,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const now = (await grants.get(rev)) as RevisionGrant;
    const restored = await grants.restoreKeys(rev, [a], null, {
      generation: now.generation,
      disabledKeys: now.disabledKeys,
    });
    expect(restored).toMatchObject({ state: "partially_revoked", disabledKeys: [b] });
  });

  it("reopens a grant revoked key by key with its revocations: it stays revoked", async () => {
    const rev = revision("reopen-keys", "1.0.0");
    const first = await grants.record(grant(rev, { reviewHash: "first" }));
    await grants.revokeKeys(rev, first.keys, "admin");
    expect((await grants.get(rev))?.state).toBe("revoked");
    // a plain review reopens it, but restores nothing: every key stays revoked
    const reopened = await grants.record(grant(rev, { reviewHash: "second" }));
    expect(reopened).toMatchObject({ generation: 2, state: "revoked" });
    expect([...reopened.disabledKeys].sort()).toEqual([...first.keys].sort());
  });

  it("replaces host grant scope while keeping device full access revoked", async () => {
    const rev = revision("host-scope", "1.0.0");
    const host = "permissions.deviceaccess.host:agents";
    const device = fullAccessKey("device");
    const input = grant(rev, {
      purposes: [
        { key: host, zh: "运行服务", en: "Run the host service" },
        { key: device, zh: "设备访问", en: "Full device access" },
        serverFullAccess,
      ],
      realms: { device: [host], server: [host] },
    });
    await grants.record(input);
    const revoked = await grants.revokeKeys(rev, [device], "admin");
    const next = await txHost.run(() =>
      grants.replaceApprovalScope(
        { ...input, reviewHash: "narrow-scope", approvalScope: { mode: "named", orgs: ["org-a"] } },
        revoked,
      ),
    );
    expect(next).toMatchObject({
      generation: 2,
      state: "partially_revoked",
      disabledKeys: [device],
      approvalScope: { mode: "named", orgs: ["org-a"] },
    });
    expect(next.keys).toContain(device);
    expect(effectiveRealms(next)).toEqual({ server: [host] });
    expect(await grants.live(rev)).toEqual(next);
  });

  it("replaces a live generation afresh: revocations carry over, retirements do not", async () => {
    const rev = revision("replace-fresh", "1.0.0");
    const first = await grants.record(
      grant(rev, { reviewHash: "first", approvedBy: null, source: "operator_cli" }),
    );
    const key = first.keys[0] as string;
    const revoked = await grants.revokeKeys(rev, [key], null);
    const next = await txHost.run(() =>
      grants.replaceApprovalScope(
        grant(rev, { reviewHash: "second", approvedBy: null, source: "operator_cli" }),
        revoked,
        undefined,
        { fresh: true },
      ),
    );
    // a review never restores a revoked key: restoring is its own flow
    expect(next).toMatchObject({
      generation: 2,
      state: "partially_revoked",
      disabledKeys: [key],
      retiredKeys: [],
    });
  });

  it("opens the next generation for a new review after revocation, keeping the history", async () => {
    const rev = revision("rereview", "1.0.0");
    await grants.record(grant(rev, { reviewHash: "first" }));
    await grants.revoke(rev, "admin");
    const again = await grants.record(grant(rev, { reviewHash: "second" }));
    expect(again).toMatchObject({ generation: 2, state: "approved", reviewHash: "second" });
    expect((await grants.history(rev)).map((g) => [g.generation, g.state])).toEqual([
      [1, "revoked"],
      [2, "approved"],
    ]);
    expect(await grants.live(rev)).toEqual(again);
  });

  it("keeps the table consistent", async () => {
    const rev = revision("constraint", "1.0.0");
    await grants.record(grant(rev));
    await expect(
      sql`UPDATE capybara.extension_revision_grants SET disabled_keys = '["table:todos"]'
        WHERE plugin = 'constraint'`.execute(raw),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`UPDATE capybara.extension_revision_grants SET state = 'partially_revoked',
        disabled_keys = '["not-a-key"]' WHERE plugin = 'constraint'`.execute(raw),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`UPDATE capybara.extension_revision_grants SET retired_forcing = '{"server": ["x"]}'
        WHERE plugin = 'constraint'`.execute(raw),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`UPDATE capybara.extension_revision_grants SET realms = '{"kernel": ["x"]}'
        WHERE plugin = 'constraint'`.execute(raw),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`INSERT INTO capybara.extension_revision_grants (plugin, version, sha512, generation, keys,
          purposes, purposes_digest, review_hash, approval_scope, source, authority, publisher_evidence)
        SELECT plugin, version, sha512, 2, keys, purposes, purposes_digest, 'x', approval_scope,
          source, authority, publisher_evidence
        FROM capybara.extension_revision_grants WHERE plugin = 'constraint'`.execute(raw),
    ).rejects.toThrow(/extension_revision_grants_live_uq/);
  });
});

describe("install revisions", () => {
  it("accepts a candidate without a grant and promotes only a live grant", async () => {
    await seedInstall(raw, "installed", "1.0.0");
    expect(await grants.installRevisions("installed")).toEqual({
      approved: undefined,
      candidate: undefined,
    });
    const candidate = revision("installed", "1.0.0");
    await grants.setCandidate("installed", candidate);
    expect((await grants.installRevisions("installed")).candidate).toEqual(candidate);
    await expect(grants.promote(candidate)).rejects.toMatchObject({ code: "not_found" });

    await grants.record(grant(candidate));
    await grants.promote(candidate);
    expect(await grants.installRevisions("installed")).toEqual({
      approved: { ...candidate, generation: 1 },
      candidate: undefined,
    });

    const next = revision("installed", "1.1.0");
    await grants.setCandidate("installed", next);
    await grants.record(grant(next));
    await grants.revoke(next, "admin");
    await expect(grants.promote(next)).rejects.toMatchObject({ code: "terminal" });
    expect((await grants.installRevisions("installed")).approved).toEqual({
      ...candidate,
      generation: 1,
    });
    await grants.setCandidate("installed", null);
    expect((await grants.installRevisions("installed")).candidate).toBeUndefined();
  });

  it("moves the install to a replacement born revoked once its keys are restored", async () => {
    await seedInstall(raw, "replace-restore", "1.0.0");
    const rev = revision("replace-restore", "1.0.0");
    const operator = { approvedBy: null, source: "operator_cli" as const };
    const first = await grants.record(grant(rev, { reviewHash: "first", ...operator }));
    await grants.promote(rev);
    const kept = first.keys[0] as string;
    const revoked = await grants.revokeKeys(rev, [kept], null);
    // the replacing review has only `kept`: the carried revocation covers every key
    const born = await txHost.run(() =>
      grants.replaceApprovalScope(
        grant(rev, {
          reviewHash: "second",
          ...operator,
          purposes: purposes.filter((p) => p.key === kept),
        }),
        revoked,
        undefined,
        { fresh: true },
      ),
    );
    expect(born).toMatchObject({ generation: 2, state: "revoked", disabledKeys: [kept] });
    expect((await grants.installRevisions("replace-restore")).approved?.generation).toBe(1);
    await grants.restoreKeys(rev, [kept], null, { generation: 2, disabledKeys: [kept] });
    expect((await grants.installRevisions("replace-restore")).approved?.generation).toBe(2);
  });

  it("keeps a candidate another request set when promoting a different revision", async () => {
    await seedInstall(raw, "keeps", "1.0.0");
    const approved = revision("keeps", "1.0.0");
    const waiting = revision("keeps", "2.0.0");
    await grants.record(grant(approved));
    await grants.setCandidate("keeps", waiting);
    await grants.promote(approved);
    expect(await grants.installRevisions("keeps")).toEqual({
      approved: { ...approved, generation: 1 },
      candidate: waiting,
    });
  });

  it("refuses a candidate of another plugin and an approved revision without a grant", async () => {
    await seedInstall(raw, "guarded", "1.0.0");
    await expect(grants.setCandidate("guarded", revision("other", "1.0.0"))).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(
      sql`UPDATE capybara.extension_installs SET approved_version = '9.9.9',
        approved_sha512 = ${hex("missing")}, approved_generation = 1
        WHERE name = 'guarded'`.execute(raw),
    ).rejects.toThrow(/foreign key/);
    await expect(grants.setCandidate("nobody", null)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("grant epoch", () => {
  it("bumps once for each write and never for a read", async () => {
    await seedInstall(raw, "epoch", "1.0.0");
    const rev = revision("epoch", "1.0.0");
    expect(await moved(() => grants.record(grant(rev)))).toBe(1n);
    expect(await moved(() => grants.record(grant(rev)))).toBe(0n);
    expect(await moved(() => grants.get(rev))).toBe(0n);
    expect(await moved(() => grants.setCandidate("epoch", rev))).toBe(1n);
    expect(await moved(() => grants.promote(rev))).toBe(1n);
    expect(await moved(() => grants.retireKeys(rev, ["permissions.storage"], null))).toBe(1n);
    expect(await moved(() => grants.revokeKeys(rev, ["table:todos"], "admin"))).toBe(1n);
    expect(await moved(() => grants.revoke(rev, "admin"))).toBe(1n);
    const named = revision("epoch-named", "1.0.0");
    expect(
      await moved(() =>
        grants.record(grant(named, { approvalScope: { mode: "named", orgs: ["org-a"] } })),
      ),
    ).toBe(1n);
    expect(await moved(() => grants.retire(named, null))).toBe(1n);
  });

  it("bumps for a TRUNCATE of a grant table", async () => {
    const rollback = new Error("roll back");
    let bumped = 0n;
    await raw
      .transaction()
      .execute(async (tx) => {
        const before = await readEpoch(tx);
        await sql`TRUNCATE capybara.extension_revision_grant_orgs`.execute(tx);
        bumped = (await readEpoch(tx)) - before;
        throw rollback;
      })
      .catch((err: unknown) => {
        if (err !== rollback) throw err;
      });
    expect(bumped).toBe(1n);
  });
});

describe("erasure", () => {
  it("clears an erased approver without bumping the epoch", async () => {
    const rev = revision("erased-approver", "1.0.0");
    await grants.record(grant(rev, { approvedBy: "leaver" }));
    await grants.retireKeys(rev, ["table:todos"], "leaver");
    expect(
      await moved(() => sql`DELETE FROM capybara.accounts WHERE id = 'leaver'`.execute(raw)),
    ).toBe(0n);
    expect(await grants.live(rev)).toMatchObject({ approvedBy: null, stateChangedBy: null });
  });

  it("drops a deleted org from named scopes, which bumps the epoch", async () => {
    const rev = revision("org-gone", "1.0.0");
    await grants.record(
      grant(rev, { approvalScope: { mode: "named", orgs: ["org-gone", "org-a"] } }),
    );
    expect(
      await moved(() => sql`DELETE FROM capybara.orgs WHERE id = 'org-gone'`.execute(raw)),
    ).toBe(1n);
    expect((await grants.live(rev))?.approvalScope).toEqual({ mode: "named", orgs: ["org-a"] });
  });
});

describe("databases", () => {
  it("fresh: the erasure fingerprint matches the reviewed schema", async () => {
    expect(await orgCatalogDrift(kernelDb(raw))).toBeUndefined();
  });

  it("enforce: an org sees only its own named-scope rows", async () => {
    const rev = revision("rls", "1.0.0");
    await grants.record(grant(rev, { approvalScope: { mode: "named", orgs: ["org-a", "org-b"] } }));
    const config = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({ url: pgc.url, rls: "enforce" }),
    );
    const runtime = createDb(config.url, 1);
    try {
      const seen = await runtime.transaction().execute(async (tx) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', 'org', true),
          set_config('capybara.org_id', 'org-a', true)`.execute(tx);
        return (
          await sql<{ org_id: string }>`SELECT org_id FROM capybara.extension_revision_grant_orgs
            WHERE plugin = 'rls'`.execute(tx)
        ).rows;
      });
      expect(seen).toEqual([{ org_id: "org-a" }]);
    } finally {
      await runtime.destroy();
    }
  });

  it("drops snapshots, preserves grants and converts the replica placement report", async () => {
    const pg = await startTestPostgres();
    const db = createDb(pg.url, 2);
    const dir = await mkdtemp(join(tmpdir(), "cap-drop-permission-snapshots-"));
    try {
      for (const file of await readdir(KERNEL_MIGRATIONS_DIR)) {
        if (/^\d{4}_.*\.sql$/.test(file) && file < "0246_") {
          await cp(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
        }
      }
      await migrate(pg.url, { schema: "capybara", dir });
      await seedInstall(db, "cutover", "1.0.0");
      await sql`INSERT INTO capybara.extension_permission_snapshots (plugin, version, permissions, source)
        VALUES ('cutover', '0.9.0', '{}', 'bootstrap')`.execute(db);
      const handles = databaseHandles(db, createLogger("error"));
      const store = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
      const rev = revision("cutover", "1.0.0");
      // Seed the historical schema directly. Today's writer needs the 0281 withdrawal fence.
      await sql`INSERT INTO capybara.extension_revision_grants
          (plugin, version, sha512, generation, keys, purposes, purposes_digest, review_hash,
           approval_scope, source, authority, publisher_evidence)
        VALUES ('cutover', '1.0.0', ${rev.sha512}, 1, '[]', '[]', ${purposesDigest([])},
          'review', 'all', 'review', 'super_admin', 'none')`.execute(db);
      await sql`UPDATE capybara.extension_installs SET approved_version = '1.0.0',
        approved_sha512 = ${rev.sha512}, approved_generation = 1 WHERE name = 'cutover'`.execute(
        db,
      );
      const recorded = await store.live(rev);
      if (!recorded) throw new Error("Historical grant missing");
      await sql`INSERT INTO capybara.extension_replica_isolation (replica_id, state, shadow)
        VALUES ('replica-a', 'not_configured', '[
          {"plugin":"cutover","version":"1.0.0","would":"in_process","legacy":"trusted","diverges":false},
          {"plugin":"next","version":"2.0.0","would":"pending_review","uncovered":{"server":["host.no-isolation"]}}
        ]')`.execute(db);

      await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      expect(await store.live(rev)).toEqual(recorded);
      expect((await store.installRevisions("cutover")).approved).toEqual({
        ...rev,
        generation: recorded.generation,
      });
      expect(
        (
          await sql<{ relation: string | null }>`SELECT to_regclass(
          'capybara.extension_permission_snapshots')::text AS relation`.execute(db)
        ).rows,
      ).toEqual([{ relation: null }]);
      expect(
        (
          await sql<{
            placement: unknown;
          }>`SELECT placement FROM capybara.extension_replica_isolation
          WHERE replica_id = 'replica-a'`.execute(db)
        ).rows,
      ).toEqual([
        {
          placement: [
            { plugin: "cutover", version: "1.0.0", placement: "in_process" },
            {
              plugin: "next",
              version: "2.0.0",
              placement: "pending_review",
              uncovered: { server: ["host.no-isolation"] },
            },
          ],
        },
      ]);
      expect(
        (
          await sql`SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'capybara' AND table_name = 'extension_replica_isolation'
            AND column_name = 'shadow'`.execute(db)
        ).rows,
      ).toEqual([]);
    } finally {
      await db.destroy();
      await pg.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("inherited: an install from before 0235 has no revisions and gains a grant later", async () => {
    const pg = await startTestPostgres();
    const db = createDb(pg.url, 2);
    const dir = await mkdtemp(join(tmpdir(), "cap-revision-grants-"));
    try {
      for (const file of await readdir(KERNEL_MIGRATIONS_DIR)) {
        if (/^\d{4}_.*\.sql$/.test(file) && file < "0235_") {
          await cp(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
        }
      }
      await migrate(pg.url, { schema: "capybara", dir });
      await seedInstall(db, "legacy", "1.0.0");
      await sql`INSERT INTO capybara.extension_permission_snapshots (plugin, version, permissions, source)
        VALUES ('legacy', '1.0.0', '{}', 'bootstrap')`.execute(db);
      await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const handles = databaseHandles(db, createLogger("error"));
      const store = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
      expect(await store.installRevisions("legacy")).toEqual({
        approved: undefined,
        candidate: undefined,
      });
      const packages = await sql<{ sha512: string | null }>`
        SELECT sha512 FROM capybara.extension_packages`.execute(db);
      expect(packages.rows).toEqual([{ sha512: null }]);
      expect(
        (
          await sql<{ relation: string | null }>`SELECT to_regclass(
        'capybara.extension_permission_snapshots')::text AS relation`.execute(db)
        ).rows,
      ).toEqual([{ relation: null }]);
      const rev = revision("legacy", "1.0.0");
      await store.record(grant(rev, { approvedBy: null, source: "operator_config" }));
      await store.promote(rev);
      expect((await store.installRevisions("legacy")).approved).toEqual({ ...rev, generation: 1 });
    } finally {
      await db.destroy();
      await pg.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
