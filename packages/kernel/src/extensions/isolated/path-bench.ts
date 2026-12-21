import { channel } from "node:diagnostics_channel";
import { PassThrough } from "node:stream";
import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { isolatedConfigFingerprint } from "../effective-config.js";
import { type GrantEpochView, IsolatedInvocationGrants } from "./authorization.js";
import type { ExtensionSandbox, SandboxBackend } from "./backend.js";
import { createIsolatedBroker } from "./broker.js";
import {
  ISOLATED_STAGE_DIAGNOSTICS,
  ISOLATED_START_DIAGNOSTICS,
  type IsolatedStageDiagnostic,
  type LaneStartSample,
} from "./diagnostics.js";
import { configJson } from "./lane-config.js";
import { type Invocation, IsolatedExtensionQuota, IsolatedLanes } from "./lanes.js";
import { pgBorrowBenchmark } from "./pg-multiplexer.js";
import { IsolatedRpcPeer, MAX_ISOLATED_RPC_IN_FLIGHT } from "./rpc.js";

/**
 * The `path` benchmarks of the hardware-derived expectations (#1519, capacity design §1 item 2):
 * each platform component a judged call runs, alone, with its real kernel code and its I/O
 * replaced by an in-process answer. Isolation load harness only: the host never calls this.
 * Each sample returns the component's time in milliseconds; setup and teardown are not timed.
 *
 * What each one runs, and what it leaves out (the I/O the chain probe carries):
 * - `preflight`: the quota's preflight slot and a cached grant's admission
 *   (`IsolatedExtensionQuota.admitPreflight`, `IsolatedInvocationGrants.issue` on a cached entry);
 * - `grant-check`: a cold grant admission, its PostgreSQL read answered at once;
 * - `config-fingerprint`: a call's config version key on its lane (`IsolatedLaneConfig`): the
 *   key-sorted JSON, its size check and the HMAC fingerprint, for the `isolation-load`
 *   connector's config (it declares none);
 * - `admission`: the supervisor's fair queue and lane admission of a call on a warm lane (the
 *   `admission` stage of a traced invocation on an in-process lane);
 * - `kv-handler`: the broker's `kv.get` and `kv.set` handlers in turn, `ctx.kv` answering at once;
 * - `net-handler`: the broker's `net.fetch` and two `net.read` handlers in turn, as the recorded
 *   warm call makes them (the body, then its end), `ctx.net` answering at once with a small body
 *   (its client and egress check are not run);
 * - `multiplexer-borrow`: one backend borrow, prelude and release in the real backend pool, the
 *   backend's socket answering the prelude in process;
 * - `supervisor-lane-start`: the supervisor's work to start a serving lane, to `initialize`
 *   returning, with the sandbox start replaced by an in-process child.
 */

export type PathBenchComponent =
  | "preflight"
  | "admission"
  | "kv-handler"
  | "net-handler"
  | "multiplexer-borrow"
  | "grant-check"
  | "config-fingerprint"
  | "supervisor-lane-start";

export interface PathBench {
  sample(index: number): Promise<number>;
  close(): Promise<void>;
}

const ORG = "00000000-0000-4000-8000-0000000000aa";
const PLUGIN = "isolation-path-bench";
const REVISION = { plugin: PLUGIN, orgId: ORG };
const EPOCH: GrantEpochView = {
  start() {},
  fresh: () => "path-bench",
  ensureFresh: async () => "path-bench",
};
const allowed = async () => true;
const time = async (run: () => Promise<unknown>): Promise<number> => {
  const started = performance.now();
  await run();
  return performance.now() - started;
};

