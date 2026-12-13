import type { Kysely } from "kysely";
import type { AgentsCtx, ConversationsCtx, PeopleCtx } from "./agents-ctx.js";
import type {
  DeviceServiceSpec,
  DeviceServiceStatus,
  ServiceBlockedHost,
} from "./device-provider.js";
import type { ConsentState } from "./device-rules.js";
import type { SignedApproval } from "./device-signed-approval.js";
import type { SiteAccessAction, SiteAccessAsk, SiteGrantView } from "./device-site-access.js";
import type { DevicesCtx, DialInChannel } from "./dial-in.js";
import type { ExtensionOutbox } from "./durable-effects.js";
import type { ExtensionPointRef } from "./extension-point.js";
import type { AvailableHook, HookHandler, HookOptions } from "./hooks.js";
import type { RouteHandler, RouteSocketHandler } from "./http-access.js";
import type { InboxCtx } from "./inbox.js";
import type {
  ImageAspectRatio,
  ImageMediaType,
  ImageSize,
  ModelEmbeddingInfo,
  ModelImageGenerationInfo,
  ModelKind,
} from "./model.js";
import type { ExtensionNet } from "./net.js";
import type { SecretReference, SecretReferenceUse } from "./secret-reference.js";
import type { SetupCheckDefinition } from "./setup-check.js";
import type { ObjectHead, PresignedUpload, PresignGetOptions } from "./storage.js";
import type { ToolCallContext, ToolHandler, ToolSpec, ToolWatcher } from "./tool.js";
import type { TriggersCtx } from "./triggers.js";
import type {
  EmbedClaims,
  JsonValue,
  UiActionArgs,
  UiActionResult,
  UiQueryArgs,
  UiRenderArgs,
  UiView,
} from "./ui.js";

