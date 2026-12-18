// Phase 5.1e (#1519): a private host component that decides when a fresh `loopbackPorts` result
// may reach the invocation that asked for it. Only tests drive it: no real entry point, resolver,
// broker or child is connected, and device access stays unavailable in isolation.
// Spec: docs/superpowers/specs/2026-12-18-isolated-browser-device-listing-design.md.
import { randomBytes } from "node:crypto";
import {
  DEVICE_LOOPBACK_PORTS_KEY,
  DeviceAccessError,
  deviceServiceId,
  type UiRole,
} from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import {
  decodeDeviceAccessError,
  parseLoopbackPortsRequest,
  parseLoopbackPortsResult,
} from "./codecs/device-access.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/** How the host entered the extension. Only an ordinary tool call or a unary route may bind. */
export type ListingEntry =
  | "tool"
  | "http-unary"
  | "http-stream"
  | "socket"
  | "watch"
  | "ui-action"
  | "ui-query";

/**
 * The tool call identity fields the host passed as `toolCall` (never `dispatchCall`). This is the
 * host's projection: real tool metadata has more fields, so refusing child fields relies on the
 * host projecting exactly these four.
 */
export interface ListingToolCall {
  readonly orgId: string;
  readonly accountId: string;
  readonly conversationId: string;
  readonly rootConversationId: string;
}

/** The org embed caller of a unary route, before the public caller is encoded. */
export interface ListingEmbedCaller {
  readonly access: "embed";
  readonly scope: "org";
  readonly orgId: string;
  readonly accountId: string;
  readonly role: UiRole;
  readonly contribution: string;
  readonly conversationId: string;
  /** The token's expiry, Unix seconds. */
  readonly exp: number;
}

/**
 * A source as the host saw it. `origin` must be the host's own object: the original `toolCall`
 * of an ordinary tool invocation, or the verified exchange of a unary embed route. A copy with
 * equal fields is not the same source. Gate before a real source is connected: it must prove the
 * origin object is created once per invocation and never reaches a watcher, retry or panel call.
 */
export type ListingSource =
  | { readonly kind: "tool"; readonly origin: object; readonly toolCall: ListingToolCall }
  | {
      readonly kind: "embed";
      readonly origin: object;
      readonly caller: ListingEmbedCaller;
    };

/**
 * The facts the host verified independently for this invocation. A real host would have to
 * establish each of them itself; none comes from a public payload.
 */
export interface ListingFacts {
  readonly entry: ListingEntry;
  /** The host object the source must carry (`toolCall` or the verified exchange). */
  readonly origin: object;
  readonly invocation: string;
  readonly lane: string;
  readonly role: "api" | "worker";
  readonly mode: "org" | "deployment";
  readonly extension: string;
  readonly revision: string;
  readonly orgId: string;
  readonly accountId: string;
  /** The verified owner of the exact conversation and of its root. */
  readonly ownerAccountId: string;
  readonly conversationId: string;
  readonly rootConversationId: string;
  /** The selected personal device, never inferred from a first lookup. */
  readonly deviceId: string;
  readonly service: string;
  readonly action: string;
  /** The parent deadline, wall-clock epoch ms from the host clock. */
  readonly deadline: number;
  /** A unary embed's allowed contribution and viewer role. */
  readonly contribution?: string;
  readonly viewerRole?: UiRole;
  /** A unary embed's viewer expiry, wall-clock epoch ms. */
  readonly viewerExpiresAt?: number;
}

/** What the host reads now about the bound scope, at every use. */
export interface ListingLive {
  /** The live revision of the extension in the org, if any. */
  readonly revision: string | undefined;
  readonly services: readonly string[];
  readonly loopbackDeclared: boolean;
  /** The live permission keys of the revision grant. */
  readonly permissions: readonly string[];
  readonly conversation:
    | { readonly orgId: string; readonly accountId: string; readonly rootConversationId: string }
    | undefined;
  readonly root: { readonly accountId: string; readonly deviceId: string | null } | undefined;
}

/** The immutable expectation handed privately to the resolver. */
export interface ListingExpectation {
  readonly orgId: string;
  readonly ownerAccountId: string;
  readonly conversationId: string;
  readonly rootConversationId: string;
  readonly deviceId: string;
  readonly serviceId: string;
}