function preflightBench(): PathBench {
  const quota = new IsolatedExtensionQuota();
  const grants = new IsolatedInvocationGrants(EPOCH, 64);
  const instance = new AbortController();
  let cached: Promise<unknown> | undefined;
  return {
    async sample() {
      cached ??= grants
        .issue(REVISION, allowed, undefined, instance.signal)
        .then((g) => g?.release());
      await cached;
      return time(async () => {
        const slot = quota.admitPreflight(ORG, "api", false, "member");
        const release = slot instanceof Promise ? await slot : slot;
        const grant = await grants.issue(REVISION, allowed, undefined, instance.signal);
        release();
        grant?.release();
      });
    },
    async close() {
      instance.abort();
    },
  };
}

function grantCheckBench(): PathBench {
  const grants = new IsolatedInvocationGrants(EPOCH, 64);
  return {
    async sample() {
      // a new instance holds no cached grant: the admission checks it
      const instance = new AbortController();
      try {
        return await time(async () => {
          (await grants.issue(REVISION, allowed, undefined, instance.signal))?.release();
        });
      } finally {
        instance.abort();
      }
    },
    async close() {},
  };
}

function configFingerprintBench(): PathBench {
  return {
    sample: () => time(async () => isolatedConfigFingerprint(ORG, configJson(undefined))),
    async close() {},
  };
}

function brokerBench(kind: "kv" | "net"): PathBench {
  const body = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}');
  const ctx = {
    kv: { get: async () => '{"calls":17}', set: async () => {} },
    net: { fetch: async () => new Response(body, { status: 200 }) },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const broker = createIsolatedBroker({
    ctx: ctx as never,
    plugin: PLUGIN,
    effects: () => ({}) as never,
    keys: () => ({}) as never,
    current: () => true,
    network: allowed,
  });
  const live = new AbortController();
  let scope: Invocation | undefined;
  let handle: unknown;
  const fresh = (): Invocation => ({
    orgId: ORG,
    role: "api",
    mode: "org",
    signal: live.signal,
    cleanup: new Set(),
  });
  const endScope = async () => {
    const cleanup = (scope as { cleanup?: Set<() => Promise<unknown> | undefined> } | undefined)
      ?.cleanup;
    for (const close of cleanup ?? []) await close();
    scope = undefined;
  };
  const request = {
    method: "POST",
    headers: [["content-type", "application/json"]],
    body: Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call"}').toString("base64"),
  };
  return {
    async sample(index) {
      // kv: get, set; net: fetch, read (the body), read (its end)
      const step = index % (kind === "kv" ? 2 : 3);
      if (step === 0) {
        await endScope();
        scope = fresh();
      }
      const call = scope as Invocation;
      if (kind === "kv")
        return time(() =>
          step === 0
            ? broker("broker.kv.get", ["isolation-load:member-17"], call, live.signal)
            : broker(
                "broker.kv.set",
                ["isolation-load:member-17", '{"calls":18}', { ttlSeconds: 300 }],
                call,
                live.signal,
              ),
        );
      if (step === 0)
        return time(async () => {
          const response = (await broker(
            "broker.net.fetch",
            ["http://10.0.0.1:41000/mcp", request],
            call,
            live.signal,
          )) as { stream?: unknown };
          handle = response.stream;
        });
      return time(() => broker("broker.net.read", [handle], call, live.signal));
    },
    async close() {
      await endScope();
      live.abort();
    },
  };
}

function borrowBench(): PathBench {
  const bench = pgBorrowBenchmark();
  return {
    sample: () => time(() => bench.borrow(ORG)),
    async close() {
      bench.close();
    },
  };
}

const MANIFEST = { name: PLUGIN } as StaticExtensionManifest;

/** An in-process child that answers the start protocol and every invocation at once. */
async function inProcessSandbox(): Promise<ExtensionSandbox> {
  const input = new PassThrough();
  const output = new PassThrough();
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const peer = new IsolatedRpcPeer(input, output, {
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT },
    onClose: () => finish(),
    handle: async (method, payload) => {
      if (method === "initialize") {
        const init = payload as { nonce: string };
        return { nonce: init.nonce, manifest: MANIFEST, callbacks: [] };
      }
      return null;
    },
  });
  return {
    input,
    output,
    stderr: new PassThrough(),
    exited,
    close: async () => {
      peer.close();
    },
  };
}