/** Logger interface. */
export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** Distributed lock lease. */
export interface Lease {
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * The plugin's object storage (`ctx.storage`, needs `permissions.storage`): the same shape as
 * `ObjectStore`, but the first parameter of every method is
 * `orgId`, and the kernel adds `plugins/<plugin name>/<orgId>/` to keys and prefixes automatically:
 * a plugin sees only its own objects under that org.
 * The backing store is the deployment-configured `object-store@1` provider; every method throws
 * when there is no provider.
 */
export interface ExtensionStorage {
  put(
    orgId: string,
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    opts: { contentType: string; size?: number; signal?: AbortSignal },
  ): Promise<ObjectHead>;
  /**
   * Returns null when missing. `range` is a closed byte range; an omitted `end` means read to the
   * end.
   * With `range`, `head.size` is still the size of the whole object; when the store ignores Range,
   * body may be the whole object.
   */
  get(
    orgId: string,
    key: string,
    opts?: { signal?: AbortSignal; range?: { start: number; end?: number } },
  ): Promise<{ head: ObjectHead; body: ReadableStream<Uint8Array> } | null>;
  head(orgId: string, key: string): Promise<ObjectHead | null>;
  /** A missing key also counts as success. */
  delete(orgId: string, key: string): Promise<void>;
  deletePrefix(orgId: string, prefix: string): Promise<number>;
  list(
    orgId: string,
    prefix: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<{ items: ObjectHead[]; cursor?: string }>;
  presignGet(orgId: string, key: string, opts: PresignGetOptions): Promise<string>;
  presignPut(
    orgId: string,
    key: string,
    opts: { contentType: string; maxSize: number; ttlSeconds: number },
  ): Promise<PresignedUpload>;
}

/** A `ctx.models.embed` request: texts embedded for one org with the model mapped to a purpose. */
export interface ExtensionEmbedRequest {
  orgId: string;
  /** A purpose this extension declared in `permissions.models` with `kind: "embedding"`. */
  purpose: string;
  /** The texts, one vector each; split into batches by the model's `maxBatch` by the kernel. */
  input: string[];
  /** One of the model's `embedding.dimensions`; the model's default when absent. */
  dimensions?: number;
  inputType?: "query" | "document";
  /**
   * Aborts this call (e.g. the tool call's `signal`); combined with `ctx.signal`. Batches not yet
   * sent are not sent; batches already answered are still recorded as usage.
   */
  signal?: AbortSignal;
}

/** A `ctx.models.embed` result. */
export interface ExtensionEmbedResult {
  /** One vector per input, in input order. */
  vectors: number[][];
  /** The model that made them (a changed model invalidates stored vectors). */
  model: { provider: string; id: string };
  dimensions: number;
}

/** A `ctx.models.generateImage` request: images generated for one org with the model of a purpose. */
export interface ExtensionImageGenerateRequest {
  orgId: string;
  /** A purpose this extension declared in `permissions.models` with `kind: "image_generation"`. */
  purpose: string;
  prompt: string;
  /** An exact size the model offers; rejected otherwise. Wins over `aspectRatio`. */
  size?: ImageSize;
  /** The closest size the model offers; the model's default size when neither is given. */
  aspectRatio?: ImageAspectRatio;
  /** Images to produce (default 1, at most the model's `maxImages`). */
  n?: number;
  /** Base64 reference images, at most the model's `maxReferenceImages`. */
  referenceImages?: { mediaType: ImageMediaType; data: string }[];
  /** Aborts this call; combined with `ctx.signal`. */
  signal?: AbortSignal;
}

/** A `ctx.models.generateImage` result. */
export interface ExtensionImageGenerateResult {
  images: { mediaType: ImageMediaType; data: string }[];
  revisedPrompt?: string;
  model: { provider: string; id: string };
  size: ImageSize;
}

/** The model a purpose maps to in an org (`ctx.models.describe`). */
export interface ExtensionModelTarget {
  provider: string;
  id: string;
  kind: ModelKind;
  /** Present for an embedding model. */
  embedding?: ModelEmbeddingInfo;
  /** Present for an image generation model. */
  imageGeneration?: ModelImageGenerationInfo;
}

/**
 * Models by purpose (`permissions.models`): the purpose → model mapping is chosen by org admins
 * (and the deployment default by the super admin), never by the extension. Only purposes this
 * extension declared with a matching `kind` (`embedding` for `embed`, `image_generation` for
 * `generateImage`) are accepted (`model.purpose_unknown` otherwise), and
 * only for an org that enabled the extension (`extension.not_enabled`). Usage is recorded by the
 * kernel and reported through `usage.report` (purpose `embedding`, or `image` for `generateImage`).
 */
export interface ExtensionModels {
  /**
   * Embeds `input` with the org's effective model for `purpose`. Rejects with `model.unconfigured`
   * when the purpose maps to no model the org can use, `validation_failed` for dimensions the model
   * lacks, and a `ModelError` when the provider fails (a result of the wrong count or dimension is a
   * `ModelError` of kind `server`). Not retried by the kernel. Each call fires the `model.request`
   * hook first (`purpose: "embedding"`, every text of the call): when a policy hook denies it, the
   * call rejects with an error whose `code` is `model.hook_denied` (HTTP 403 if it escapes an
   * extension route), and nothing is sent or billed.
   */
  embed(req: ExtensionEmbedRequest): Promise<ExtensionEmbedResult>;
  /**
   * Generates images with the org's effective model for `purpose`. Rejects with
   * `model.unconfigured` when the purpose maps to no usable model, `validation_failed` for a size,
   * count or reference count the model does not offer, and a `ModelError` when the provider fails
   * (kind `refusal` when it declines the prompt). Not retried. Fires `model.request` first
   * (`purpose: "image"`); a policy denial rejects with `model.hook_denied`.
   */
  generateImage(req: ExtensionImageGenerateRequest): Promise<ExtensionImageGenerateResult>;
  /** The org's effective model for `purpose`, or null when it maps to no model the org can use. */
  describe(req: { orgId: string; purpose: string }): Promise<ExtensionModelTarget | null>;
}

/**
 * The org, conversation and account a {@link DeviceAccessCtx} call from outside a tool call is for
 * (`orgId` must be the conversation's org).
 */
export type DeviceAccessScope = { orgId: string; conversationId: string; accountId: string };

/**
 * The kernel's mark of the person a `ctx.ui.action` or `ctx.ui.query` handler runs for
 * (`UiOrgActionArgs.person`, `UiOrgQueryArgs.person`): opaque, valid only while that handler runs.
 * The kernel derives the org and account from it; a value built by the extension, kept past the
 * handler or used inside a tool handler is refused.
 */
export interface DevicePersonHandle {
  readonly kind: "device-person";
}

/**
 * A host service call made for a person before a conversation exists (a page action or query):
 * the handle the kernel passed to the handler, and one of the person's personal devices.
 */
export interface DevicePersonScope {
  person: DevicePersonHandle;
  deviceId: string;
}

/**
 * A host service call made from a tool call: the call the kernel passed to the handler, and the
 * device the tool chose, which must be a personal machine of the conversation's owner (the call's
 * trigger account must be that owner).
 */
export interface DeviceToolScope {
  call: ToolCallContext;
  deviceId: string;
}

/** One personal device of a person as {@link DeviceAccessCtx.personalDevices} lists it. */
export interface PersonalDeviceView {
  deviceId: string;
  name: string;
  online: boolean;
  /**
   * The machine owner's consent to host services ({@link ConsentState}, from the machine's last
   * report): `on` allowed, `off` the machine asks its owner on the next start, `never` refused
   * (`host_consent_missing`). Null while the machine has not reported its consent yet, or when the
   * device runs no host services.
   */
  hostServices: ConsentState | null;
}

/**
 * `ctx.deviceAccess` (requires `permissions.deviceAccess`): the extension's services in the
 * conversation's device. Every call works on the device of the conversation it names (a tool
 * call's, or `scope.conversationId`), only for a service listed in
 * `permissions.deviceAccess.services`, and only when the account (the tool call's trigger account,
 * or `scope.accountId`) is the conversation's owner. A refusal throws {@link DeviceAccessError}.
 */
export interface DeviceAccessCtx {
  /**
   * Starts the service in the call's device, or finds it running: the kernel writes the spec's
   * files into the service's state directory, passes the launch through the command review (fail
   * closed) and starts it through the device's provider.
   */
  ensureService(call: ToolCallContext, spec: DeviceServiceSpec): Promise<DeviceServiceStatus>;
  /**
   * One request to the service's socket; resolves its answer. `ifRunning`: only a running
   * instance with the service running answers, otherwise {@link DeviceAccessError}
   * `not_running`; nothing is resumed or started (a running instance's last use is refreshed). A
   * watcher's requests ({@link ToolWatcher}) always run so.
   */
  request(
    call: ToolCallContext,
    req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean },
  ): Promise<Uint8Array>;
  /**
   * Starts a host service (`spec.host`, listed in `permissions.deviceAccess.hostServices`) on the
   * owner's personal machine outside the device sandbox, or finds it running. `at` is a
   * {@link DeviceToolScope} in a tool handler (always: never build a person scope there) or a
   * {@link DevicePersonScope} in a page action or query. Refuses with `host_not_declared`,
   * `capability_missing` (the extension is not enabled in the org, or the device's provider cannot
   * run device services), `not_owner`, `not_personal_device`, `no_device`,
   * `provider_unavailable`, `host_consent_missing` or `invalid_request` (a
   * scope the kernel did not issue).
   * `approvals` (at most 32) authorize the start on the machine. Supply a call-lifetime
   * `host-service` approval bound to this start or a live delegation covering the service.
   */
  ensureHostService(
    at: DeviceToolScope | DevicePersonScope,
    spec: DeviceServiceSpec,
    options?: { approvals?: SignedApproval[] },
  ): Promise<DeviceServiceStatus>;
  /**
   * One request to a running host service; `ifRunning` as in {@link request}. Use the local
   * service name from `permissions.deviceAccess.hostServices`; the kernel qualifies it as
   * `<extension>.<service>` on the wire. The running service verifies the supplied approvals
   * (at most 32).
   */
  hostRequest(
    at: DeviceToolScope | DevicePersonScope,
    req: {
      service: string;
      body: Uint8Array;
      timeoutMs: number;
      ifRunning?: boolean;
      approvals?: SignedApproval[];
    },
  ): Promise<Uint8Array>;
  /**
   * Asks the person to sign a statement for this host service in the tool call's conversation.
   * Use the local name from `permissions.deviceAccess.hostServices`; the kernel qualifies it as
   * `<extension>.<service>` in the statement. A `host-call` lasts at most 15 minutes and can
   * be used once. A `delegation` has conversation lifetime (at most 24 hours), grants only
   * `host-service` for the named service, and binds the supplied scope to that service.
   * `text` names a template in `permissions.deviceAccess.signingTexts`. Throws
   * `approval_denied` when the person declines or `signature_unavailable` when the device has
   * no owner or enrolled key.
   */
  requestSignature(
    at: DeviceToolScope,
    req: {
      service: string;
      kind: "host-call" | "delegation";
      scope: JsonValue;
      text: string;
      expiresInMs?: number;
    },
  ): Promise<SignedApproval>;
  /**
   * The person's live delegations for the device and the local host service named in
   * `permissions.deviceAccess.hostServices`. Returned approvals name the qualified service.
   */
  delegations(
    at: DeviceToolScope | DevicePersonScope,
    req: { service: string },
  ): Promise<SignedApproval[]>;
  /**
   * Registers the handler of the events a host service of this extension emits (the service
   * writes frames to the socket named by `DEVICE_SERVICE_EVENT_SOCKET_ENV`; the kernel delivers
   * each stored event, at least once, in `seq` order per device and service). `seq` is the
   * device's numbering: it starts at 1 and rises by exactly 1 per (device, service), kept across
   * restarts and a stop and start of the service; a seq missing for longer than a few minutes is
   * skipped (logged), so a handler may see a jump but never an earlier seq after a later one.
   */
  onServiceEvent(
    service: string,
    handler: (e: {
      orgId: string;
      deviceId: string;
      accountId: string;
      body: Uint8Array;
      seq: number;
    }) => Promise<void>,
  ): void;
  /** Stops the host service on the personal device; succeeds when it is not running. */
  stopHostService(at: DeviceToolScope | DevicePersonScope, service: string): Promise<void>;
  /** The person's personal devices in the org. */
  personalDevices(args: { orgId: string; accountId: string }): Promise<PersonalDeviceView[]>;
  /**
   * The service saw requests to `hosts` refused by the device's network during this call, each
   * with the layer that refused it (`sandboxProxyRefusalLayer` reads it from the device's
   * proxy): once the handler returns, the kernel raises the network ask in the call's
   * conversation for `device` hosts it can offer (and runs the call again once the person
   * approves), and writes a note for the others (an `address` host: a private or local address,
   * which no host grant reaches). Only an ask: a layer never widens access, and the kernel's own
   * planning still applies (a host the device list cannot take is never asked about; an IP
   * literal is always `address`). A host reported twice keeps its most restrictive layer.
   * `opts.url` is the page the refusals came from, shown with the ask.
   *
   * A loopback refusal (`layer: "address"`, a loopback grant host with its `port`) of an extension
   * that declares `permissions.deviceAccess.loopbackPorts` raises a loopback port ask instead,
   * where the device's outside-sandbox ceilings allow one (a note otherwise). `opts.service` is the
   * declared service the refusals came from; it is required for a loopback ask when the
   * extension declares more than one service.
   */
  reportBlockedHosts(
    call: ToolCallContext,
    hosts: ServiceBlockedHost[],
    opts?: { url?: string; service?: string },
  ): void;
  /**
   * A short-lived, single-use ticket for one viewer stream to the service (the person's panel
   * opens `url` as a WebSocket). The account must be the conversation's owner.
   */
  streamTicket(
    scope: DeviceAccessScope & { service: string },
  ): Promise<{ url: string; expiresAt: string }>;
  /**
   * Adds hosts to the device's network allowlist (owner only, platform and org ceilings apply);
   * the extension's running services get the device's new limits applied. Exact host names
   * only, as an approved network ask grants: a `*.` wildcard is refused.
   */
  addNetworkHosts(scope: DeviceAccessScope & { hosts: string[] }): Promise<void>;
  /**
   * Grants the service one loopback port of the device (`LOOPBACK_GRANT_HOSTS` on `port`) for the
   * scope conversation's tree: the grant is held by the conversation's root, so its sub-agents
   * share it. For the person's own click in the extension's panel (needs
   * `permissions.deviceAccess.loopbackPorts`, else `loopback_not_declared`; a port outside
   * 1–65535 is `invalid_request`).
   *
   * What the kernel checks: `scope.accountId` owns the conversation, its root and the root's
   * personal device; the call is not made inside a run's tool step; the tree is not unattended by
   * the kernel's records (an automation's conversation, or an automation run active in it now);
   * the device's runtime can run outside its sandbox now, and the outside-sandbox ceilings
   * (platform, org, device and owner settings) and the provider's loopback support allow it. Any
   * of these refuses with `loopback_unavailable`; more than `LOOPBACK_MAX_PORTS_PER_SERVICE` live
   * ports refuse with `loopback_limit`. The kernel cannot verify that a person clicked: beyond
   * these checks, the owner-panel path rests on the extension, governed by the blocking approval
   * of `permissions.deviceAccess.loopbackPorts`.
   *
   * Recorded with source `owner-panel`; the grant lives 24 hours (or until revoked, the
   * conversation is deleted or the outside-sandbox setting is switched off), and the running
   * service is refreshed with it. Granting a live port again answers the existing grant.
   */
  grantLoopbackPort(
    scope: DeviceAccessScope & { service: string; port: number },
  ): Promise<LoopbackGrantView>;
  /**
   * Revokes the scope conversation root's grant of `port` to the service (owner only, needs
   * `permissions.deviceAccess.loopbackPorts`); succeeds when there is none. The running service is
   * refreshed without the port.
   */
  revokeLoopbackPort(scope: DeviceAccessScope & { service: string; port: number }): Promise<void>;
  /**
   * The live loopback port grants of the service held by the scope conversation's root, sorted by
   * port (owner only, needs `permissions.deviceAccess.loopbackPorts`). Grants live 24 hours from
   * issue and follow the same outside-sandbox ceilings as {@link grantLoopbackPort}. Empty while
   * the tree is unattended (an automation's conversation, or an automation's run with no person
   * joined): a grant is never an unattended run's, so a per-tab check refuses that tab.
   */
  loopbackPorts(scope: DeviceAccessScope & { service: string }): Promise<LoopbackGrantView[]>;
  /**
   * Asks the kernel for a profile decision on one action on a non-loopback origin. A later report
   * in the same call replaces the earlier one. Requires the approved siteAccess permission.
   * Await before returning or throwing. Completion records a report only. The kernel decides
   * whether to request approval or rerun the call after the handler settles.
   */
  requestSiteAccess(call: ToolCallContext, ask: SiteAccessAsk): Promise<void>;
  /** Lists the owner-approved grants held by this conversation's root. Empty when unattended. */
  siteGrants(scope: DeviceAccessScope & { service: string }): Promise<SiteGrantView[]>;
  /** Removes the matching root grant. Only the owner can remove it. */
  revokeSiteGrant(
    scope: DeviceAccessScope & { service: string; origin: string; action: SiteAccessAction },
  ): Promise<void>;
  /**
   * Answers the handoff question of this extension's tool call `callId` from the panel.
   * `handoffConversationId` is the conversation whose tool call raised the handoff (the extension
   * learns it from `ToolCallContext.conversationId`; the panel may echo it back, so it is
   * untrusted input): the kernel answers only when it is the scope conversation or one of its
   * sub-agent descendants (a call id is unique only within a run, so two sub-agents of one tree
   * can wait under the same one). Any other conversation, like a question that is not pending or
   * not this extension's, refuses with `question.not_found`.
   */
  answerHandoff(
    scope: DeviceAccessScope & { callId: string; handoffConversationId: string; done: boolean },
  ): Promise<void>;
}

/**
 * Who granted a loopback port: the person deciding an ask (`human`), the review model
 * (`review-model`), a Full access profile within its ceilings (`full-access`), or the owner's own
 * click in the panel (`owner-panel`, {@link DeviceAccessCtx.grantLoopbackPort}).
 */
export type LoopbackGrantSource = "human" | "review-model" | "full-access" | "owner-panel";

/** One live loopback port grant of a device service ({@link DeviceAccessCtx.loopbackPorts}). */
export interface LoopbackGrantView {
  port: number;
  source: LoopbackGrantSource;
  /** ISO 8601 time the grant ends (24 hours after issue). */
  expiresAt: string;
  /** The port is a well-known database port (`LOOPBACK_DATABASE_PORTS`). */
  database: boolean;
}

/** Why a {@link DeviceAccessCtx} call was refused. */
export type DeviceAccessErrorCode =
  | "no_device"
  | "provider_unavailable"
  | "capability_missing"
  | "not_owner"
  | "service_not_declared"
  /** An `ifRunning` request found the device's instance or the service not running. */
  | "not_running"
  /** A loopback port call from an extension without `permissions.deviceAccess.loopbackPorts`. */
  | "loopback_not_declared"
  /** A site call from an extension without the approved site access permission. */
  | "site_access_not_declared"
  /**
   * A loopback port cannot be granted here: running outside the sandbox is off (platform, org,
   * device or owner setting), the run is unattended, or the provider has no loopback support.
   */
  | "loopback_unavailable"
  /** The service already holds `LOOPBACK_MAX_PORTS_PER_SERVICE` live loopback port grants. */
  | "loopback_limit"
  /** A malformed argument (a loopback port that is not an integer from 1 to 65535). */
  | "invalid_request"
  /** A host service call for a service the extension did not list in `hostServices`. */
  | "host_not_declared"
  /**
   * The machine's owner has not consented to host services on this device (`hostServices` is
   * `never`), or not to this service.
   */
  | "host_consent_missing"
  /** A host service call for a device that is not the person's own personal device. */
  | "not_personal_device"
  /** The machine refused the signed approval that came with the call (device model §5.4). */
  | "approval_signature_invalid"
  /**
   * A signature is needed and cannot be made: the device has no owner, or no enrolled signing key
   * (connect one: `capybara-device keys add` on the computer).
   */
  | "signature_unavailable"
  /** A host start begun outside a conversation needs a signature or a delegation first. */
  | "signature_required"
  /** The person declined to sign. */
  | "approval_denied";

/**
 * Why the machine refused a host service start for its owner's consent, as `capybara-device`
 * reports it: `never` (host services are refused without asking), `not-now` (the owner answered
 * Not now), `timeout` (the computer got no answer; if it queued the question in
 * `capybara-device prompts`, `prompt` names it), `pending` (the request expired while waiting for
 * an open question), `declined` (the previous question was declined or went unanswered, so no
 * dialog is shown for a while), `changed` (the owner's approval covers other files of the
 * service), `revoked` (the owner withdrew the permission or turned host services off), `full`
 * (the machine approves as many host services as it can) and `rate_limited` (the machine shows no
 * more dialogs for now: the plugin asked too often).
 */
export type DeviceConsentRefusalReason =
  | "never"
  | "not-now"
  | "timeout"
  | "pending"
  | "declined"
  | "changed"
  | "revoked"
  | "full"
  | "rate_limited";

/**
 * The structured part of a `host_consent_missing` refusal a device provider throws: the machine's
 * reason and, when the machine queued the question (no display, or a dialog nobody answered in
 * time), the id of the queued question (`capybara-device prompts allow <id>`). The kernel reads only these fields, never the provider's message.
 */
export interface DeviceConsentRefusalDetails {
  reason: DeviceConsentRefusalReason;
  prompt?: string;
  /**
   * The device-scoped signing request the kernel raised for this refusal (a host start begun from
   * a plugin page, outside a conversation): the person answers it on the device page.
   */
  signingRequestId?: string;
}

/** A {@link DeviceAccessCtx} call was refused; the message is actionable English for the model. */
export class DeviceAccessError extends Error {
  readonly code: DeviceAccessErrorCode;
  /** A consent refusal's reason and queued question ({@link DeviceConsentRefusalDetails}). */
  readonly details?: DeviceConsentRefusalDetails;

