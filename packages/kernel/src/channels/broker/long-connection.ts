import { setTimeout as delay } from "node:timers/promises";
import { channelCredentialKey, LARK_SOCKET_PROFILE as lark } from "@capybara-hq/plugin-sdk";
import { recordChannelFailure } from "../../infra/metrics/kernel-metrics.js";
import type { linkSignals } from "../../linked-signal.js";
import { discover, serve } from "../lark-socket.js";
import {
  deny,
  type Environment,
  type Fields,
  field,
  type RecordEvent,
  read,
  type Scheme,
} from "./shared.js";

export type BrokerFetch = (
  url: URL,
  signal: AbortSignal,
  method: string,
  body?: Fields | FormData | Buffer,
  bearer?: string,
  publicOnly?: boolean,
) => Promise<Response>;

export interface LongConnectionDeps {
  env: Environment;
  c: Fields;
  deployment: Fields;
  lifetime: ReturnType<typeof linkSignals>;
  authorize: (scheme: Scheme) => Promise<void>;
  bindGrant: (key: string) => Promise<void>;
  fetch: BrokerFetch;
}

function resolveLarkDiscoveryRoot(deployment: Fields, fixture: Environment["fixture"]): string {
  const root = deployment.apiUrl ?? lark.larkOrigin;
  if (typeof root !== "string") throw new Error("socket_destination_invalid");
  if (fixture) {
    if (fixture.plugin !== "lark" || fixture.origin !== root)
      throw new Error("socket_destination_invalid");
    return root;
  }
  if (root !== lark.larkOrigin && root !== lark.feishuOrigin)
    throw new Error("socket_destination_invalid");
  return root;
}

async function discoverLarkSession(
  deps: LongConnectionDeps,
  root: string,
  live: AbortSignal,
): Promise<ReturnType<typeof discover> | undefined> {
  const { env, c, fetch } = deps;
  const fixture = env.fixture;
  let response: Response;
  try {
    response = await fetch(
      new URL(lark.discoveryPath, root),
      live,
      lark.method,
      { AppID: field(c, "appId"), AppSecret: field(c, "appSecret") },
      undefined,
      !fixture,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return deny();
    }
  } catch {
    if (env.signal.aborted) return undefined;
    throw new Error("socket_discovery_failed");
  }
  const value = await read(response, 65536).catch(() => {
    throw new Error("socket_response_invalid");
  });
  return discover(root, value, fixture?.origin);
}

async function dialAndServeLark(
  deps: LongConnectionDeps,
  session: ReturnType<typeof discover>,
  live: AbortSignal,
  current: () => Promise<void>,
  deliver: (data: Uint8Array, live: AbortSignal) => Promise<void>,
  record?: RecordEvent,
): Promise<string> {
  const { env, c } = deps;
  let reason = "socket_dial_failed";
  try {
    if (!env.net.websocket) return deny();
    const ws = await env.net.websocket(
      session.target.href,
      {
        orgId: env.org,
        signal: live,
        redirect: lark.redirect,
        ...(!env.fixture && { publicOnly: true }),
      },
      undefined,
      live,
    );
    reason = "socket_frame_invalid";
    await serve(
      ws,
      session,
      c,
      async (body) => {
        await current();
        try {
          await deliver(body, live);
        } finally {
          await current();
        }
      },
      live,
      async (refusal) => {
        await current();
        if (!record) return deny();
        await record(refusal);
        recordChannelFailure(refusal.reason);
        await current();
      },
      () => recordChannelFailure("socket_unknown_frame"),
    );
    return "socket_closed";
  } catch (e) {
    // Only re-create known reasons. Transport errors can carry ticket material.
    if (
      e instanceof Error &&
      (e.message === "socket_address_unpinned" || e.message === "socket_response_invalid")
    )
      throw new Error(e.message);
    return reason;
  }
}

/**
 * This path belongs to the gateway, outside the RPC invocation. The child
 * gets one short webhook invocation per sanitized event, even on a long lease.
 */
export async function runLarkLongConnection(
  deps: LongConnectionDeps,
  deliver: (data: Uint8Array, live: AbortSignal) => Promise<void>,
  record?: RecordEvent,
): Promise<void> {
  const { env, c, deployment, lifetime, authorize, bindGrant } = deps;
  const current = async () => {
    try {
      if (env.operation !== "channel.connect") return deny();
      await authorize("lark-socket");
      await authorize("lark-tenant");
      if (c.encryptKey || c.verificationToken) {
        const event = env.declarations.find((d) => d.scheme === "lark-event");
        if (!event) return deny();
        await bindGrant(channelCredentialKey(event));
      }
    } catch {
      lifetime.abort();
      throw new Error("socket_grant_refused");
    }
  };
  let retries = 0;
  for (;;) {
    await current();
    const root = resolveLarkDiscoveryRoot(deployment, env.fixture);
    const live = lifetime.signal;
    const session = await discoverLarkSession(deps, root, live);
    if (!session) return;
    await current();
    const started = Date.now();
    const reason = await dialAndServeLark(deps, session, live, current, deliver, record);
    if (env.signal.aborted) return;
    await current();
    const { ReconnectCount, ReconnectNonce, ReconnectInterval } = session.policy;
    if (Date.now() - started > 60000) retries = 0;
    if (retries >= (ReconnectCount < 0 ? 5 : Math.min(5, ReconnectCount))) throw new Error(reason);
    const wait = retries++ === 0 ? Math.random() * ReconnectNonce : ReconnectInterval;
    await delay(Math.max(100, wait * 1000), undefined, { signal: live }).catch(() => {});
    if (env.signal.aborted) return;
  }
}
