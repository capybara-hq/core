import type {
  ExtensionContext,
  IdentityPolicyProbe,
  SecretReferenceUse,
} from "@capybara-hq/plugin-sdk";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import type { ExtensionEffects } from "../../../ctx/durable-effects.service.js";
import type { ExtensionEffectKeys } from "../../../ctx/durable-keys.js";
import type { ConnectorReferences } from "../../../tools/connector-references.js";
import type { CodecScope, CodecSinkBudget } from "../codecs/index.js";
import type { ConfigCredentialBroker } from "../credential-broker.js";
import type { BrokerCall, Invocation } from "../lanes.js";
import type { IsolationObserver } from "../metrics.js";
import type { PushBroker } from "../push-broker.js";

export interface BrokerOptions {
  ctx: KernelExtensionContext;
  /** Exact package revision of this host broker. No reference operation without it. */
  revision?: string;
  credentials?: ConfigCredentialBroker;
  modelUploadBudget?: CodecSinkBudget | undefined;
  /**
   * The connector credential references (`ccr_…`) the kernel issued for this revision's connector
   * sessions (`ConnectorOpenArgs.auth()`); absent: every such reference is refused.
   */
  connectorReferences?: Pick<ConnectorReferences, "claim">;
  pushBroker?: PushBroker;
  /** A monotonic clock for testing expiry without sleeping. */
  secretClock?: () => number;
  plugin: string;
  effects: () => ExtensionEffects;
  keys: () => ExtensionEffectKeys;
  current: () => boolean;
  /**
   * Whether the revision may send a request to `url` (its declared hosts, the org's trusted
   * origins). A connector session call may also reach its endpoint's origins
   * (`Invocation.connector`); every other destination is refused, with one warning per invocation.
   */
  network: (url: URL, orgId?: string) => Promise<boolean>;
  /**
   * An identity source revision's `ctx.net.probeIdentityPolicy()` (setup checks only): the kernel
   * probes its reviewed policy with the credentials it holds and answers closed codes.
   */
  identityProbe?: (signal: AbortSignal) => Promise<IdentityPolicyProbe>;
  redactLog?: (message: string, config: unknown) => string;
  /** Metrics (streams, frames) and usage counters (ctx.net bytes) of the revision. */
  observer?: IsolationObserver | undefined;
}

/** The only route from an isolated process to kernel services. Authority comes from the live call. */
/** The broker, and the one path child text takes into a kernel log line. */
export type IsolatedBroker = BrokerCall & {
  /**
   * Child text (a failed call's error message) for a kernel warn log: `undefined` when the
   * revision's handler-failure window refuses it (its own per-org window, apart from the
   * extension's own log lines); else redacted as an extension's own log line is.
   */
  childLogText(scope: Invocation, message: string): string | undefined;
};

export interface Reader {
  lifetime?: AbortSignal | undefined;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  remainder?: Uint8Array | undefined;
  reading: boolean;
}

export type Upload = {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  result: ReturnType<ExtensionContext["storage"]["put"]>;
  writing: boolean;
};

export type Dispatch = (
  args: unknown[],
  org: string,
  scope: Invocation,
  signal: AbortSignal,
  requester?: CodecScope,
) => unknown;

export type Send = (args: unknown[]) => unknown;

export type IssuedSecret = SecretReferenceUse & {
  revision: string;
  namespace: string;
  org: string;
  name: string;
  expiresAt: number;
};

/** Sentinel returned by synchronous broker sub-routers when a method name is not owned by them. */
export const UNHANDLED = Symbol("unhandled");
