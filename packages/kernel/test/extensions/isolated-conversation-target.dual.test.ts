import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConversationTarget, LocalTargetReadCall } from "@capybara-hq/plugin-sdk";
import {
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { draftQueueKey } from "../../src/conversations/external/ordered-drafts.js";
import {
  callLocalReadProvider,
  prepareGatewayReadGuard,
  prepareLocalRead,
  prepareServingLocalRead,
} from "../../src/conversations/external/service/local-reads.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { LocalReadMethod } from "../../src/device-access/local-read-person.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import type { TargetMethod } from "../../src/extensions/isolated/codecs/target-wire.js";
import { NodeBudgetReader } from "../../src/extensions/isolated/node-budget.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { revisionLeaseKey } from "../../src/extensions/revocation-leases.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, PW, runConfig, waitFor } from "../helpers/runs.js";

vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock("../../src/extensions/isolated/pg-upstream-target.js", { spy: true });
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socketPath: "/gate/.s.PGSQL.5432",
      lease: () => "test",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  sweepExtensionSandboxOrphans: async () => {},
  readNodeBudget: async () => ({
    budgetBytes: 2 ** 30,
    reservedBytes: 0,
    sandboxes: 0,
    maxSandboxes: 10,
    admits: { standard: true, stream: true, control: true },
  }),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
  startExtensionSandbox: vi.fn(),
}));

