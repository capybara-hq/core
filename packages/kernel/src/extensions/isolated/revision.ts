import { basename, dirname } from "node:path";
import {
  type AvailableHook,
  type ExtensionManifest,
  HOOKS_AVAILABLE,
  type HookHandler,
  type PluginExtensionSection,
  type SetupCheckArgs,
  type SetupCheckResult,
  type ToolCallContext,
  type ToolHandler,
  type ToolWatcher,
  type TriggerSource,
  type UiActionArgs,
  type UiActionResult,
  type UiQueryArgs,
  type UiRenderArgs,
  type UiView,
} from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { z } from "zod";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import {
  assertExtensionSchemaOwner,
  assertExtensionSession,
  type ExtensionDbConnection,
  pluginSchemaName,
} from "../../db/extension-db.js";
import { assertSameMigrationDatabase } from "../../db/migrator.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import type { RlsMode } from "../../infra/database/scoped-dialect.js";
import { packagePath } from "../../packages/tgz.js";
import {
  assertIsolatedSection,
  assertIsolatedToolSchema,
  isolatedDeploymentSchema,
} from "./admission.js";
import { type BrokerOptions, createIsolatedBroker } from "./broker.js";
import { type ChildCallback, ISOLATED_MAX_CALLBACKS } from "./child-protocol.js";
import {
  type Invocation,
  type IsolatedExtensionQuota,
  IsolatedLanes,
  type ServingRole,
} from "./lanes.js";
import { IsolatedRpcError } from "./rpc.js";
import { type ExtensionSandboxOptions, SANDBOX_POSTGRES_DIR } from "./sandbox.js";

const key = z.string().min(1).max(256);
const setupPlace = z.enum(["extension-deployment", "extension-org", "channel-connection"]);
const endpoints = z.union([
  z.strictObject({
    kind: z.literal("tool"),
    id: key,
    spec: z.object({ name: key }).loose(),
    watchId: key.optional(),
  }),
  z.strictObject({
    kind: z.enum(["ui.view", "ui.action", "ui.query"]),
    id: key,
    target: key,
  }),
  z.strictObject({
    kind: z.literal("setup.check"),
    id: key,
    target: key,
    place: setupPlace,
  }),
  z.strictObject({
    kind: z.literal("queue"),
    id: key,
    name: key,
    concurrency: z.number().int().min(1).max(32).optional(),
  }),
  z.strictObject({
    kind: z.literal("hook.observe"),
    id: key,
    mount: z.enum(HOOKS_AVAILABLE),
    options: z.object({ mode: z.literal("observe") }).loose(),
  }),
  z.strictObject({
    kind: z.literal("trigger-source"),
    id: z.literal("trigger-source"),
    events: z.array(z.unknown()).max(64),
    visibleId: z.literal("trigger-source.visible"),
    subjectLinkId: z.literal("trigger-source.subjectLink").optional(),
  }),
  z.strictObject({ kind: z.literal("bus"), id: key, topic: key }),
]);

function callbackList(value: unknown): ChildCallback[] {
  const checked = z.array(endpoints).max(ISOLATED_MAX_CALLBACKS).safeParse(value);
  if (!checked.success) throw new IsolatedRpcError("refused");
  const queues = checked.data.filter((endpoint) => endpoint.kind === "queue");
  if (
    queues.length > 8 ||
    queues.reduce((total, endpoint) => total + (endpoint.concurrency ?? 1), 0) > 32 ||
    checked.data.filter((endpoint) => endpoint.kind === "bus").length > 16
  ) {
    throw new IsolatedRpcError("overloaded");
  }
  const ids = new Set<string>();
  for (const endpoint of checked.data) {
    const additional =
      endpoint.kind === "tool"
        ? [endpoint.watchId]
        : endpoint.kind === "trigger-source"
          ? [endpoint.visibleId, endpoint.subjectLinkId]
          : [];
    for (const id of [endpoint.id, ...additional]) {
      if (id === undefined) continue;
      if (ids.has(id)) throw new IsolatedRpcError("refused");
      ids.add(id);
    }
  }
  return checked.data as unknown as ChildCallback[];
}

