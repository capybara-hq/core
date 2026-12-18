import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";

export const ISOLATED_NET_FETCH_DIAGNOSTICS = "capybara.isolation.netFetch";

/**
 * One brokered `net.fetch` of a traced isolated call, on the host wall clock (#1519). It runs from
 * the broker handler's entry (`startedAt`) to the Response or the failure reaching the broker
 * (`endedAt`); the body is read later by `net.read` callbacks, traced as callbacks. In order:
 * - `startedAt` to `checkStartedAt`: the broker's argument parsing, credential claims and egress
 *   policy, then `ctx.net`'s destination authorization (the org's allowances, private endpoints);
 * - `checkStartedAt` to `checkedAt`: the egress check, the URL and scheme rules, the proxy decision
 *   and the address resolution (`lookups` real DNS resolutions; none for an IP literal, a proxied
 *   host or a test-mapped one) with every address checked;
 * - `checkedAt` to `requestStartedAt`: the client checkout and undici until it wrote the request
 *   on a socket, which includes opening that socket when it was new;
 * - `requestStartedAt` to `headersAt`: the upstream's response headers.
 * `connects` counts the sockets opened in this fetch's async context (`connectMs` their TCP and
 * TLS time, summed); `reused` counts requests written on a socket this fetch did not open. A null
 * mark was never reached (a refusal or failure before it). With `retry` the marks are the first
 * attempt's and the counts sum every attempt. Diagnostics only.
 */
export interface IsolatedNetFetchDiagnostic {
  callId: string;
  startedAt: number;
  checkStartedAt: number | null;
  checkedAt: number | null;
  lookups: number;
  requestStartedAt: number | null;
  headersAt: number | null;
  connects: number;
  connectMs: number;
  reused: number;
  endedAt: number;
  ok: boolean;
}

/** The pending trace a fetch fills in while it runs. */
export type NetFetchTrace = Omit<IsolatedNetFetchDiagnostic, "endedAt" | "ok">;

export const isolationNetFetchDiagnostics = channel(ISOLATED_NET_FETCH_DIAGNOSTICS);

const netFetchContext = new AsyncLocalStorage<NetFetchTrace>();

const wallClock = () => performance.timeOrigin + performance.now();

/** The host wall clock in milliseconds, as the load harness reads it. */
export const netTraceClock = wallClock;

/**
 * Runs one brokered `net.fetch`, tracing it when a subscriber listens and the call carries a
 * diagnostic call id. Without either nothing is allocated and the clock is not read.
 */
export function tracedNetFetch<T>(callId: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!isolationNetFetchDiagnostics.hasSubscribers || callId === undefined) return run();
  const trace: NetFetchTrace = {
    callId,
    startedAt: wallClock(),
    checkStartedAt: null,
    checkedAt: null,
    lookups: 0,
    requestStartedAt: null,
    headersAt: null,
    connects: 0,
    connectMs: 0,
    reused: 0,
  };
  // A copy: a socket opened later in this context (a queued request) changes nothing published.
  const publish = (ok: boolean) =>
    isolationNetFetchDiagnostics.publish({
      ...trace,
      endedAt: wallClock(),
      ok,
    } satisfies IsolatedNetFetchDiagnostic);
  return netFetchContext.run(trace, run).then(
    (value) => {
      publish(true);
      return value;
    },
    (error: unknown) => {
      publish(false);
      throw error;
    },
  );
}

/** The trace of the brokered fetch running in this async context, only while one is traced. */
export function netFetchTrace(): NetFetchTrace | undefined {
  return isolationNetFetchDiagnostics.hasSubscribers ? netFetchContext.getStore() : undefined;
}