it("runs targets on two apps with real child RPC, ordered drafts and grant withdrawal", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-target-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "local-agents";
  const orgId = randomUUID();
  const log = createLogger("error");
  const config = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [join(root, "fixture.tgz")],
      extensionPermissions: { autoApprove: false },
      roles: ["api", "worker"],
      extensionHost: {
        dir: join(root, "cache"),
        isolation: {
          engineUrl: "http://127.0.0.1:1",
          postgresSocket: join(root, "postgres"),
          socketDir: join(root, "sockets"),
          image: `sha256:${"0".repeat(64)}`,
        },
      },
    },
  );
  const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
  const url = new URL(postgres.url);
  vi.mocked(resolveUpstreamTarget).mockResolvedValue({
    kind: "tcp",
    host: url.hostname,
    port: Number(url.port),
    tls: false,
  });
  vi.spyOn(NodeBudgetReader.prototype, "admits").mockReturnValue(true);
  // Only this test-owned package runs on local pipes. Keep real child sessions, RPC, lane
  // allocation, registry and grants. The fixture does not issue any SQL from the child.
  const children = new Set<ReturnType<typeof spawn>>();
  const preload = async () => {
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          TARGET_FIXTURE_PRELOAD: "1",
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw new Error("Missing child pipes");
    children.add(worker);
    // A real sandbox returns connected pipes only after its peer has started.
    await Promise.race([
      once(worker, "message"),
      once(worker, "exit").then(() => {
        throw Error("Child exited before readiness");
      }),
    ]);
    return worker;
  };
  // Import the TS runtime before the lane cold-start budget begins. Each sandbox still
  // gets a fresh process and loads its assigned plugin only after the host selects it.
  const pool: Awaited<ReturnType<typeof preload>>[] = [];
  vi.mocked(startExtensionSandbox).mockImplementation(async (options) => {
    const worker = pool.pop() ?? (await preload());
    const ready = once(worker, "message");
    worker.send(options.packageRoot);
    await ready;
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw Error("Missing pipes");
    const exited = new Promise<void>((resolve) =>
      worker.once("exit", () => {
        children.delete(worker);
        resolve();
      }),
    );
    return {
      input: worker.stdin,
      output: worker.stdout,
      stderr: worker.stderr,
      exited,
      close: async () => {
        worker.kill();
        await exited;
      },
    };
  });
  const probeDevice = randomUUID();
  const substituteDevice = randomUUID();
  const manifest = {
    provides: ["conversation-target@1"],
    permissions: { deviceAccess: { services: ["agents"], hostServices: ["agents"] } },
  };
  const bytes = await pluginTgz({
    manifest: { name, version: "1.0.0" },
    extension: {
      manifest,
      entry: `
      const defineExtension = def => def;
      export default defineExtension({name:"${name}",version:"1.0.0",sdk:"^0.1.0-rc.0",...${JSON.stringify(manifest)},
        setup(ctx){
          const base=a=>({orgId:a.orgId,conversationId:a.conversationId});
          const draft=(a,text)=>ctx.conversations.streamExternalText({...base(a),messageId:a.messageId,text});
          const checkRead=async a=>{
            if(a.person.kind!=="device-person" || Object.keys(a.person).length!==1) throw Error("bad read facade");
            if(a.deviceId!=="${probeDevice}") return;
            const denied=async write=>{
              try { await write(); }
              catch(e){ if(e.code==="refused") return; throw e; }
              throw Error("read received a mirror");
            };
            await denied(()=>ctx.conversations.setExternalState({...base(a),state:"waiting"}));
            await denied(()=>ctx.conversations.appendExternal({...base(a),events:[{
              type:"external_message",payload:{messageId:"read",role:"assistant",text:"unexpected"}
            }]}));
            await denied(()=>draft({...a,messageId:"read"},"unexpected"));
          };
          ctx.provide("conversation-target@1",{
            localReadInputV1:{readLocalCommands:true,readLocalGoal:true},
            async readLocalCommands(a){
              await checkRead(a);
              const o=a.observation;
              if(a.method!=="readLocalCommands" || !Object.isFrozen(o)) throw Error("bad command input");
              if(o.state==="reported" && (!Object.isFrozen(o.commands) || !Object.isFrozen(o.commands[0])))
                throw Error("mutable command evidence");
              if(a.deviceId==="${substituteDevice}") return {...o,commands:[{name:"find"}]};
              return o;
            },
            async readLocalGoal(a){
              await checkRead(a);
              if(a.method!=="readLocalGoal" || !Object.isFrozen(a.observation)) throw Error("bad goal input");
              if(a.deviceId==="${substituteDevice}") return {...a.observation,status:"paused"};
              return a.observation;
            },
            async targets(a){
              if(a.person.kind!=="device-person" || Object.keys(a.person).length!==1) throw Error("bad facade");
              return Array.from({length:180},(_,i)=>({key:"agent-"+i,label:{en:String(process.pid),zh:"可用"},icon:"x".repeat(1700),devices:[]}));
            },
            async start(a){
              if(a.text.length!==60000) throw Error("missing input");
              await Promise.all([draft(a,"first"),draft(a,"second")]);
              await ctx.conversations.appendExternal({...base(a),events:Array.from({length:6},(_,i)=>({
                type:"external_message",payload:{messageId:"m-"+i,role:"assistant",text:"x".repeat(50000)}
              }))});
            },
            async send(a){ await draft(a,a.text); },
            async answer(a){ await ctx.conversations.setExternalState({...base(a),state:"waiting"}); },
            async stop(a){ await ctx.conversations.setExternalState({...base(a),state:"idle"}); },
            async deleted(a){
              try { await ctx.conversations.setExternalState({...base(a),state:"ended"}); }
              catch { return; }
              throw Error("deleted received a mirror");
            }
          });
        }
      });`,
    },
  });
  await writeFile(join(root, "fixture.tgz"), bytes);
  // split database roles: the extension's own login, provisioned like the worker does
  await registerTestExtensionNames([name]);
  config.db = await prepareRlsTestDb(config.db);
  const cli = await openExtensionCli(config, log);
  const sub = new Redis(redis.url);
  try {
    const accountId = (
      await accountsFor(db).createLocal({
        login: "target-owner",
        password: PW,
        displayName: "Owner",
      })
    ).id;
    await db.insertInto("orgs").values({ id: orgId, name: "Targets", slug: "targets" }).execute();
    const grant = await grantPackageRevision(cli.app as never, bytes, {
      host: "available",
    });
    const conversationId = randomUUID();
    await withOrgScope(orgId, async () => {
      await db
        .insertInto("component_org_switches")
        .values({ org_id: orgId, kind: "extension", component_id: name, enabled: true })
        .execute();
      await db
        .insertInto("conversations")
        .values({
          id: conversationId,
          org_id: orgId,
          kind: "external",
          agent_id: null,
          account_id: accountId,
          source: "web",
          external: JSON.stringify({ extension: name, targetKey: "agent-0", label: "Local" }),
        })
        .execute();
    });
    const start = async (index: number) => {
      const app = await startKernelApp(
        { ...config, extensionHost: { ...config.extensionHost, dir: join(root, `app-${index}`) } },
        {
          logger: log,
          env: {},
        },
        { signals: new EventEmitter() },
      );
      apps.push(app);
      const list = await withOrgScope(orgId, () =>
        app.get(ExternalConversationsService).targets(orgId, accountId),
      );
      expect(list).toHaveLength(180);
      const provider = await withOrgScope(orgId, () =>
        app
          .get(ExtensionPointDefaults)
          .providerOf<ConversationTarget>(orgId, "conversation-target", name),
      );
      if (!provider) throw Error("No target");
      return { app, provider, pid: Number(list[0]?.target.label.en) };
    };
    pool.push(...(await Promise.all(Array.from({ length: 6 }, preload))));
    // In this disposable database, tag each deferred writer just before grant_epoch
    // (alphabetical trigger order). Count actual increments, including unexpected sources.
    await sql`
      CREATE TABLE public.epoch_sources (epoch bigint PRIMARY KEY, source text);
      GRANT INSERT ON public.epoch_sources TO PUBLIC;
      CREATE FUNCTION public.tag_writer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM set_config('test.epoch_source', TG_TABLE_NAME || ':' || TG_OP, true);
        RETURN NULL;
      END $$;
      DO $$
      DECLARE rel regclass;
      BEGIN
        FOR rel IN SELECT tgrelid FROM pg_trigger
          WHERE tgname = 'grant_epoch' AND tgdeferrable LOOP
          EXECUTE format('CREATE CONSTRAINT TRIGGER before_epoch AFTER INSERT OR UPDATE OR DELETE
            ON %s DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.tag_writer()', rel);
        END LOOP;
      END $$;
      CREATE FUNCTION public.trace_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO public.epoch_sources VALUES (NEW.epoch, current_setting('test.epoch_source', true));
        RETURN NULL;
      END $$;
      CREATE TRIGGER trace_epoch AFTER UPDATE ON capybara.extension_grant_epoch
        FOR EACH ROW EXECUTE FUNCTION public.trace_epoch();
    `.execute(raw);
    const epoch = async () =>
      (
        await db
          .selectFrom("extension_grant_epoch")
          .select("epoch")
          .where("id", "=", 1)
          .executeTakeFirstOrThrow()
      ).epoch;
    const observedStart = async (index: number) => {
      const before = await epoch();
      const replica = await start(index);
      const after = await epoch();
      const sources = (
        await sql<{
          source: string;
        }>`SELECT source FROM public.epoch_sources WHERE epoch > ${before} AND epoch <= ${after} ORDER BY epoch`.execute(
          raw,
        )
      ).rows.map((r) => r.source);
      expect(sources).toHaveLength(Number(BigInt(after) - BigInt(before)));
      return { replica, sources };
    };
    const { replica: a, sources: firstSources } = await observedStart(0);
    const { replica: b, sources: secondSources } = await observedStart(1);
    expect({ firstSources, secondSources }).toEqual({
      firstSources: ["extension_replica_status:INSERT"],
      secondSources: [],
    });
    const poll = a.app.get(ExtensionHost)["grantEpoch"];
    expect(a.pid).not.toBe(b.pid);
    expect([...children].map((child) => child.pid)).toEqual(expect.arrayContaining([a.pid, b.pid]));
    expect(grant.generation).toBeGreaterThan(0);
    expect(grant.realms.device).toBeDefined();
    expect(grant.realms.server).toBeUndefined();
    // A configured archive uses the revision lease key, with no installed package pointer.
    const identity = {
      ...grant.revision,
      generation: grant.generation,
      realm: "isolated" as const,
      sha256: null,
    };
    await withOrgScope(orgId, async () => {
      for (const { app } of [a, b]) {
        const instance = app.get(ExtensionRegistry).current(name);
        expect(instance?.source).toBe("config");
        expect(instance?.sha256).toBeTruthy();
        expect(instance?.revisionKey).toBe(revisionLeaseKey(name, grant.revision));
        const points = app.get(ExtensionPointServing);
        for (const input of [
          {
            method: "readLocalCommands",
            observation: { state: "reported", source: "claude", commands: [{ name: "help" }] },
          },
          { method: "readLocalGoal", observation: { state: "absent" } },
        ] as const) {
          const signal = AbortSignal.timeout(30000);
          const stale = { ...identity, generation: identity.generation + 1 };
          expect(
            await prepareServingLocalRead(points, orgId, stale, input.method, signal),
          ).toBeUndefined();
          expect(
            await prepareGatewayReadGuard(points, orgId, stale, input.method, signal),
          ).toBeUndefined();
          const owner = new AbortController();
          const gate = await prepareGatewayReadGuard(
            points,
            orgId,
            identity,
            input.method,
            owner.signal,
          );
          expect(gate?.check()).toBe(true);
          expect(await gate?.confirm(signal)).toBe(true);
          owner.abort();
          expect(gate?.check()).toBe(false);
          expect(await gate?.confirm(signal)).toBe(false);
          const ticket = await prepareServingLocalRead(
            points,
            orgId,
            identity,
            input.method,
            signal,
          );
          if (!ticket) throw Error(`Missing isolated serving ticket for ${input.method}`);
          const scope = {
            ...input,
            orgId,
            accountId,
            conversationId,
            deviceId: randomUUID(),
            extension: name,
            signal,
            check: () => !signal.aborted,
            confirm: vi.fn(async (request: AbortSignal) => !request.aborted && !signal.aborted),
          };
          await expect(callLocalReadProvider(ticket, scope, 30000)).resolves.toEqual(
            input.observation,
          );
          expect(scope.confirm).toHaveBeenCalled();
        }
      }
    });
    const seen: string[] = [];
    sub.on("message", (_, body) => {
      const m = JSON.parse(body);
      if (m.kind === "external_delta") seen.push(m.text);
    });
    await sub.subscribe(`cap:kernel:conv.${conversationId}`);
    const invoke = async (
      { provider }: typeof a,
      method: Exclude<TargetMethod, "targets" | LocalReadMethod>,
      text = "third",
    ) => {
      const person = issuePersonHandle(
        orgId,
        accountId,
        null,
        undefined,
        accountAuthority({ accountId: accountId, conversationId: null }),
      );
      try {
        await withOrgScope(orgId, () =>
          provider.impl[method]({
            person,
            config: provider.config,
            signal: new AbortController().signal,
            orgId,
            accountId,
            deviceId: null,
            conversationId,
            targetKey: "agent-0",
            project: null,
            text,
            messageId: randomUUID(),
            interrupt: false,
            requestId: "r",
            optionId: "o",
          }),
        );
      } catch (cause) {
        const replica = provider === a.provider ? "A" : "B";
        throw new Error(`Target fixture RPC failed on replica ${replica} during ${method}`, {
          cause,
        });
      } finally {
        revokePersonHandle(person);
      }
    };
    await invoke(a, "start", "\u0001".repeat(60000));
    const messages = () =>
      withOrgScope(orgId, () =>
        db
          .selectFrom("conversation_events")
          .select("type")
          .where("conversation_id", "=", conversationId)
          .where("type", "=", "external_message")
          .execute(),
      );
    const events = await messages();
    expect(events).toHaveLength(6);
    await invoke(b, "send");
    await vi.waitFor(() => expect(seen).toEqual(["first", "second", "third"]));
    // Both workers have warm target lanes. Hold A after reservation until B has joined.
    const reader = sub.duplicate();
    const key = draftQueueKey(orgId, conversationId);
    const reserved = gate();
    const release = gate();
    const service = a.app.get(ExternalConversationsService);
    const authorize = service.authorizeDraft.bind(service);
    const spy = vi.spyOn(service, "authorizeDraft").mockImplementationOnce(async (...args) => {
      reserved.open();
      await release.promise;
      await authorize(...args);
      // Complete a real poll inside the original race window, before the synchronous fence.
      await poll.refreshAfterCommit();
    });
    try {
      // Connect before either reservation starts its Redis deadline. Start B on the
      // actual reservation callback and observe both RPC failures from the outset.
      expect(await reader.llen(key)).toBe(0);
      const left = invoke(a, "send", "fourth");
      const right = reserved.promise.then(() => invoke(b, "send", "fifth"));
      const both = Promise.all([left, right]);
      await Promise.race([
        both.then(() => {
          throw Error("Draft calls completed before release");
        }),
        waitFor(async () => (await reader.llen(key)) === 2, 1000, "both draft reservations", 5),
      ]);
      expect(spy).toHaveBeenCalledOnce();
      release.open();
      await both;
      await vi.waitFor(() => expect(seen.slice(3)).toEqual(["fourth", "fifth"]));
    } finally {
      release.open();
      reader.disconnect();
      spy.mockRestore();
    }
    // A different serving revision still invalidates the confirmed lease in that window.
    const previous = await epoch();
    // Keep revalidation pending even if the periodic poll observes the insert first.
    const leases = a.app.get(ExtensionHost)["revisionLeases"];
    const revalidate = leases.epochChanged.bind(leases);
    const resume = gate();
    const pending = vi.spyOn(leases, "epochChanged").mockImplementationOnce(async () => {
      await resume.promise;
      await revalidate();
    });
    const change = vi.spyOn(service, "authorizeDraft").mockImplementationOnce(async (...args) => {
      await authorize(...args);
      await sql`INSERT INTO capybara.extension_replica_status
        (replica_id, plugin, version, source, state, serving_sha256, serving_sha512)
        SELECT 'new-revision', plugin, version, source, state, serving_sha256, repeat('b',128)
        FROM capybara.extension_replica_status WHERE plugin=${name} AND state='loaded' LIMIT 1`.execute(
        raw,
      );
      await poll.refreshAfterCommit();
    });
    try {
      await expect(invoke(a, "send", "fenced")).rejects.toMatchObject({
        cause: { code: "failed" },
      });
      expect(change).toHaveBeenCalledOnce();
      expect(pending).toHaveBeenCalledOnce();
      expect(BigInt(await epoch()) - BigInt(previous)).toBe(1n);
    } finally {
      resume.open();
      await pending.mock.results[0]?.value;
      pending.mockRestore();
      change.mockRestore();
    }
    // Private reads require one grant epoch from admission through reply.
    // Replica A observed the inserted revision above. Ensure B has crossed
    // the same boundary before testing successful reads on both replicas.
    expect(await b.app.get(ExtensionHost)["grantEpoch"].refreshAfterCommit()).toBe(await epoch());
    const state = () =>
      withOrgScope(orgId, () =>
        db
          .selectFrom("conversations")
          .select("external_state")
          .where("id", "=", conversationId)
          .executeTakeFirstOrThrow(),
      );
    await invoke(a, "answer");
    expect((await state()).external_state).toBe("waiting");
    await invoke(b, "stop");
    await invoke(b, "deleted");
    expect((await state()).external_state).toBe("idle");
    const device = randomUUID();
    const read = async (
      { provider }: typeof a,
      method: LocalReadMethod,
      deviceId = device,
      ordinary = false,
    ) => {
      const evidence: {
        [K in LocalReadMethod]: Pick<LocalTargetReadCall<K>, "method" | "observation">;
      }[LocalReadMethod] =
        method === "readLocalCommands"
          ? {
              method,
              observation:
                deviceId === probeDevice
                  ? { state: "unknown" }
                  : {
                      state: "reported",
                      source: "acp",
                      commands: [{ name: "find", acceptsInput: true, hint: "<path>" }],
                    },
            }
          : {
              method,
              observation:
                deviceId === probeDevice
                  ? { state: "absent" }
                  : {
                      state: "present",
                      status: "budgetLimited",
                      objective: " Keep spacing ",
                      tokensUsed: 10,
                      tokenBudget: 10,
                      timeUsedSeconds: 2,
                    },
            };
      const input = {
        orgId,
        accountId,
        conversationId,
        deviceId,
        signal: new AbortController().signal,
      };
      if (!ordinary) {
        const ticket = prepareLocalRead(provider, method);
        if (!ticket) throw Error("Missing registered reader");
        return withOrgScope(orgId, () =>
          callLocalReadProvider(
            ticket,
            {
              ...input,
              ...evidence,
              extension: name,
              check: () => true,
              confirm: async () => true,
            },
            30_000,
          ),
        );
      }
      const person = issuePersonHandle(
        orgId,
        accountId,
        deviceId,
        undefined,
        accountAuthority({ accountId, conversationId }),
      );
      try {
        return await withOrgScope(orgId, async () => {
          const args = { ...input, person, config: provider.config };
          if (evidence.method === "readLocalCommands")
            return provider.impl.readLocalCommands?.({ ...args, ...evidence });
          return provider.impl.readLocalGoal?.({ ...args, ...evidence });
        });
      } finally {
        revokePersonHandle(person);
      }
    };
    expect(await read(a, "readLocalCommands")).toEqual({
      state: "reported",
      source: "acp",
      commands: [{ name: "find", acceptsInput: true, hint: "<path>" }],
    });
    expect(await read(b, "readLocalGoal")).toEqual({
      state: "present",
      status: "budgetLimited",
      objective: " Keep spacing ",
      tokensUsed: 10,
      tokenBudget: 10,
      timeUsedSeconds: 2,
    });
    await expect(read(a, "readLocalCommands", device, true)).rejects.toThrow();
    await expect(read(b, "readLocalGoal", device, true)).rejects.toThrow();
    await expect(read(a, "readLocalCommands", substituteDevice)).rejects.toThrow();
    await expect(read(b, "readLocalGoal", substituteDevice)).rejects.toThrow();
    // Only these calls try mirror writes. Each must observe refusal and still return its own result.
    expect(await read(a, "readLocalCommands", probeDevice)).toEqual({ state: "unknown" });
    expect(await read(b, "readLocalGoal", probeDevice)).toEqual({ state: "absent" });
    expect((await state()).external_state).toBe("idle");
    expect(await messages()).toEqual(events);
    await asPlatform("Withdraw the target fixture", () =>
      a.app.get(ExtensionRevocations).revoke(grant.revision, { accountId: null }),
    );
    await waitFor(
      async () => !b.app.get(ExtensionRegistry).current(name),
      10000,
      "target withdrawn on the sibling",
    );
    await expect(invoke(b, "send", "late")).rejects.toThrow();
    await expect(read(a, "readLocalCommands")).rejects.toThrow();
    await expect(read(b, "readLocalGoal")).rejects.toThrow();
    expect(seen).toEqual(["first", "second", "third", "fourth", "fifth"]);
  } finally {
    sub.disconnect();
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    for (const child of children) child.kill();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
});
