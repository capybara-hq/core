import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Channel,
  configJsonSchema,
  type ExtensionManifest,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import {
  type GrantFence,
  IsolatedGrantUncertain,
  IsolatedInvocationGrants,
} from "../../src/extensions/isolated/authorization.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { testEngineBackend } from "../helpers/engine-backend.js";

// #2195: a real grant fence, through a real child lane, reaches the real gateway connect loop.
vi.mock("pg", async (importOriginal) => {
  const real = (await importOriginal<typeof import("pg")>()).default;
  // The revision's database verification connects nowhere; the child only parses its endpoint.
  class Client extends real.Client {}
  Object.assign(Client.prototype, {
    connect: async () => {},
    query: async () => ({ rows: [] }),
    end: async () => {},
  });
  return { default: { ...real, Client } };
});
vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock(import("../../src/db/migrator.js"), async (original) => ({
  ...(await original()),
  assertSameMigrationDatabase: async () => {},
}));
// The child opens no database connection: a multiplexer that only hands out lane sockets.
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socketPath: "/gate/.s.PGSQL.5432",
      lease: () => "lease-token",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });

it("reopens a real gateway connection after a failed grant recheck and ends it on revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "cap-gateway-reopen-"));
  const zod = fileURLToPath(new URL("../../node_modules/zod/index.js", import.meta.url));
  const manifest = {
    name: "reopen",
    version: "1.0.0",
    sdk: "*",
    provides: ["channel@1"],
    channelConnectionSchema: z.object({}),
    setup() {},
  } satisfies ExtensionManifest;
  // Each term reports its number once, then serves until the kernel ends it.
  await writeFile(
    join(root, "index.mjs"),
    `
 import {z} from "${zod}";
 let terms=0;
 export default {name:"reopen",version:"1.0.0",sdk:"*",provides:["channel@1"],channelConnectionSchema:z.object({}),
 setup(ctx){
 ctx.provide("channel@1",{connectionSchema:z.object({}),features:{cards:false,edit:false,threads:false},
 async verify(){},async send(){},async update(){},
 async connect({signal,onEvent}){
   const term=++terms;
   await onEvent({type:"directory_changed",tenantId:"term-"+term}).catch(()=>{});
   if(!signal.aborted) await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
 }});}};
 `,
  );
  const children = new Set<() => Promise<void>>();
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const child = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        cwd: root,
        env: {
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const close = async () => {
      child.kill();
      await exited;
    };
    children.add(close);
    return { input: child.stdin, output: child.stdout, stderr: child.stderr, exited, close };
  });

  // The real grant cache over a controllable epoch and grant query (the injected DB failure).
  const state: { epoch: string | undefined; query: "allow" | "fail" | "deny" } = {
    epoch: "1",
    query: "allow",
  };
  const fences: GrantFence[] = [];
  const grants = new IsolatedInvocationGrants(
    { start: () => {}, fresh: () => state.epoch, ensureFresh: async () => state.epoch },
    100,
    () => performance.now(),
    60_000,
    (fence) => fences.push(fence),
  );
  const lifetime = new AbortController();
  const logs: string[] = [];
  let provider!: Channel;
  const ctx = {
    signal: lifetime.signal,
    draining: lifetime.signal,
    ledger: { add() {} },
    log: createLogger("info", { write: (line) => logs.push(line) }),
    net: { fetch: vi.fn() },
    provide(_point: string, impl: Channel) {
      provider = impl;
    },
  } as unknown as KernelExtensionContext;
  const adapter = await isolatedRevision({
    codecSinkBudget: new CodecSinkBudget(),
    manifest,
    revision: "reopen-test",
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf(manifest),
      configSchemas: { channel: configJsonSchema(manifest.channelConnectionSchema) },
    },
    grant: {},
    identity: {
      login: "ext_test_reopen",
      url: "postgresql://ext_test_reopen:dedicated-password@localhost/db",
    },
    backend: testEngineBackend({ image: "sandbox", socketDir: "/socket" }),
    postgresSocket: "/tmp/.s.PGSQL.5432",
    // a mocked sandbox stages nothing
    package: { root: "/package", files: new Map() },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    session: "test-host",
    socketDir: "/socket",
    signal: lifetime.signal,
    quota: new IsolatedExtensionQuota(),
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    roles: ["gateway", "worker"],
    effective: async () => ({ ok: true, config: {} }),
    authorize: (orgId?: string) =>
      grants.issue(
        { plugin: manifest.name, ...(orgId !== undefined && { orgId }) },
        async () => {
          if (state.query === "fail") throw new Error("Connection reset");
          return state.query === "allow";
        },
        undefined,
        lifetime.signal,
      ),
    broker: {
      plugin: manifest.name,
      current: () => true,
      network: async () => false,
      effects: () => {
        throw new Error("No effects");
      },
      keys: () => {
        throw new Error("No keys");
      },
    },
  });

  const terms: string[] = [];
  const holder = new AbortController();
  let ended: { ok: true } | { ok: false; error: unknown } | undefined;
  try {
    await adapter.setup(ctx);
    const connection = withOrgScope("org", () =>
      provider.connect({
        connectionId: "connection",
        config: {},
        signal: holder.signal,
        onEvent: async (event) => {
          if (event.type === "directory_changed") terms.push(event.tenantId);
        },
      }),
    ).then(
      () => {
        ended = { ok: true };
      },
      (error: unknown) => {
        ended = { ok: false, error };
      },
    );
    await vi.waitFor(() => expect(terms).toEqual(["term-1"]), { timeout: 30_000 });

    // A transient failure of the epoch change's recheck fences the running term.
    state.query = "fail";
    state.epoch = "2";
    await grants.epochChanged();
    expect(fences).toEqual([
      { plugin: "reopen", orgId: "org", reason: "recheck_failed", calls: 1 },
    ]);
    await vi.waitFor(() =>
      expect(logs.some((line) => line.includes("reopening after a grant check"))).toBe(true),
    );
    const reopening = logs.find((line) => line.includes("reopening after a grant check"));
    expect(reopening).toContain('"reason":"recheck_failed"');
    expect(reopening).toContain('"connectionId":"connection"');
    expect(ended).toBeUndefined();

    // The database is back: the reopened term's admission confirms the grant and serves again.
    state.query = "allow";
    await vi.waitFor(() => expect(terms).toEqual(["term-1", "term-2"]), { timeout: 30_000 });
    expect(ended).toBeUndefined();

    // A real revocation ends the connection for good.
    grants.revoke({ plugin: "reopen", orgId: "org" });
    await vi.waitFor(() => expect(ended).toBeDefined(), { timeout: 30_000 });
    expect(ended).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(ended?.ok === false && ended.error).not.toBeInstanceOf(IsolatedGrantUncertain);
    expect(terms).toEqual(["term-1", "term-2"]);
    await connection;
  } finally {
    holder.abort();
    lifetime.abort();
    await adapter.dispose?.(ctx);
    await Promise.all([...children].map((close) => close()));
    await rm(root, { force: true, recursive: true });
  }
});