/**
 * The change history the host keeps, read synchronously. Each counter only moves forward, so a
 * replacement followed by a restoration still shows. A fake counter proves nothing across
 * replicas: real dispatch needs authoritative history or transactional exclusion through delivery.
 */
export interface ListingHistory {
  /** Advances on every replacement of the bound device, owner, conversation, root or service. */
  readonly binding: number;
  /** Advances on every narrowing or loss of the revision's permissions, even within one grant. */
  readonly permission: number;
  /** Advances on every change to the selected grant rows. */
  readonly rows: number;
}

/**
 * What the backend resolved on its own for a lookup: the actual grant key (org, owner, exact
 * conversation, root, device and qualified service) and whether the tree is unattended. The
 * listing compares it with the expectation before any row is read or an unattended empty list is
 * returned.
 */
export interface ListingActual {
  readonly key: ListingExpectation;
  readonly unattended: boolean;
}

export interface ListingHost {
  /** The single injected wall clock, epoch ms. */
  now(): number;
  live(binding: ListingExpectation & { extension: string }): Promise<ListingLive>;
  history(expected: ListingExpectation): ListingHistory;
  /** Resolves the actual key independently; the expectation is never trusted as the answer. */
  resolveKey(expected: ListingExpectation, signal: AbortSignal): Promise<ListingActual>;
  /** Reads the live per-port grants of a key already compared with the expectation. */
  readRows(key: ListingExpectation, signal: AbortSignal): Promise<unknown>;
}

/** The host facts of the call that carries a read; each must equal the binding's. */
export const LISTING_CALL_FIELDS = [
  "entry",
  "origin",
  "invocation",
  "lane",
  "role",
  "mode",
  "extension",
  "revision",
  "orgId",
  "accountId",
] as const satisfies readonly (keyof ListingFacts)[];
export type ListingCall = Pick<ListingFacts, (typeof LISTING_CALL_FIELDS)[number]>;

/**
 * What a read publishes to its caller: the views, or a failure while still authorized. Called
 * synchronously in the same job as the final check, so no seal can come between them.
 */
export type ListingOutcome =
  | { readonly ok: true; readonly views: ReturnType<typeof parseLoopbackPortsResult> }
  | { readonly ok: false; readonly error: IsolatedRpcError | DeviceAccessError };

/** Synthetic refusal evidence, without sensitive values. */
export interface ListingCounts {
  allocations: number;
  entryRefusals: number;
  resolverCalls: number;
  lookupMismatches: number;
  discards: number;
  /** Views published to the caller. */
  deliveries: number;
  /** Authorized failures published to the caller, counted apart from deliveries. */
  failures: number;
  outstanding: number;
}

interface Binding {
  readonly facts: ListingFacts;
  readonly reference: string;
  readonly expected: ListingExpectation;
  /** The binding and permission history captured before the binding's live check. */
  readonly history: Pick<ListingHistory, "binding" | "permission">;
}

const KEY_FIELDS = [
  "orgId",
  "ownerAccountId",
  "conversationId",
  "rootConversationId",
  "deviceId",
  "serviceId",
] as const satisfies readonly (keyof ListingExpectation)[];