/** Every lane's sandbox in process: nothing to probe, sweep, read or retire. */
const IN_PROCESS_BACKEND: SandboxBackend = {
  kind: "engine",
  probe: async () => ({ ok: true }),
  start: inProcessSandbox,
  capacity: () => undefined,
  sweep: async () => {},
  stop: () => {},
  endSession: async () => {},
};

function supervisor(): { lanes: IsolatedLanes; stop: AbortController } {
  const stop = new AbortController();
  const lanes = new IsolatedLanes({
    entry: "index.js",
    manifest: MANIFEST,
    backend: IN_PROCESS_BACKEND,
    session: "path-bench",
    // the in-process sandbox stages nothing
    package: { root: "/path-bench", files: new Map() },
    credential: {
      login: "path_bench",
      url: "postgresql://path_bench@localhost/path_bench",
      database: "path_bench",
      schema: "plugin_path_bench",
      source: { current: () => ({ revision: 0, password: "" }), recover: async () => undefined },
    },
    databaseTimeouts: { statementMs: 60_000, idleInTransactionMs: 30_000 },
    socketDir: "/path-bench",
    rls: "off",
    signal: stop.signal,
    quota: new IsolatedExtensionQuota(),
    revision: "path-bench",
    cleanupFault: () => {},
    broker: async () => null,
  });
  return { lanes, stop };
}

const deploymentCall = (diagnosticCallId?: string): Invocation => ({
  mode: "deployment",
  role: "api",
  ...(diagnosticCallId !== undefined && { diagnosticCallId }),
});

async function admissionBench(): Promise<PathBench> {
  const { lanes, stop } = supervisor();
  await lanes.register();
  // the first call starts the lane: every sample after it is admitted on a warm lane
  await lanes.invoke("run", [], deploymentCall());
  const stages = channel(ISOLATED_STAGE_DIAGNOSTICS);
  let last: number | undefined;
  const observe = (event: unknown) => {
    const stage = event as IsolatedStageDiagnostic;
    if (stage.callId === "path-bench" && stage.stage === "admission")
      last = stage.endedAt - stage.startedAt;
  };
  stages.subscribe(observe);
  return {
    async sample() {
      last = undefined;
      await lanes.invoke("run", [], deploymentCall("path-bench"));
      if (last === undefined) throw new Error("The admission stage was not traced");
      return last;
    },
    async close() {
      stages.unsubscribe(observe);
      stop.abort();
      await lanes.close();
    },
  };
}

function laneStartBench(): PathBench {
  const starts = channel(ISOLATED_START_DIAGNOSTICS);
  let last: number | undefined;
  const observe = (event: unknown) => {
    const start = event as LaneStartSample;
    if (start.kind === "serving") last = start.milliseconds;
  };
  starts.subscribe(observe);
  return {
    async sample() {
      // a supervisor of its own: a fresh quota, so no start rate applies across samples
      const { lanes, stop } = supervisor();
      try {
        await lanes.register();
        last = undefined;
        await lanes.invoke("run", [], deploymentCall());
        if (last === undefined) throw new Error("The serving lane start was not traced");
        return last;
      } finally {
        stop.abort();
        await lanes.close();
      }
    },
    async close() {
      starts.unsubscribe(observe);
    },
  };
}

/** Opens every benchmark; the caller samples each and closes it. */
export async function openPathBenches(): Promise<Record<PathBenchComponent, PathBench>> {
  return {
    preflight: preflightBench(),
    "grant-check": grantCheckBench(),
    "config-fingerprint": configFingerprintBench(),
    admission: await admissionBench(),
    "kv-handler": brokerBench("kv"),
    "net-handler": brokerBench("net"),
    "multiplexer-borrow": borrowBench(),
    "supervisor-lane-start": laneStartBench(),
  };
}