  constructor(
    code: DeviceAccessErrorCode,
    message: string,
    opts?: { cause?: unknown; details?: DeviceConsentRefusalDetails },
  ) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "DeviceAccessError";
    this.code = code;
    if (opts?.details !== undefined) this.details = opts.details;
  }
}

/**
 * The context passed to a plugin's `setup`. It provides no timers or in-process shared state; kv
 * writes must carry a TTL.
 */
export interface ExtensionContext {
  /** Own queued jobs and inbox resolutions that are owed on commit. */
  outbox: ExtensionOutbox;
  kv: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, opts: { ttlSeconds: number }): Promise<void>;
    del(key: string): Promise<void>;
    incr(key: string, opts: { ttlSeconds: number }): Promise<number>;
  };
  lock: {
    acquire(key: string, opts: { ttlMs: number }): Promise<Lease | null>;
  };
  bus: {
    publish(topic: string, payload: unknown): Promise<void>;
    subscribe(topic: string, handler: (payload: unknown) => void): Promise<() => Promise<void>>;
  };
  queue: {
    define<T>(
      name: string,
      handler: (data: T) => Promise<void>,
      opts?: { concurrency?: number },
    ): void;
    add<T>(name: string, data: T, opts?: { delayMs?: number; jobId?: string }): Promise<void>;
  };
  secrets: {
    /** Issues an opaque reference in the current isolated org invocation. */
    reference(name: string, use: SecretReferenceUse): Promise<SecretReference>;
    /** Claim one reviewed config-backed credential during its isolated provider operation. */
    configReference?(declaration: string): Promise<SecretReference>;
    /** Requires a named `permissions.secretsRawRead` grant in the active organization. */
    get(orgId: string, key: string): Promise<string | null>;
    /** Requires `permissions.secrets`. */
    set(orgId: string, key: string, value: string): Promise<void>;
  };
  /** Object storage (needs `permissions.storage`, see {@link ExtensionStorage}). */
  storage: ExtensionStorage;
  /** Models by purpose (requires `permissions.models`, see {@link ExtensionModels}). */
  models: ExtensionModels;
  /**
   * Guarded HTTP for URLs a person supplied (see {@link ExtensionNet}): a connector endpoint or an
   * org-overridable base URL goes through `ctx.net.fetch`, never the global `fetch`.
   */
  net: ExtensionNet;
  /** A Kysely instance already switched to this plugin's schema (withSchema). */
  // biome-ignore lint/suspicious/noExplicitAny: the plugin brings its own table structure, which the kernel cannot know statically
  db: Kysely<any>;
  http: {
    /**
     * Binds handlers to the routes `permissions.http` declares, keyed by handler ID: exactly
     * `METHOD path` as declared (`routeKey`). Mounted at `/plugins/<name><path>` (`public`,
     * `embed`) or `/plugins/<name>/orgs/:orgId<path>` (`member`, `admin`). The kernel serves only
     * declared routes: it enforces the access, validates the declared schema and limits, and
     * passes the verified caller and the validated input; trust only those. May be called more
     * than once during `setup`; an undeclared or repeated key throws. A declared route left
     * unbound answers 501 `extension.route_unbound`. A `response: "websocket"` route binds
     * `{ websocket: handler }` (a `SocketHandler`); every other route a function.
     */
    registerRouter(handlers: Readonly<Record<string, RouteHandler | RouteSocketHandler>>): void;
  };
  tools: {
    /**
     * Registers a tool; callable only during `setup`, names must not repeat. `opts.watch`: the
     * tool's watcher for watched waits (`InputRequired.watch`, see {@link ToolWatcher}).
     */
    register(spec: ToolSpec, handler: ToolHandler, opts?: { watch?: ToolWatcher }): void;
  };
  /**
   * Runtime of UI contributions (manifest `ui` + `permissions.ui`):
   * - `view` / `action`: can be registered only during `setup`; the id is the contribution id of
   *   the kind-view entry in the manifest;
   *   `action` receives a button click or form submission from the view (`args.actionId` tells
   * which one);
   * - `invalidate`: tells the kernel "this contribution changed", and the web pages that have it
   *   open fetch the view again (via the bus, across replicas); a
   *   `platform.page` contribution takes no `orgId` (it refreshes the admin console), every other
   *   contribution requires one;
   * - `verifyEmbedToken`: validates the embed token an embed page received; it accepts only
   *   tokens signed for this plugin and not expired, while the plugin is still enabled in that org,
   *   the caller is still an active member and the role still satisfies the slot's minRole,
   * otherwise it returns null; the returned `role` is the role at this moment. A
   *   platform-scope token (`scope: "platform"`, no `orgId`) verifies only for a `platform.page`
   *   contribution while the account is still an active super admin. With `opts.surfaces`, the
   *   token must also have been minted for one of those embed contributions (an `embed` route's
   *   declared `surfaces` does this for you; plan task 3.2c). A ticket carries no kernel API
   *   authority: an embed page calling `/api` with it gets 401 `auth.embed_ticket`.
   */
  ui: {
    view(id: string, render: (args: UiRenderArgs) => Promise<UiView>): void;
    action(id: string, handler: (args: UiActionArgs) => Promise<UiActionResult>): void;
    /**
     * Registers the data source of `usePluginQuery` for a component (only during `setup`). `id`
     * must be a component id declared in `permissions.ui.components`; the kernel refuses any other
     * id. Queries work in org-scoped component slots (`org.page`, conversation and agent slots)
     * and in `platform.page` (narrow on `args.scope`). The result is JSON of at most
     * `UI_LIMITS.componentQueryBytes` bytes and the call's params at most
     * `UI_LIMITS.componentQueryParamsBytes`. Push refresh reaches queries through stream
     * invalidations (`invalidate({ orgId, contribution })` without a `conversationId`, or
     * `invalidate({ contribution })` for `platform.page`): a conversation-scoped invalidation does
     * not refetch them, so a component in a conversation slot refetches through an action result's
     * `invalidate` query names (or its own `refetch`).
     */
    query(id: string, handler: (args: UiQueryArgs) => Promise<JsonValue>): void;
    invalidate(target: {
      /** Required, except for a `platform.page` contribution, where it must be omitted. */
      orgId?: string;
      conversationId?: string;
      contribution: string;
    }): Promise<void>;
    verifyEmbedToken(
      token: string,
      opts?: { surfaces?: readonly string[] },
    ): Promise<EmbedClaims | null>;
  };
  /**
   * Setup checks (`permissions.setupChecks`): the live rows of the plugin's setup guides.
   * `check` is only allowed during `setup`; `id` must be listed in `permissions.setupChecks`
   * (else `ExtensionPermissionError`); registering an id twice throws. The kernel runs a check only
   * when a person or an agent asks, only for targets of this plugin and of `def.place`, aborts
   * `signal` after `SETUP_CHECK_LIMITS.timeoutMs`, and redacts and bounds the result. A check never
   * writes, passes `signal` to every request, does not retry and never puts a secret in `reason`
   * or `fix`. It never receives an OAuth client secret or a member's token.
   */
  setup: {
    check(id: string, def: SetupCheckDefinition): void;
  };
  /**
   * Hooks (`permissions.hooks`): observe model and tool calls, or deny them with a policy hook.
   * `on` is only allowed during `setup`; the mount point must be declared in `permissions.hooks` and be
   * one of `HOOKS_AVAILABLE`; `mode: "policy"` only on `POLICY_HOOKS` and only for mount points also
   * declared in `permissions.policyHooks`. Hooks fire only for organizations
   * that enabled the plugin, only in chat conversations (never in eval replays); see `HookOptions` for
   * how policy and observe hooks run. Unloading, upgrading or disabling the plugin instance revokes
   * them (in-flight hook calls are drained like tool calls).
   */
  hooks: {
    on<K extends AvailableHook>(mount: K, handler: HookHandler<K>, opts: HookOptions): void;
  };
  /**
   * The dial-in channel to the machines serving this extension's devices (requires
   * `permissions.dialIn`, see {@link DialInChannel}): every call is refused for a device another
   * extension serves.
   */
  dialIn: DialInChannel;
  /**
   * Tells the kernel about this extension's devices (requires `provides` to include
   * `device-provider@2`, see {@link DevicesCtx}).
   */
  devices: DevicesCtx;
  /**
   * The extension's services in the conversation's device (requires `permissions.deviceAccess`,
   * see {@link DeviceAccessCtx}).
   */
  deviceAccess: DeviceAccessCtx;
  /**
   * Emits events automations can react to (requires `permissions.triggers`, see
   * {@link TriggersCtx}).
   */
  triggers: TriggersCtx;
  /**
   * Posts personal inbox items and resolves them (requires `permissions.inbox`, see
   * {@link InboxCtx}).
   */
  inbox: InboxCtx;
  /** The agents a member may use (requires `permissions.agents`, see {@link AgentsCtx}). */
  agents: AgentsCtx;
  /**
   * The conversations serving the extension's own subjects (requires `permissions.conversations`,
   * see {@link ConversationsCtx}).
   */
  conversations: ConversationsCtx;
  /** Opaque IDs of org members and separately reviewed identity fields. */
  people: PeopleCtx;
  provide(extensionPoint: ExtensionPointRef, impl: unknown): void;
  /**
   * The lifecycle signal of this plugin instance: aborted when the instance is revoked (disabled,
   * uninstalled, upgraded), after in-flight calls have drained.
   * Long-running tasks the plugin started itself (polling loops, long connections, etc.) wind down
   * on it.
   */
  signal: AbortSignal;
  /**
   * Deployment-level config, validated against the plugin schema (the startup config merged with
   * values the super admin saved in the console). This is a getter:
   * when a field marked `hot` (`.meta({ hot: true })`) changes, the kernel replaces it in place, so
   * the plugin must read `ctx.config` **at the time of use** to get the new value;
   * do not copy hot fields into a closure in setup; when a non-hot field changes the kernel reloads
   * the plugin instance (a new setup).
   */
  readonly config: unknown;
  log: Logger;
}
