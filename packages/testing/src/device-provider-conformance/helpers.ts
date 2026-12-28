import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { get } from "node:http";
import {
  assertDeviceProviderDeclarations,
  type DeviceProvider,
  deviceExecTag,
  type ExecResult,
  isSandboxGoneError,
  type OperationRules,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { type CaseEnv, ProbeReadError, type RunEnv, WAIT_MS } from "./types.js";

export const signal = () => AbortSignal.timeout(WAIT_MS + 10_000);
export const newTag = () => deviceExecTag(Date.now(), randomUUID());

export const waitTick = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Polls `check` until it returns a value other than undefined; throws after `withinMs`. */
export async function until<T>(
  what: string,
  check: () => Promise<T | undefined>,
  withinMs = WAIT_MS,
): Promise<T> {
  const deadline = Date.now() + withinMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await check();
      if (v !== undefined) return v;
    } catch (e) {
      if (e instanceof ProbeReadError) throw e;
      last = e;
    }
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await waitTick();
  }
}

/** A curl that prints the response body. */
export const curlBody = (url: string, maxSeconds: number) => `curl -sS -m ${maxSeconds} '${url}'`;

/** {@link curlBody} ignoring the proxy variables (a bypass probe). */
export const curlBodyNoProxy = (url: string, maxSeconds: number) =>
  `curl --noproxy '*' -sS -m ${maxSeconds} '${url}'`;

/**
 * An HTTP/1.0 `GET /` over a raw TCP connection from node, printing whatever the peer answered (a
 * bypass probe: no proxy variables; a transparent proxy that accepts the connection and refuses
 * the request does not count as reached, since only the target's own body does).
 */
export const rawHttp = (host: string, port: number) =>
  `node -e "const s=require('net').connect({host:'${host}',port:${port}});let b='';` +
  `s.setTimeout(3000);s.on('connect',()=>s.write('GET / HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n'));` +
  `s.on('data',(d)=>{b+=d});const done=(c)=>{process.stdout.write(b);process.exit(c)};` +
  `s.on('end',()=>done(0));s.on('error',()=>done(3));s.on('timeout',()=>done(4))"`;

/** Whether the target itself answered: what came back holds its `token`. */
export const answered = (r: ExecResult, token: string) => r.stdout.includes(token);

export const succeeded = (r: ExecResult, token: string) =>
  r.exitCode === 0 && !r.timedOut && answered(r, token);

export const output = (r: ExecResult) =>
  `exit ${r.exitCode}, stdout ${JSON.stringify(r.stdout)}, stderr ${JSON.stringify(r.stderr)}`;

export const urlHost = (host: string) => (host.includes(":") ? `[${host}]` : host);

/** What a harness-side `GET /` of `host:port` gets, or null when nothing answers. */
export function harnessGet(
  host: string,
  port: number,
): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const req = get({ host, port, path: "/", timeout: 5_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        body += d;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", () => resolve(null));
    });
    req.once("error", () => resolve(null));
    req.once("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

/**
 * The positive control of a probe that runs `node`: `node -e 0` must exit 0 in the same exec
 * environment, so a refusal below is never just a missing program (exit 127).
 */
export async function requireNode(env: RunEnv, extra?: Partial<OperationRules>): Promise<void> {
  const r = await env.exec("node -e 0", extra);
  assert.equal(r.exitCode, 0, `node is required in the device for this probe: ${output(r)}`);
}

export const scoped = ({ mode }: CaseEnv) => mode === "scoped";
export const allowlist = ({ declarations }: CaseEnv) =>
  declarations.egressAllowlist && !declarations.owner;

/** Asserts that `call` rejects with an error `is` accepts. */
export async function expectRejects(
  what: string,
  call: () => Promise<unknown>,
  is: (e: unknown) => boolean,
  expected: string,
): Promise<void> {
  let error: unknown;
  try {
    await call();
  } catch (e) {
    error = e;
  }
  assert(
    is(error),
    `${what} must throw ${expected}, got ${error === undefined ? "success" : String(error)}`,
  );
}

/** Makes the case's instance gone through the harness hook (default: `destroy`). */
export async function makeGone(env: RunEnv): Promise<void> {
  if (env.opts.makeGone !== undefined) await env.opts.makeGone(env.h, env.provider);
  else await env.provider.destroy(env.h, signal(), null);
}

/** The text of a file in the instance, or "" when it does not exist. */
export async function readText(env: RunEnv, path: string): Promise<string> {
  const f = await env.provider.readFile(
    env.h,
    { path, maxBytes: 65_536, rules: env.rules() },
    signal(),
  );
  return f === null ? "" : new TextDecoder().decode(f.data);
}

/** @internal Read in-process status evidence for a controlled command. */
export async function readExecStatus(
  provider: Pick<DeviceProvider, "backgroundStatus">,
  h: SandboxHandle,
  tag: string,
  timeoutNotBefore?: number,
) {
  const raw = await provider.backgroundStatus(h, { tag }, signal());
  try {
    const status = parseOpResult("backgroundStatus", raw);
    // The wire shape alone cannot distinguish a lost exit from a real timeout.
    // Only the controlled timeout probe supplies a deadline.
    if (
      "timedOut" in raw &&
      (status.timedOut !== true ||
        timeoutNotBefore === undefined ||
        performance.now() < timeoutNotBefore)
    )
      throw new Error("timedOut without a confirmed command timeout");
    return status;
  } catch (error) {
    // A later valid poll must never mask invalid evidence from an earlier one.
    throw new ProbeReadError(`invalid backgroundStatus: ${String(error)}`);
  }
}

/** The state `backgroundStatus` answers for `tag`. */
export const stateOf = async (env: RunEnv, tag: string) =>
  (await readExecStatus(env.provider, env.h, tag)).state;

export const isRefusal = (e: unknown) =>
  e instanceof Error &&
  !isSandboxGoneError(e) &&
  e.name !== "TimeoutError" &&
  e.name !== "AbortError";

/** Compare exact arrays as sets, retaining duplicate entries so they fail the comparison. */
export function assertKill(
  result: Awaited<ReturnType<DeviceProvider["kill"]>>,
  killed: string[],
  stopped: string[],
  when: string,
) {
  for (const [key, expected] of [
    ["killed", killed],
    ["stopped", stopped],
  ] as const) {
    assert(Array.isArray(result[key]), `${when}: missing ${key}`);
    assert.deepEqual([...result[key]].sort(), [...expected].sort(), `${when}: wrong ${key}`);
  }
}

export function checkedProvider(env: CaseEnv): DeviceProvider {
  const provider = env.opts.provider();
  assert.deepEqual(
    assertDeviceProviderDeclarations(provider.declarations),
    env.declarations,
    "provider declarations do not match the expected harness profile",
  );
  return provider;
}