const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function refused(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * The only errors a listing throws: a fresh parser `invalid` or a fixed refusal, never the
 * original error, its fields or its cause.
 */
function bare(error: unknown): IsolatedRpcError {
  return new IsolatedRpcError(
    error instanceof IsolatedRpcError && error.code === "invalid" ? "invalid" : "refused",
  );
}

/**
 * An authorized backend failure, rebuilt through the strict access error validator; anything
 * else, or an access error that fails validation, becomes the fixed refusal.
 */
function published(error: unknown): IsolatedRpcError | DeviceAccessError {
  if (error instanceof DeviceAccessError)
    try {
      return decodeDeviceAccessError({
        kind: "access",
        code: error.code,
        message: error.message,
        ...(error.details !== undefined && { details: error.details }),
      });
    } catch {
      // fall through to the fixed refusal
    }
  return bare(error);
}

/** The parent deadline and, for an embed, the viewer expiry, on the injected wall clock. */
function expired(facts: ListingFacts, now: number): boolean {
  return (
    !Number.isFinite(facts.deadline) ||
    !(facts.deadline > now) ||
    (facts.viewerExpiresAt !== undefined &&
      (!Number.isFinite(facts.viewerExpiresAt) || !(facts.viewerExpiresAt > now)))
  );
}

/** Copies the host facts before anything else reads them. */
function snapshotFacts(facts: ListingFacts): ListingFacts {
  const copy: ListingFacts = {
    entry: facts.entry,
    origin: facts.origin,
    invocation: facts.invocation,
    lane: facts.lane,
    role: facts.role,
    mode: facts.mode,
    extension: facts.extension,
    revision: facts.revision,
    orgId: facts.orgId,
    accountId: facts.accountId,
    ownerAccountId: facts.ownerAccountId,
    conversationId: facts.conversationId,
    rootConversationId: facts.rootConversationId,
    deviceId: facts.deviceId,
    service: facts.service,
    action: facts.action,
    deadline: facts.deadline,
    ...(facts.contribution !== undefined && { contribution: facts.contribution }),
    ...(facts.viewerRole !== undefined && { viewerRole: facts.viewerRole }),
    ...(facts.viewerExpiresAt !== undefined && { viewerExpiresAt: facts.viewerExpiresAt }),
  };
  return Object.freeze(copy);
}

/** The source checks: exact shape, the host's own object and agreement with the facts. */
function checkSource(source: ListingSource, facts: ListingFacts, now: number): void {
  if (
    ![
      facts.invocation,
      facts.lane,
      facts.extension,
      facts.revision,
      facts.orgId,
      facts.accountId,
      facts.ownerAccountId,
      facts.conversationId,
      facts.rootConversationId,
      facts.deviceId,
    ].every(id) ||
    facts.mode !== "org" ||
    (facts.role !== "api" && facts.role !== "worker") ||
    facts.action !== "loopbackPorts" ||
    // deviceServiceId would coerce a non-string such as ["browser"]
    typeof facts.service !== "string" ||
    // the acting account must own the exact conversation and its root
    facts.accountId !== facts.ownerAccountId ||
    expired(facts, now) ||
    // identity, never value equality: the host's own object
    typeof facts.origin !== "object" ||
    facts.origin === null ||
    // a source, tool call or caller that is not an object throws here and is refused
    source.origin !== facts.origin
  )
    refused();
  if (source.kind === "tool") {
    const call = source.toolCall;
    if (
      facts.entry !== "tool" ||
      Object.keys(source).length !== 3 ||
      Object.keys(call).length !== 4 ||
      call.orgId !== facts.orgId ||
      call.accountId !== facts.accountId ||
      call.conversationId !== facts.conversationId ||
      call.rootConversationId !== facts.rootConversationId ||
      facts.contribution !== undefined ||
      facts.viewerRole !== undefined ||
      facts.viewerExpiresAt !== undefined
    )
      refused();
    return;
  }
  if (source.kind !== "embed") refused();
  const caller = source.caller;
  if (
    facts.entry !== "http-unary" ||
    Object.keys(source).length !== 3 ||
    Object.keys(caller).length !== 8 ||
    caller.access !== "embed" ||
    caller.scope !== "org" ||
    caller.orgId !== facts.orgId ||
    caller.accountId !== facts.accountId ||
    caller.conversationId !== facts.conversationId ||
    !id(facts.contribution) ||
    caller.contribution !== facts.contribution ||
    facts.viewerRole === undefined ||
    caller.role !== facts.viewerRole ||
    caller.exp * 1000 !== facts.viewerExpiresAt
  )
    refused();
}

/** The live checks: revision, declarations, permission and the current scope. */
function checkLive(live: ListingLive, facts: ListingFacts): void {
  if (
    live.revision !== facts.revision ||
    !live.services.includes(facts.service) ||
    !live.loopbackDeclared ||
    !live.permissions.includes(DEVICE_LOOPBACK_PORTS_KEY) ||
    live.conversation?.orgId !== facts.orgId ||
    live.conversation.accountId !== facts.ownerAccountId ||
    live.conversation.rootConversationId !== facts.rootConversationId ||
    live.root?.accountId !== facts.ownerAccountId ||
    // the bound device is never inferred: a root without one (null) never matches
    live.root.deviceId !== facts.deviceId
  )
    refused();
}

/**
 * One invocation's listing state, owned by the host for that invocation only (no registry).
 * It binds at most one verified source and refuses every request that does not match it.
 *
 * Lifetime: one read at a time, its slot reserved before the first await. The parent's end
 * (success, failure, abort or expiry) seals the invocation synchronously: the reference stops
 * working before any asynchronous disposal, and a sealed invocation never reopens. Work already
 * started stays counted in `outstanding` until it actually settles, and its late result or error
 * never reaches the caller.
 */
export class LoopbackListing {
  readonly #host: ListingHost;
  readonly #facts: ListingFacts;
  readonly #parent: AbortSignal | undefined;
  // aborts the resolver signal of pending work when the invocation is sealed
  readonly #controller = new AbortController();
  #binding: Binding | undefined;
  #attempted = false;
  #sealed = false;
  #reading = false;
  readonly #counts: ListingCounts = {
    allocations: 0,
    entryRefusals: 0,
    resolverCalls: 0,
    lookupMismatches: 0,
    discards: 0,
    deliveries: 0,
    failures: 0,
    outstanding: 0,
  };

  /** `parent` is the parent invocation's signal: its abort seals this listing. */
  constructor(host: ListingHost, facts: ListingFacts, parent?: AbortSignal) {
    this.#host = host;
    this.#facts = snapshotFacts(facts);
    this.#parent = parent;
    if (parent?.aborted) this.seal();
    else parent?.addEventListener("abort", this.#onAbort, { once: true });
  }

  get counts(): Readonly<ListingCounts> {
    return { ...this.#counts };
  }

  /**
   * Ends the invocation when its parent succeeds, fails, aborts or expires. Synchronous and
   * idempotent: the reference is invalid from here on, pending work is told to stop, and its
   * accounting stays until it settles.
   */
  seal(): void {
    if (this.#sealed) return;
    this.#sealed = true;
    this.#binding = undefined;
    this.#parent?.removeEventListener("abort", this.#onAbort);
    this.#controller.abort(new IsolatedRpcError("refused"));
  }

  readonly #onAbort = () => this.seal();

  /** True while no binding replacement or permission narrowing happened since `history`. */
  #unchanged(history: Binding["history"], expected: ListingExpectation): boolean {
    const now = this.#host.history(expected);
    return now.binding === history.binding && now.permission === history.permission;
  }

  /** Seals on a reached deadline or viewer expiry; true while the invocation is still open. */
  #open(): boolean {
    if (!this.#sealed && expired(this.#facts, this.#host.now())) this.seal();
    return !this.#sealed;
  }

  /**
   * Binds the source once, after every source, deadline, declaration, owner, scope and live
   * permission check, and returns the opaque reference for this invocation's requests.
   */
  async bind(source: ListingSource): Promise<string> {
    try {
      if (this.#attempted || this.#sealed) refused();
      this.#attempted = true;
      const facts = this.#facts;
      checkSource(source, facts, this.#host.now());
      const serviceId = deviceServiceId(facts.extension, facts.service);
      const expected: ListingExpectation = Object.freeze({
        orgId: facts.orgId,
        ownerAccountId: facts.ownerAccountId,
        conversationId: facts.conversationId,
        rootConversationId: facts.rootConversationId,
        deviceId: facts.deviceId,
        serviceId,
      });
      const { binding: bindingChanges, permission } = this.#host.history(expected);
      const history = Object.freeze({ binding: bindingChanges, permission });
      checkLive(await this.#host.live({ ...expected, extension: facts.extension }), facts);
      if (!this.#open() || !this.#unchanged(history, expected)) refused();
      const reference = randomBytes(16).toString("hex");
      this.#binding = Object.freeze({ facts, reference, expected, history });
      this.#counts.allocations++;
      return reference;
    } catch (error) {
      this.#counts.entryRefusals++;
      throw bare(error);
    }
  }

  /**
   * One read for the bound invocation: the request must match the binding exactly. A read while
   * another is pending is refused at once; the pending one is not queued, cancelled or released.
   * The outcome reaches the caller only through `publish`, called synchronously right after the
   * final check (a promise result would reach the caller jobs later, possibly after a seal). The
   * returned promise settles with the work and rejects with a bare refusal when nothing was
   * published.
   */
  async read(
    request: unknown,
    call: ListingCall,
    signal: AbortSignal,
    publish: (outcome: ListingOutcome) => void,
  ): Promise<void> {
    // Synchronous up to the reservation: no await may come before it.
    if (typeof publish !== "function" || !this.#open() || this.#reading) {
      this.#counts.entryRefusals++;
      throw new IsolatedRpcError("refused");
    }
    this.#reading = true;
    this.#counts.outstanding++;
    try {
      await this.#read(request, call, signal, publish);
    } finally {
      this.#counts.outstanding--;
      this.#reading = false;
    }
  }

  async #read(
    request: unknown,
    call: ListingCall,
    signal: AbortSignal,
    publish: (outcome: ListingOutcome) => void,
  ): Promise<void> {
    let binding: Binding;
    try {
      const parsed = parseLoopbackPortsRequest(request);
      if (this.#binding === undefined) refused();
      binding = this.#binding;
      if (
        parsed.reference !== binding.reference ||
        parsed.service !== binding.facts.service ||
        LISTING_CALL_FIELDS.some((field) => call[field] !== binding.facts[field]) ||
        // the deadline and viewer expiry were checked synchronously by read()
        signal.aborted ||
        // a change known before the lookup refuses at entry, even after a restoration
        !this.#unchanged(binding.history, binding.expected)
      )
        refused();
      checkLive(
        await this.#host.live({ ...binding.expected, extension: binding.facts.extension }),
        binding.facts,
      );
      if (signal.aborted || !this.#open() || !this.#unchanged(binding.history, binding.expected))
        refused();
    } catch (error) {
      this.#counts.entryRefusals++;
      throw bare(error);
    }
    this.#counts.resolverCalls++;
    const { expected, facts } = binding;
    // changes to the selected grant rows are tracked from here through delivery
    const rows = this.#host.history(expected).rows;
    let raw: unknown = [];
    let failure: unknown;
    let failed = false;
    let mismatch = false;
    // the caller's signal may outlive this read: link it and release the link when it settles
    const linked = linkSignals([signal, this.#controller.signal]);
    try {
      const actual = await this.#host.resolveKey(expected, linked.signal);
      // Compare inside the lookup, before reading rows or returning an unattended empty list.
      if (
        KEY_FIELDS.some((field) => actual.key[field] !== expected[field]) ||
        typeof actual.unattended !== "boolean"
      )
        mismatch = true;
      else if (!actual.unattended) raw = await this.#host.readRows(expected, linked.signal);
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      linked.dispose();
    }
    if (mismatch) {
      this.#counts.lookupMismatches++;
      throw new IsolatedRpcError("refused");
    }
    // Malformed views are refused, never published or turned into an empty list.
    let result: ReturnType<typeof parseLoopbackPortsResult> = [];
    if (!failed)
      try {
        result = parseLoopbackPortsResult(raw);
      } catch {
        throw new IsolatedRpcError("invalid");
      }
    // Recheck scope, declarations and the live permission after the lookup.
    let live = false;
    try {
      checkLive(await this.#host.live({ ...expected, extension: facts.extension }), facts);
      live = true;
    } catch {
      // a refused recheck discards the result below
    }
    // Late success and late error alike: once sealed, aborted, expired, changed or no longer
    // authorized, nothing is delivered. The final check and publish run in one synchronous job,
    // with no await between them.
    const now = this.#host.now();
    if (
      !live ||
      signal.aborted ||
      !this.#open() ||
      !this.#unchanged(binding.history, expected) ||
      this.#host.history(expected).rows !== rows ||
      result.some((view) => !(Date.parse(view.expiresAt) > now))
    ) {
      this.#counts.discards++;
      throw new IsolatedRpcError("refused");
    }
    // A publish that throws counts nothing and the read rejects with the fixed refusal.
    try {
      publish(failed ? { ok: false, error: published(failure) } : { ok: true, views: result });
    } catch {
      throw new IsolatedRpcError("refused");
    }
    if (failed) this.#counts.failures++;
    else this.#counts.deliveries++;
  }
}