/** Remap the transport to the sole PostgreSQL socket mounted in the sandbox. */
function socketUrl(url: string, socket: string, directory: string): string {
  const port = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/.exec(basename(socket))?.[1];
  if (!port || Number(port) > 65_535)
    throw new Error("Invalid isolated extension PostgreSQL socket");
  const parsed = new URL(url);
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.username ||
    !parsed.password
  ) {
    throw new Error("Isolated extensions require a password-authenticated dedicated login");
  }
  parsed.hostname = "localhost";
  parsed.port = port;
  parsed.search = "";
  parsed.searchParams.set("host", directory);
  return parsed.href;
}

interface RevisionOptions {
  manifest: ExtensionManifest;
  section: PluginExtensionSection;
  sandbox: Omit<ExtensionSandboxOptions, "signal">;
  identity: ExtensionDbConnection;
  socketDir: string;
  runtimeUrl: string;
  signal: AbortSignal;
  quota: IsolatedExtensionQuota;
  cleanupFault: () => void;
  rls: RlsMode;
  roles: readonly ServingRole[];
  broker: Omit<BrokerOptions, "ctx">;
  effective: (orgId: string) => Promise<{ ok: boolean; config?: unknown }>;
}

async function verifyDatabase(options: RevisionOptions, socket: string): Promise<void> {
  const connection = new pg.Client({
    connectionString: socketUrl(options.identity.url, socket, dirname(socket)),
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  const runtime = new pg.Client({
    connectionString: options.runtimeUrl,
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  try {
    await runtime.connect();
    await runtime.query("begin");
    await connection.connect();
    const schema = pluginSchemaName(options.manifest.name);
    await assertExtensionSession(connection, options.identity.login, schema);
    await assertExtensionSchemaOwner(connection, schema, options.identity.login, true);
    await assertSameMigrationDatabase(runtime, connection);
  } catch {
    throw new Error("The isolated extension database endpoint could not be verified");
  } finally {
    await Promise.allSettled([connection.end(), runtime.end()]);
  }
}

/** A manifest whose setup only installs reviewed kernel adapters and whose dispose closes its lanes. */
export async function isolatedRevision(options: RevisionOptions): Promise<ExtensionManifest> {
  assertIsolatedSection(options.section);
  const { identity, sandbox, section, manifest } = options;
  const socket = sandbox.postgresSocket;
  if (!identity.dedicated || !socket) {
    throw new Error("Isolated extensions require a dedicated identity and PostgreSQL socket");
  }
  await verifyDatabase(options, socket);
  const deployment = section.configSchemas?.deployment;
  const config =
    deployment === undefined
      ? undefined
      : {
          deployment: isolatedDeploymentSchema(deployment),
        };
  let lanes: IsolatedLanes | undefined;
  return {
    ...manifest,
    ...(config && { config }),
    async setup(base) {
      const ctx = base as KernelExtensionContext;
      const instance = new IsolatedLanes({
        sandbox,
        socketDir: options.socketDir,
        manifest: section.manifest,
        entry: packagePath(section.entry),
        configSchemas: section.configSchemas,
        credential: {
          login: identity.login,
          url: socketUrl(identity.url, socket, SANDBOX_POSTGRES_DIR),
          database: decodeURIComponent(new URL(identity.url).pathname.slice(1)),
        },
        rls: options.rls,
        signal: AbortSignal.any([options.signal, ctx.signal]),
        quota: options.quota,
        cleanupFault: options.cleanupFault,
        broker: createIsolatedBroker({ ...options.broker, ctx }),
      });
      lanes = instance;
      ctx.ledger.add({
        kind: "isolated.lanes",
        key: manifest.name,
        dispose: () => instance.close(),
      });
      const descriptors = callbackList(await instance.register());
      for (const descriptor of descriptors) {
        await bind(
          ctx,
          instance,
          descriptor,
          options.effective,
          options.broker.authorize,
          options.roles,
        );
      }
    },
    async dispose() {
      await lanes?.close();
    },
  };
}

type Effective = RevisionOptions["effective"];
type Authorize = RevisionOptions["broker"]["authorize"];
type Meta = {
  orgId?: string | null | undefined;
  config?: unknown;
  signal?: AbortSignal | undefined;
};

function serializable(value: Meta): Record<string, unknown> {
  const { signal: _, config: _config, ...publicArgs } = value;
  return publicArgs;
}

async function bind(
  ctx: KernelExtensionContext,
  lanes: IsolatedLanes,
  descriptor: ChildCallback,
  effective: Effective,
  authorize: Authorize,
  roles: readonly ServingRole[],
) {
  const requested =
    descriptor.kind === "queue"
      ? "worker"
      : descriptor.kind.startsWith("ui.") || descriptor.kind === "setup.check"
        ? "api"
        : undefined;
  const role = requested ?? (roles.includes("worker") ? "worker" : roles[0]);
  const send = async <T>(
    id: string,
    args: readonly unknown[],
    meta: Meta = {},
    setupCheck = false,
    toolCall?: ToolCallContext,
  ): Promise<T> => {
    const ambient = currentScope();
    const orgId = meta.orgId ?? (ambient?.kind === "org" ? ambient.orgId : undefined);
    if ((ambient?.kind === "org" && orgId !== ambient.orgId) || !(await authorize(orgId))) {
      throw new IsolatedRpcError("refused");
    }
    let config = meta.config;
    if (orgId !== undefined && !setupCheck) {
      const resolved = await withOrgScope(orgId, () => effective(orgId));
      if (!resolved.ok) throw new IsolatedRpcError("refused");
      config = resolved.config;
    }
    if (
      !role ||
      !roles.includes(role) ||
      meta.signal?.aborted ||
      !(await (orgId === undefined ? authorize() : withOrgScope(orgId, () => authorize(orgId))))
    ) {
      throw new IsolatedRpcError("refused");
    }
    const scope: Invocation = {
      orgId,
      role,
      mode: setupCheck ? "setupCheck" : orgId === undefined ? "deployment" : "org",
      config,
      signal: meta.signal,
      toolCall,
    };
    return (await lanes.invoke(id, args, scope)) as T;
  };
  const id = descriptor.id;
  switch (descriptor.kind) {
    case "tool": {
      assertIsolatedToolSchema(descriptor.spec.inputSchema);
      const handler: ToolHandler = (input, meta) =>
        send(id, [input, serializable(meta)], meta, false, meta);
      const watchId = descriptor.watchId;
      const watch: ToolWatcher | undefined = watchId
        ? (meta) => send(watchId, [serializable(meta)], meta)
        : undefined;
      ctx.tools.register(descriptor.spec, handler, watch && { watch });
      break;
    }
    case "ui.view":
      ctx.ui.view(descriptor.target, (meta: UiRenderArgs) =>
        send<UiView>(id, [serializable(meta)], meta),
      );
      break;
    case "ui.action":
      ctx.ui.action(descriptor.target, (meta: UiActionArgs) =>
        send<UiActionResult>(id, [serializable(meta)], meta),
      );
      break;
    case "ui.query":
      ctx.ui.query(descriptor.target, (meta: UiQueryArgs) => send(id, [serializable(meta)], meta));
      break;
    case "setup.check":
      ctx.setup.check(descriptor.target, {
        place: descriptor.place,
        run: (meta: SetupCheckArgs) => send<SetupCheckResult>(id, [serializable(meta)], meta, true),
      });
      break;
    case "queue":
      ctx.queue.define(
        descriptor.name,
        (data) => send<void>(id, [data]),
        descriptor.concurrency === undefined ? undefined : { concurrency: descriptor.concurrency },
      );
      break;
    case "bus":
      await ctx.bus.subscribe(descriptor.topic, async (data) => {
        const message = z.object({ orgId: key, payload: z.unknown() }).safeParse(data);
        if (message.success)
          await send<void>(id, [message.data.payload], { orgId: message.data.orgId });
      });
      break;
    case "hook.observe": {
      const observe: HookHandler<AvailableHook> = async (event, signal, config) => {
        const orgId = "orgId" in event && typeof event.orgId === "string" ? event.orgId : undefined;
        await send(id, [event], { orgId, signal, config: config?.config });
      };
      ctx.hooks.on(descriptor.mount, observe, { mode: "observe" });
      break;
    }
    case "trigger-source": {
      const subjectLinkId = descriptor.subjectLinkId;
      const point: TriggerSource = {
        events: () => structuredClone(descriptor.events),
        visible: async (meta) => {
          const response = z
            .array(z.string())
            .max(meta.accountIds.length)
            .safeParse(await send(descriptor.visibleId, [serializable(meta)], meta));
          if (
            !response.success ||
            response.data.some((account) => !meta.accountIds.includes(account))
          ) {
            throw new IsolatedRpcError("refused");
          }
          return response.data;
        },
        ...(subjectLinkId && {
          subjectLink: (meta) => send<string | null>(subjectLinkId, [serializable(meta)], meta),
        }),
      };
      ctx.provide("trigger-source@1", point);
      break;
    }
  }
}
