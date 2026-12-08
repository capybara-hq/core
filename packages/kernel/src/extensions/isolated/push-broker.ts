import { createHash } from "node:crypto";
import {
  PUSH_LIMITS,
  type PushDeliveryEndpoint,
  type PushDeliveryResponse,
  pushDeliveryKey,
  pushExchangeKey,
} from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import { configFields } from "../../config/fields.js";
import { redactEscapedJson, sanitizePlacedCredential } from "../../ctx/credential-placement.js";
import { NetDeniedError } from "../../net/public-address.js";
import { untilAborted } from "../../until-aborted.js";
import { fieldLevels } from "../org-levels.js";
import type { CodecInvocation, CodecScope } from "./codecs/index.js";
import { type PushFetch, pushCredential } from "./push-credentials.js";
import { PUSH_BODY_BYTES, PUSH_HEADER_BYTES, preparePushTemplate } from "./push-template.js";
import { IsolatedRpcError } from "./rpc-frame.js";

type Grant = { signal: AbortSignal; generation: number };
type Token = { value: string; reflected?: string[]; expires: number };
type Flight = { task: Promise<Token>; abort: AbortController; waiters: number };

export class PushDeliveryBinding {
  confirmResponse?: () => Promise<void>;
  constructor(readonly open: () => string) {}
}

interface Options {
  revision: string;
  schema: z.ZodTypeAny;
  endpoints: readonly PushDeliveryEndpoint[];
  config(): unknown;
  retired: AbortSignal;
  authorize(key: string): Promise<Grant>;
  network(url: URL): Promise<boolean>;
  fetch: PushFetch;
  rewritten(): void;
  logRewrite?(): void;
  resetConnections?(): void;
  clock?: () => number;
  wallClock?: () => number;
}

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

function secretFields(credential: PushDeliveryEndpoint["credential"]): string[] {
  switch (credential.scheme) {
    case "bearer":
      return [credential.field];
    case "basic":
      return [credential.passwordField];
    case "apns-provider-token":
      return [credential.privateKeyField];
    case "google-service-account":
      return [credential.accountField];
  }
}

function valueFields(credential: PushDeliveryEndpoint["credential"]): string[] {
  switch (credential.scheme) {
    case "basic":
      return [credential.userField];
    case "apns-provider-token":
      return [credential.teamIdField, credential.keyIdField];
    default:
      return [];
  }
}

async function boundedResponse(
  response: Response,
  values: string[],
  signal: AbortSignal,
  rewritten: () => void,
): Promise<PushDeliveryResponse> {
  const sanitized = sanitizePlacedCredential(response, values, signal, rewritten, true);
  const headers = [...sanitized.headers];
  if (Buffer.byteLength(JSON.stringify(headers)) > PUSH_HEADER_BYTES) {
    await sanitized.body?.cancel().catch(() => {});
    return refuse();
  }
  const reader = sanitized.body?.getReader();
  if (!reader) return { status: sanitized.status, headers, body: "" };
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > PUSH_BODY_BYTES) return refuse();
      chunks.push(value);
    }
    signal.throwIfAborted();
    return {
      status: sanitized.status,
      headers,
      body: redactEscapedJson(Buffer.concat(chunks, length).toString("utf8"), values, rewritten),
    };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Host-only push authority for one revision, shared by its deployment worker lanes. */
export class PushBroker {
  private readonly endpoints: ReadonlyMap<string, PushDeliveryEndpoint>;
  private readonly cache = new Map<string, Token>();
  private readonly flights = new Map<string, Flight>();
  private readonly watched = new Map<string, { grant: Grant; unwatch(): void }>();
  private readonly now: () => number;
  private fingerprint: string | undefined;
  private configuration = new AbortController();

  constructor(private readonly options: Options) {
    const fields = new Map(configFields(options.schema).map(({ path, meta }) => [path, meta]));
    const levels = fieldLevels(options.schema);
    const valid = (field: string, secret: boolean) =>
      fields.has(field) &&
      levels.get(field.split(".")[0] ?? "") === "platform" &&
      (!secret || fields.get(field)?.secret === true);
    this.endpoints = new Map(
      options.endpoints.map((endpoint) => {
        if (
          !secretFields(endpoint.credential).every((field) => valid(field, true)) ||
          !valueFields(endpoint.credential).every((field) => valid(field, false))
        )
          return refuse();
        return [endpoint.id, endpoint];
      }),
    );
    this.now = options.clock ?? (() => performance.now());
    options.retired.addEventListener(
      "abort",
      () => {
        this.invalidate();
        for (const { unwatch } of this.watched.values()) unwatch();
        this.watched.clear();
      },
      { once: true },
    );
  }

  configChanged() {
    this.fingerprint = undefined;
    this.invalidate();
  }

  private invalidate() {
    this.configuration.abort(new IsolatedRpcError("refused"));
    this.configuration = new AbortController();
    this.cache.clear();
    for (const { abort } of this.flights.values()) abort.abort(new IsolatedRpcError("refused"));
    this.flights.clear();
    this.options.resetConnections?.();
  }

  private async lease(key: string): Promise<Grant> {
    let grant: Grant;
    try {
      grant = await this.options.authorize(key);
      grant.signal.throwIfAborted();
      this.options.retired.throwIfAborted();
    } catch {
      this.invalidate();
      return refuse();
    }
    const existing = this.watched.get(key);
    if (existing?.grant.generation !== grant.generation || existing.grant.signal.aborted) {
      if (existing) {
        existing.unwatch();
        this.invalidate();
      }
      const revoke = () => {
        this.watched.delete(key);
        this.invalidate();
      };
      grant.signal.addEventListener("abort", revoke, { once: true });
      this.watched.set(key, {
        grant,
        unwatch: () => grant.signal.removeEventListener("abort", revoke),
      });
    }
    return grant;
  }

