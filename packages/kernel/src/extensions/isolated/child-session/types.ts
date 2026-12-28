import type { AsyncLocalStorage } from "node:async_hooks";
import {
  type ExtensionContext,
  type ExtensionManifest,
  isIdentitySourceRefused,
  type TriggerEvent,
} from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import type { guardDb } from "../../../ctx/guard-db.js";
import type { ChildConnectorSessions } from "../child-connector.js";
import type { DeviceAccessInvocation } from "../child-device-access.js";
import type { ChildIngressLimits } from "../child-ingress.js";
import type { modelProviderRegistration, RegisteredModel } from "../child-model.js";
import type { ChildPauseMonitor } from "../child-pauses.js";
import type { ChildBrokerCall, ChildInit } from "../child-protocol.js";
import type { ChildRegistrationLedger } from "../child-registration.js";
import type { createChildRequestBus } from "../child-request-bus.js";
import type { InvokeBroker } from "../child-streams.js";
import type { ChildTarget } from "../codecs/target-wire.js";
import type { PgAcquireReservoir } from "../pg-acquire-metrics.js";
import { IsolatedRpcError, sanitizeChildErrorDetail } from "../rpc.js";
import type { StreamHandler } from "../rpc-stream.js";
import type { dbFor } from "./db-and-model.js";

export type Invocation = DeviceAccessInvocation & {
  id: string;
  active: boolean;
  /** The person placeholder an org UI action or query was handed (5.1e PR 4p). */
  uiPerson?: object;
  providerProbe?: boolean;
  modelUpload?: boolean;
  config: unknown;
  signal: AbortSignal;
  /**
   * The lease token the kernel sent with the request (#1519), until its first connection takes
   * it or {@link ISOLATED_DB_LEASE_PREISSUED_MS} after the frame arrived; never reused.
   */
  dbLease?: { token: string; until: number } | undefined;
  /** Its connection checkout waits, when the kernel takes them on its terminal frame (#1519). */
  pgAcquire?: PgAcquireReservoir | undefined;
};

export interface ChildSessionOptions {
  // tests only: where the gate socket is (the sandbox mounts it at POSTGRES_DIR)
  postgresDir?: string;
  acceptTransfers?: (
    limits: ReadonlyMap<string, number>,
    handlers: ReadonlyMap<string, StreamHandler>,
  ) => void;
  raiseReceiveBudget?: (budget: ChildIngressLimits) => void;
}

export interface ChildSessionState {
  readonly root: string;
  readonly send: ChildBrokerCall;
  readonly options: ChildSessionOptions;
  readonly scope: AsyncLocalStorage<Invocation>;
  readonly lifecycle: AbortController;
  readonly pauses: ChildPauseMonitor;
  readonly connectors: ChildConnectorSessions;
  readonly target: ChildTarget;
  readonly ledger: ChildRegistrationLedger;
  readonly transactions: WeakMap<object, Kysely<unknown>>;
  readonly configs: Map<string, unknown>;
  readonly requestBus: ReturnType<typeof createChildRequestBus>;
  readonly broker: InvokeBroker;
  readonly deferredDb: Kysely<unknown>;
  registration: ReturnType<typeof modelProviderRegistration> | undefined;
  model: RegisteredModel | undefined;
  preparingConfig: boolean;
  initialized: boolean;
  ready: boolean;
  mode: ChildInit["mode"] | undefined;
  orgId: string | undefined;
  laneNonce: string | undefined;
  manifest: ExtensionManifest | undefined;
  context: ExtensionContext | undefined;
  pool: ReturnType<typeof dbFor>;
  database: ReturnType<typeof guardDb> | undefined;
}

/** Disabled capability groups fail at access instead of exposing a partial service. */
export const unsupported = () => {
  throw new Error("The capability is unavailable to isolated extensions");
};

// Extension code can catch, edit and rethrow an error. Only the private group selects a code.
export class UnavailableContextGroup extends Error {
  readonly #group: "dialIn" | "devices";

  constructor(group: "dialIn" | "devices") {
    super("The capability is unavailable to isolated extensions");
    this.#group = group;
  }

  static setupCode(error: unknown) {
    if (typeof error !== "object" || error === null || !(#group in error)) return;
    return error.#group === "dialIn" ? "setup_dial_in_unavailable" : "setup_devices_unavailable";
  }
}

export const allowedDuringCheck = new Set([
  "log.info",
  "log.warn",
  "log.error",
  "net.probe",
  "net.probeIdentityPolicy",
  "channel.probe",
  "ark.listEndpoints",
]);

export function cleanCause(event: TriggerEvent): TriggerEvent {
  if (!event.cause || !("call" in event.cause)) return event;
  // The kernel replaces this marker using its own original tool call.
  return { ...event, cause: { call: true as unknown as typeof event.cause.call } };
}

/** The sandbox path of the gate socket's directory (engine-policy's `SANDBOX_POSTGRES_DIR`). */
export const POSTGRES_DIR = "/run/extension-postgres";

/** Why `initialize` failed, kept beside the closed `initialization_failed` error it threw. */
export const initializationCauses = new WeakMap<IsolatedRpcError, unknown>();

/**
 * What the child tells the kernel about a call that failed in the extension's own code: its
 * error's message, sanitized (first line, no control characters, about 300 characters), for the
 * kernel's warn log only. Never an identity source's refusal, whose text stays in the child
 * (#1815, #1821), and nothing for a value that is not an Error.
 */
export function childFailureDetail(error: unknown): string | undefined {
  try {
    if (error instanceof IsolatedRpcError) {
      const cause = initializationCauses.get(error);
      return cause instanceof Error && !isIdentitySourceRefused(cause)
        ? sanitizeChildErrorDetail(cause.message)
        : undefined;
    }
    if (!(error instanceof Error) || isIdentitySourceRefused(error)) return undefined;
    return sanitizeChildErrorDetail(error.message);
  } catch {
    // a hostile getter: no detail
    return undefined;
  }
}

/** The invocation a frame's payload names, if any (diagnostics only, #1519). */
export function invocationOf(payload: unknown): string | undefined {
  return payload !== null &&
    typeof payload === "object" &&
    "invocation" in payload &&
    typeof payload.invocation === "string"
    ? payload.invocation
    : undefined;
}

/** An invoke request the kernel traced (`diagnostics`, #1519). */
export function tracedInvocation(payload: unknown): boolean {
  return (
    invocationOf(payload) !== undefined &&
    (payload as { diagnostics?: unknown }).diagnostics === true
  );
}

export function currentInvocation(scope: AsyncLocalStorage<Invocation>): Invocation {
  const state = scope.getStore();
  if (!state?.active) throw new Error("The capability is unavailable outside an invocation");
  state.signal.throwIfAborted();
  return state;
}
