import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  configJsonSchema,
  defineExtension,
  type ExtensionManifest,
  extensionPointRefs,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { guardDb } from "../../../ctx/guard-db.js";
import { pluginSchemaName } from "../../../db/plugin-schema-name.js";
import { modelProviderRegistration } from "../child-model.js";
import { type ChildInit, type ChildRegistration, childInitSchema } from "../child-protocol.js";
import { IsolatedContractRefusal } from "../child-registration.js";
import { MODEL_TRANSFERS } from "../codecs/model-transfer.js";
import { IsolatedRpcError } from "../rpc.js";
import { type RpcTerminal, setupGroupReason } from "../rpc-frame.js";
import type { StreamWriter } from "../rpc-stream.js";
import { buildChildContext } from "./context.js";
import { databaseLease, dbFor, preissuedLease, recordDbAcquire } from "./db-and-model.js";
import {
  type ChildSessionState,
  currentInvocation,
  initializationCauses,
  POSTGRES_DIR,
  UnavailableContextGroup,
} from "./types.js";

type InvokeFn = (
  value: unknown,
  remoteSignal: AbortSignal,
  terminal?: RpcTerminal,
  transfer?: { method: string; writer: StreamWriter },
) => Promise<unknown>;

async function destroyPool(session: ChildSessionState): Promise<void> {
  const owned = session.pool;
  session.pool = undefined;
  session.database = undefined;
  await owned?.destroy();
}

function validateInitLane(init: ChildInit): void {
  if ((init.mode === "registration" || init.mode === "deployment") && init.orgId !== undefined)
    throw new IsolatedRpcError("invalid");
  if (init.mode !== "org" && init.db)
    throw new Error("A database endpoint requires an organization lane");
  if (init.mode === "org" && (!init.orgId || !init.db))
    throw new Error("The isolated organization lane is not configured");
}

function finishModelRegistration(session: ChildSessionState, invokeFn: InvokeFn): void {
  if (!session.registration) return;
  // beside the provider, a model provider registers setup checks only
  if (session.ledger.declarations.some((entry) => entry.kind !== "setup.check"))
    throw new IsolatedRpcError("refused");
  session.model = session.registration.finish();
  if (session.mode === "registration" || session.mode === "setupCheck") return;
  if (!session.options.acceptTransfers) throw new IsolatedRpcError("refused");
  session.options.acceptTransfers(
    MODEL_TRANSFERS,
    new Map(
      [...MODEL_TRANSFERS.keys()].map((method) => [
        method,
        async (payload, signal, writer) => {
          await invokeFn(payload, signal, undefined, { method, writer });
        },
      ]),
    ),
  );
}

type LoadEntryFn = (entry: URL) => Promise<{ default?: ExtensionManifest }>;

async function startSession(
  session: ChildSessionState,
  value: unknown,
  remoteSignal: AbortSignal,
  invokeFn: InvokeFn,
  loadEntry: LoadEntryFn,
): Promise<ChildRegistration> {
  // abort-any(rare): once per child initialization (in the sandbox child)
  const signal = AbortSignal.any([session.lifecycle.signal, remoteSignal]);
  signal.throwIfAborted();
  const init = childInitSchema.parse(value);
  if (init.diagnostics) session.pauses.wake();
  if (init.receiveBudget) session.options.raiseReceiveBudget?.(init.receiveBudget);
  session.mode = init.mode;
  session.orgId = init.orgId;
  session.laneNonce = init.nonce;
  validateInitLane(init);
  const entry = pathToFileURL(join(session.root, init.entry));
  const loaded = await loadEntry(entry);
  signal.throwIfAborted();
  if (!loaded.default) throw new Error("The isolated extension has no manifest");
  session.manifest = defineExtension(loaded.default);
  session.pool = dbFor(
    init,
    session.options.postgresDir ?? POSTGRES_DIR,
    () => currentInvocation(session.scope),
    (state) => databaseLease(session.send, state),
    preissuedLease,
    recordDbAcquire,
  );
  session.database =
    session.pool &&
    guardDb(
      session.pool.withSchema(pluginSchemaName(session.manifest.name)),
      session.manifest.name,
      session.transactions,
    );
  const staticManifest = staticManifestOf(session.manifest);
  const schema = session.manifest.config?.deployment;
  if (init.modelProvider) {
    const provides = extensionPointRefs(staticManifest.provides);
    if (provides.length !== 1 || provides[0] !== MODEL_PROVIDER_EXTENSION_POINT_V2)
      throw new IsolatedRpcError("refused");
    session.registration = modelProviderRegistration();
  }
  session.context = buildChildContext(session);
  try {
    await session.manifest.setup(session.context);
    signal.throwIfAborted();
  } catch (error) {
    await destroyPool(session);
    const groupCode = UnavailableContextGroup.setupCode(error);
    if (groupCode) throw new IsolatedRpcError(groupCode);
    throw new IsolatedRpcError(
      error instanceof IsolatedContractRefusal ? "contract_refused" : "setup_failed",
    );
  } finally {
    session.ledger.seal();
  }
  finishModelRegistration(session, invokeFn);
  session.ready = true;
  return {
    nonce: init.nonce,
    manifest: staticManifest,
    ...((schema || session.manifest.channelConnectionSchema) && {
      configSchemas: {
        ...(schema && { deployment: configJsonSchema(schema) }),
        ...(session.manifest.channelConnectionSchema && {
          channel: configJsonSchema(session.manifest.channelConnectionSchema),
        }),
      },
    }),
    callbacks: session.model
      ? [session.model.descriptor, ...session.ledger.declarations]
      : session.ledger.declarations,
  };
}

export async function initializeSession(
  session: ChildSessionState,
  value: unknown,
  remoteSignal: AbortSignal,
  invokeFn: InvokeFn,
  loadEntry: LoadEntryFn,
): Promise<ChildRegistration> {
  if (session.initialized) throw new Error("The isolated process was already initialized");
  session.initialized = true;
  try {
    return await startSession(session, value, remoteSignal, invokeFn, loadEntry);
  } catch (error) {
    if (
      error instanceof IsolatedRpcError &&
      (error.code === "setup_failed" ||
        error.code === "contract_refused" ||
        setupGroupReason(error.code) !== undefined)
    ) {
      throw new IsolatedRpcError(error.code);
    }
    // the kernel gets the closed code, and the cause's sanitized message as its detail
    const failed = new IsolatedRpcError("initialization_failed");
    initializationCauses.set(failed, error);
    throw failed;
  }
}

export async function closeSession(session: ChildSessionState): Promise<void> {
  if (session.lifecycle.signal.aborted) return;
  session.lifecycle.abort();
  session.pauses.stop();
  session.configs.clear();
  try {
    // every connector session ends with its lane
    await session.connectors.closeAll();
    if (session.ready && session.context) await session.manifest?.dispose?.(session.context);
  } finally {
    await destroyPool(session);
  }
}