  private config() {
    const value = this.options.config();
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(value ?? null))
      .digest("hex");
    if (this.fingerprint !== fingerprint) {
      if (this.fingerprint !== undefined) this.invalidate();
      this.fingerprint = fingerprint;
    }
    return { value, fingerprint };
  }

  private async derived(
    key: string,
    signal: AbortSignal,
    stale: AbortSignal,
    derive: (
      signal: AbortSignal,
    ) => Promise<{ value: string; ttlMs: number; reflected?: string[] }>,
  ): Promise<Token> {
    const cached = this.cache.get(key);
    if (cached && cached.expires > this.now()) return cached;
    this.cache.delete(key);
    let flight = this.flights.get(key);
    if (!flight) {
      if (this.flights.size >= 32) throw new IsolatedRpcError("overloaded");
      const abort = new AbortController();
      const shared = AbortSignal.any([abort.signal, stale]);
      const started = this.now();
      const created: Flight = {
        abort,
        waiters: 0,
        task: Promise.resolve()
          .then(async () => {
            const { ttlMs, ...token } = await derive(shared);
            shared.throwIfAborted();
            const entry = { ...token, expires: started + ttlMs };
            if (entry.expires > this.now()) this.cache.set(key, entry);
            return entry;
          })
          .finally(() => {
            if (this.flights.get(key) === created) this.flights.delete(key);
          }),
      };
      this.flights.set(key, created);
      flight = created;
    }
    flight.waiters++;
    try {
      return await untilAborted(flight.task, signal);
    } finally {
      if (--flight.waiters === 0 && this.flights.get(key) === flight) {
        this.flights.delete(key);
        flight.abort.abort(new IsolatedRpcError("cancelled"));
      }
    }
  }

  async deliver(
    codec: CodecInvocation<unknown, unknown>,
    requester: CodecScope,
    handle: unknown,
    template: unknown,
    caller: AbortSignal,
  ): Promise<PushDeliveryResponse> {
    try {
      if (
        requester.revision !== this.options.revision ||
        requester.role !== "worker" ||
        requester.mode !== "deployment" ||
        requester.orgId !== undefined ||
        typeof handle !== "string"
      )
        return refuse();
      const prepared = preparePushTemplate(template, this.endpoints);
      const binding = codec.resolveHandle(handle, requester);
      if (!(binding instanceof PushDeliveryBinding) || !codec.releaseHandle(handle, requester))
        return refuse();
      const { endpoint } = prepared;
      const key = pushDeliveryKey(endpoint);
      const exchange = pushExchangeKey(endpoint);
      if (!(await this.options.network(new URL(endpoint.origin)))) return refuse();
      if (
        endpoint.credential.scheme === "google-service-account" &&
        !(await this.options.network(new URL(endpoint.credential.exchange.origin)))
      )
        return refuse();
      const keys = exchange ? [key, exchange] : [key];
      const grants = await Promise.all(keys.map((key) => this.lease(key)));
      caller.throwIfAborted();
      codec.remainingMs();
      const { value, fingerprint } = this.config();
      const live = AbortSignal.any([
        this.configuration.signal,
        this.options.retired,
        ...grants.map(({ signal }) => signal),
      ]);
      const signal = AbortSignal.any([live, caller, codec.signal]);
      const active = () => {
        codec.remainingMs();
        signal.throwIfAborted();
      };
      active();
      const source = pushCredential(
        endpoint.credential,
        value,
        this.options.fetch,
        this.options.wallClock ?? Date.now,
      );
      const resolved =
        "value" in source
          ? { value: source.value, reflected: [] }
          : await this.derived(
              JSON.stringify([
                this.options.revision,
                key,
                fingerprint,
                grants.map(({ generation }) => generation),
              ]),
              signal,
              live,
              source.derive,
            );
      const recheck = async () => {
        const checked = await Promise.all(keys.map((key) => this.lease(key)));
        active();
        if (
          checked.some(({ generation }, index) => generation !== grants[index]?.generation) ||
          this.config().fingerprint !== fingerprint
        )
          return refuse();
      };
      await recheck();
      const token = binding.open();
      if (token.length === 0 || token.length > PUSH_LIMITS.tokenChars) return refuse();
      const request = prepared.request(
        token,
        resolved.value,
        "project" in source ? source.project : undefined,
      );
      const reflected = [...request.reflected, ...source.reflected, ...(resolved.reflected ?? [])];
      const response = await this.options.fetch(request.url, { ...request.init, signal }, (raw) => {
        let logged = false;
        return boundedResponse(raw, reflected, signal, () => {
          this.options.rewritten();
          if (!logged) {
            logged = true;
            this.options.logRewrite?.();
          }
        });
      });
      await recheck();
      binding.confirmResponse = async () => {
        live.throwIfAborted();
        const checked = await Promise.all(keys.map((key) => this.lease(key)));
        live.throwIfAborted();
        if (checked.some(({ generation }, index) => generation !== grants[index]?.generation))
          return refuse();
      };
      return response;
    } catch (error) {
      if (error instanceof NetDeniedError && error.code === "egress.proxy_unsupported")
        throw new IsolatedRpcError("proxy_unsupported");
      if (error instanceof IsolatedRpcError) throw error;
      // OpenSSL, parser, TLS and HTTP errors can contain credential or registration bytes.
      return refuse();
    }
  }
}
