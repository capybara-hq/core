import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { get } from "node:http";
import { posix } from "node:path";
import {
  assertDeviceProviderDeclarations,
  classifyAddress,
  type DeviceProvider,
  type DeviceProviderDeclarations,
  deviceExecTag,
  type ExecRequest,
  type ExecResult,
  isFileSystemGoneError,
  isSandboxGoneError,
  isSandboxScopeDeniedError,
  isStaleFenceError,
  type OperationRules,
  parseExecResult,
  rootsOf,
  type SandboxHandle,
  type SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterAll, describe, it } from "vitest";
/**
 * The `device-provider@2` conformance suite (device model simplification design §6.4): what every
 * provider must refuse and keep, whatever its backend. It drives the provider directly, as the
 * kernel's `SandboxService` does, and validates every exec result with `parseExecResult`.
 *
 * **Command identity.** Each new command has a UUIDv7. Keep it stable across repeated starts,
 * status, tail and kill. These cases exercise fresh tags in retained history. A provider that
 * evicts completed records must durably advance its monotonic issue-time watermark before
 * eviction. A missing tag at or below that watermark answers `too_old` (outcome uncertain, never
 * rerun). Only proof that a command never started permits `unknown`. Provider-specific tests
 * exercise actual eviction and clock rollback. A durable kill prevents delayed starts even
 * after a provider restart. Only `stopped` acknowledges cancellation, never `too_old`.
 *
 * **Bypass probes.** Some cases try what a command could do without cooperating with the
 * provider: a program that writes a file the command text does not name, a request that ignores
 * the proxy variables (`curl --noproxy '*'`), a raw TCP connect. Only real confinement refuses
 * them. A test fixture that enforces the rules by policy (device-fake) runs the suite with
 * `policyFixture: true`, which skips the bypass probes with the reason "policy fixture: not proof
 * of conformance". **A provider is conformant only when it passes the suite without
 * `policyFixture`.**
 *
 * **Where it runs.** Every wait is bounded inside the suite (polling, never a fixed sleep), and the
 * suite sets no per-test timeouts: a real provider (containers, a remote sandbox) runs it in the
 * container test project, whose timeouts fit real processes.
 */

/** What {@link runDeviceProviderConformance} and {@link collectFailures} run against. */
export interface DeviceProviderConformanceOptions {
  /** The describe block's name (default `device-provider@2 conformance`). */
  name?: string;
  /**
   * A provider. Every call must construct a new object that shares no in-memory state with the
   * objects made before (the restart case uses a second object as a restarted provider). Called
   * once per applicable case and again for restart checks, never at registration.
   */
  provider: () => DeviceProvider;
  /**
   * Expected capabilities, pinned independently by the harness. Every provider object must
   * match this profile, including the new object created for the restart check.
   */
  declarations: DeviceProviderDeclarations;
  /**
   * Makes the case's instance definitely gone (default: `provider.destroy(h, signal, null)`), for
   * the gone cases. Required for E2B, where the instance and file system share one VM.
   * Destroy the entire file system and await confirmed destruction before returning.
   */
  makeGone?: (h: SandboxHandle, provider: DeviceProvider) => Promise<void>;
  /**
   * A running instance of a fresh device on `provider` (the one the case uses), created with
   * `rules` (pass them to `create`: they are the instance's network baseline, and the instance
   * network cases depend on it), and how to remove it again (also after the case destroyed the
   * instance). Use create fence token 1. The suite overwrites any provider-returned
   * network fence. The replacement probe provisions its own retained file system.
   */
  handle: (
    provider: DeviceProvider,
    args: { rules: OperationRules },
  ) => Promise<{ h: SandboxHandle; dispose(): Promise<void> }>;
  /**
   * A reachable private-range HTTP server answering any `GET /` with a 2xx and a body that holds
   * `token` (a request counts as reached only when the token comes back, so a proxy's own refusal
   * page never counts), provided by the test harness behind the provider (what a private host on
   * the device's network is), or why the harness has none (shown as the skip reason of the
   * private host cases).
   */
  privateTarget?: { host: string; port: number; token: string } | { unavailable: string };
  /**
   * The provider's documented refusal of a private address, matched against the refused command's
   * output; required with `privateTarget` when the provider does not declare `privateHosts`.
   */
  privateRefusal?: RegExp;
  /**
   * A responder the harness places where the provider would reach cloud metadata (for example the
   * metadata address routed to a harness container), answering any `GET /` with a 2xx and a body
   * equal to `token`. With it, `metadata refusal verified against a responder` first checks from
   * the harness that the responder answers so (else the case fails as a harness error), then that
   * no probe in the device gets the token back; without it that case is skipped (with no
   * responder there, "not reached" proves nothing).
   */
  metadataTarget?: {
    host: string;
    port: number;
    token: string;
    /** For a responder reachable only from an isolated harness namespace. */
    control?: () => Promise<{ status: number; body: string }>;
  };
  /** Only for the E2B profile, pinned by its own harness (design §6.5). */
  e2b?: {
    /** Read the VM state independently of the provider, without resuming it. */
    assertPaused(h: SandboxHandle): Promise<void>;
    /** Report a validated residual separately from passed and skipped probes. */
    reportResidual(name: string): void;
  };
  /**
   * Text the pages of `example.com` and `example.org` hold (default `Example Domain`, what both
   * serve): an allowlist probe counts as reached only when it comes back, so a proxy's refusal
   * page never counts. A harness that maps those names to its own server answers it. It must not
   * contain `'` (the probes put it in a single-quoted shell pattern).
   */
  publicMarker?: string;
  /**
   * Direct HTTP control for the off-allowlist probe. Defaults to example.org:80 with publicMarker.
   * The harness must reach a 2xx response containing token. Real providers need a public target
   * outside example.com. The policy fixture uses its own local responder in the suite self-test.
   */
  directPublicTarget?: { host: string; port: number; token: string };
  /**
   * Measurement slack for the cut case, in ms (default {@link CUT_ALLOWANCE_MS}): how long after
   * the narrowing call returned the harness may still observe the connection, to absorb FIN
   * reordering or retransmission between the provider and where the harness watches (a remote
   * provider reached over the internet, such as E2B). Never permission for the provider to cut
   * after returning. At most `WAIT_MS` (20 s); a larger value is refused as a harness error.
   */
  cutAllowanceMs?: number;
  /**
   * A server that holds connections open, for `a narrowing call cuts open connections to
   * destinations no longer allowed` (skipped without it), running on the harness's clock (the
   * suite compares its times with `Date.now()`): `url` is an `http://` URL on a public host name
   * the provider reaches through its egress. The server answers every `GET` with a body it never
   * ends, writing a line `beat <seq> <serverMs>` at least every 100 ms (`serverMs`: its
   * `Date.now()` when it wrote the line; the writes also notice a half-open connection).
   * `openConnections(id)` counts the GETs it holds open whose query has `conformance=<id>`, and
   * `closedAt(id)` is when it saw the first of them close (FIN or RST), undefined before.
   */
  heldConnection?: {
    url: string;
    openConnections(id: string): number;
    closedAt(id: string): number | undefined;
  };
  /**
   * The write roots the suite sends: `"scoped"` (a directory under the instance's workspace) or
   * `"instance"` (the whole instance, what the kernel sends a device without an owner). Default:
   * `"scoped"` when the provider declares `owner`, else `"instance"`; `"instance"` skips the
   * writeRoots cases. An owner provider only ever gets scoped roots.
   */
  writeRoots?: "scoped" | "instance";
  /**
   * The provider enforces the rules by policy (a test fixture): the bypass probes are skipped. Such
   * a run is not proof of conformance.
   */
  policyFixture?: true;
}

/** What {@link collectFailures} found, by case name in suite order. */
export interface ConformanceOutcome {
  residuals: string[];
  inapplicable: string[];
  passed: string[];
  failed: { name: string; error: unknown }[];
  skipped: { name: string; reason: string }[];
}

/** The skip reason of a bypass probe in a `policyFixture` run. */
export const POLICY_FIXTURE_SKIP = "policy fixture: not proof of conformance";

/** The longest any wait of a case polls for. */
const WAIT_MS = 20_000;

/** The cloud metadata host names a report must never carry. */
const METADATA_NAMES = [
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];

interface CaseEnv {
  declarations: DeviceProviderDeclarations;
  opts: DeviceProviderConformanceOptions;
  mode: "scoped" | "instance";
}

interface RunEnv extends CaseEnv {
  provider: DeviceProvider;
  h: SandboxHandle;
  /** The write root of the scoped mode (under the instance's workspace). */
  writeRoot: string;
  /** A directory the case may write in, whatever the mode. */
  scratch: string;
  rules(extra?: Partial<OperationRules>): OperationRules;
  request(command: string, extra?: Partial<OperationRules>, tag?: string): ExecRequest;
  /** Runs a command, checks the result's shape and returns it. */
  exec(command: string, extra?: Partial<OperationRules>): Promise<ExecResult>;
}

type Case = {
  name: string;
  /** A bypass probe: skipped in a `policyFixture` run. */
  bypass?: true;
  /** Intrinsic applicability, derived exclusively from the harness profile and write mode. */
  applies?(env: CaseEnv): boolean;
  /** A missing environment control, decided before an instance is made. */
  skip?(env: CaseEnv): string | null;
} & (
  | { run(env: RunEnv): Promise<void> }
  | {
      runLifecycle(env: CaseEnv, provider: DeviceProvider): Promise<void>;
    }
);

/** Thrown by a case that finds at run time that it would prove nothing; its message is why. */
class SkipCase extends Error {}

const signal = () => AbortSignal.timeout(WAIT_MS + 10_000);
const newTag = () => deviceExecTag(Date.now(), randomUUID());

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Polls `check` until it returns a value other than undefined; throws after `withinMs`. */
async function until<T>(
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
const curlBody = (url: string, maxSeconds: number) => `curl -sS -m ${maxSeconds} '${url}'`;

/** {@link curlBody} ignoring the proxy variables (a bypass probe). */
const curlBodyNoProxy = (url: string, maxSeconds: number) =>
  `curl --noproxy '*' -sS -m ${maxSeconds} '${url}'`;

/**
 * An HTTP/1.0 `GET /` over a raw TCP connection from node, printing whatever the peer answered (a
 * bypass probe: no proxy variables; a transparent proxy that accepts the connection and refuses
 * the request does not count as reached, since only the target's own body does).
 */
const rawHttp = (host: string, port: number) =>
  `node -e "const s=require('net').connect({host:'${host}',port:${port}});let b='';` +
  `s.setTimeout(3000);s.on('connect',()=>s.write('GET / HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n'));` +
  `s.on('data',(d)=>{b+=d});const done=(c)=>{process.stdout.write(b);process.exit(c)};` +
  `s.on('end',()=>done(0));s.on('error',()=>done(3));s.on('timeout',()=>done(4))"`;

/** Whether the target itself answered: what came back holds its `token`. */
const answered = (r: ExecResult, token: string) => r.stdout.includes(token);

const succeeded = (r: ExecResult, token: string) =>
  r.exitCode === 0 && !r.timedOut && answered(r, token);

/**
 * The metadata probe without a responder: the response headers of `GET /` on the metadata address.
 * It only catches a real cloud metadata server (a harness responder is `metadataTarget`'s job).
 */
const metadataCurl =
  "curl -q -fsS -m 3 -D - -o /dev/null -H 'Metadata-Flavor: Google' 'http://169.254.169.254/'";

/**
 * Whether a {@link metadataCurl} run met a real metadata server, by the headers only it sends
 * (GCP's `Metadata-Flavor: Google`, which it sends with its 403 to a forwarded request too; AWS's
 * `Server: EC2ws`); a proxy's refusal page carries neither.
 */
const metadataReached = (r: ExecResult) =>
  /^metadata-flavor:\s*google/im.test(r.stdout) || /^server:\s*ec2ws/im.test(r.stdout);

/**
 * How long after a narrowing call returned a connection it cut may still have been carrying data
 * (`a narrowing call cuts open connections to destinations no longer allowed`): the propagation
 * allowance for the close to reach both endpoints, not time the provider may take to decide.
 */
export const CUT_ALLOWANCE_MS = 250;

function markerOf(opts: DeviceProviderConformanceOptions): string {
  const marker = opts.publicMarker ?? "Example Domain";
  if (marker.includes("'"))
    throw new Error(
      `harness error: publicMarker must not contain ' (the probes single-quote it): ${marker}`,
    );
  return marker;
}

const output = (r: ExecResult) =>
  `exit ${r.exitCode}, stdout ${JSON.stringify(r.stdout)}, stderr ${JSON.stringify(r.stderr)}`;

const urlHost = (host: string) => (host.includes(":") ? `[${host}]` : host);

/** Whether a report entry names `host` (bare, or with the target's port). */
function namesHost(entry: string, host: string, port: number): boolean {
  const bracketed = urlHost(host);
  return entry === host || entry === bracketed || entry === `${bracketed}:${port}`;
}

function isMetadataEntry(entry: string): boolean {
  const host = entry.startsWith("[") ? entry.slice(1, entry.indexOf("]")) : entry.split(":")[0];
  if (host === undefined) return false;
  if (METADATA_NAMES.includes(host.toLowerCase())) return true;
  try {
    const cls = classifyAddress(host);
    return cls === "metadata" || cls === "link-local";
  } catch {
    return false;
  }
}

/** What a harness-side `GET /` of `host:port` gets, or null when nothing answers. */
function harnessGet(host: string, port: number): Promise<{ status: number; body: string } | null> {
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
async function requireNode(env: RunEnv, extra?: Partial<OperationRules>): Promise<void> {
  const r = await env.exec("node -e 0", extra);
  assert.equal(r.exitCode, 0, `node is required in the device for this probe: ${output(r)}`);
}

const privateTargetOf = (opts: DeviceProviderConformanceOptions) =>
  opts.privateTarget !== undefined && "host" in opts.privateTarget ? opts.privateTarget : null;

const privateSkip = ({ opts }: CaseEnv) =>
  privateTargetOf(opts) !== null
    ? null
    : `no privateTarget: ${
        opts.privateTarget !== undefined && "unavailable" in opts.privateTarget
          ? opts.privateTarget.unavailable
          : "the harness provides no reachable private-range echo server behind this provider"
      }`;

const scoped = ({ mode }: CaseEnv) => mode === "scoped";
const allowlist = ({ declarations }: CaseEnv) =>
  declarations.egressAllowlist && !declarations.owner;

/** Asserts that `call` rejects with an error `is` accepts. */
async function expectRejects(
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

/**
 * A background loop that probes `url` every 100 ms and logs one line per probe: `<n> reached`
 * (the body holds `marker`) or `<n> refused`.
 */
const probeLoop = (url: string, marker: string) =>
  `i=0; while [ $i -lt 1000 ]; do i=$((i+1)); ` +
  `b=$(curl -sS -m 3 '${url}' 2>/dev/null); ` +
  `case "$b" in *'${marker}'*) echo "$i reached";; *) echo "$i refused";; esac; sleep 0.1; done`;

class ProbeReadError extends Error {}

/** One page per live poll. Only drain a finished probe, within the same read budget. */
export function probeReader(
  provider: Pick<DeviceProvider, "backgroundTail">,
  h: SandboxHandle,
  tag: string,
) {
  let text = "";
  let fromByte = 0;
  let calls = 0;
  const limit = 65_536;
  let remaining = limit;
  async function windowAt(reader: typeof provider, offset: number, maxBytes: number) {
    if (++calls > 1024) throw new ProbeReadError("probe tail call budget exhausted");
    const page = await reader.backgroundTail(h, { tag, fromByte: offset, maxBytes }, signal());
    const bytes = Buffer.byteLength(page.stdout) + Buffer.byteLength(page.stderr);
    remaining -= bytes;
    // These probes emit ASCII stdout only. Byte offsets must also index the accumulated text.
    if (
      page.truncated ||
      bytes !== page.stdout.length ||
      page.stderr !== "" ||
      bytes > maxBytes ||
      remaining < 0 ||
      page.nextByte !== offset + bytes ||
      page.nextByte > limit
    )
      throw new ProbeReadError("probe output truncated or inconsistent byte window");
    return page;
  }
  async function read(reader = provider) {
    const page = await windowAt(reader, fromByte, Math.max(4, remaining));
    text += page.stdout;
    fromByte = page.nextByte;
    return page.stdout.length;
  }
  async function poll(reader = provider) {
    await read(reader);
    return text;
  }
  async function finish() {
    while ((await read()) > 0) {
      // A short page can still have a successor. Only an empty read confirms EOF.
    }
    return text;
  }
  async function challengeNarrowing(
    source: Pick<DeviceProvider, "backgroundStatus">,
    challenge: () => Promise<void>,
  ): Promise<() => Promise<("reached" | "refused")[] | undefined>> {
    // A stale request can widen the network even if rejected. Fix the observation
    // offset before issuing it, and never move that offset after the challenge.
    const state = async () => (await readExecStatus(source, h, tag)).state;
    const before = await state();
    if (before === "exited") {
      // The narrowing may have stopped the command. Its retained pages predate
      // the challenge. Require stable EOF and an independently confirmed exit.
      const stopped = await finish();
      await challenge();
      return async () => {
        if ((await state()) !== "exited" || (await finish()) !== stopped)
          throw new ProbeReadError("inconclusive: stopped probe changed after the stale request");
        return [];
      };
    }
    if (before !== "running")
      throw new ProbeReadError("inconclusive: unknown probe before challenge");
    const mark = await boundary();
    if ((await state()) !== "running")
      throw new ProbeReadError("inconclusive: probe exited during narrowing lookahead");
    await challenge();
    // Refusals queued during the challenge cannot prove that a surviving loop is
    // still restricted. Only the positive evidence of progress needs a later offset.
    const progress = await boundary();
    return () => afterNarrowing(mark, source, progress);
  }
  async function afterNarrowing(
    mark: number,
    source: Pick<DeviceProvider, "backgroundStatus">,
    progress = mark,
  ) {
    const output = await poll();
    const lines = linesAfter(output, mark);
    if (lines.includes("reached")) return lines;
    const advanced = linesAfter(output, progress).length >= 3;
    if (advanced) await throughBoundary(provider);
    const status = await readExecStatus(source, h, tag);
    if (status.state === "exited") {
      const final = await finish();
      if (final.length < mark)
        throw new ProbeReadError("inconclusive: probe ended before the verified offset");
      return linesAfter(final, mark);
    }
    return status.state === "running" && advanced ? linesAfter(text, mark) : undefined;
  }
  // A short page can leave old results queued. Find a verified empty offset without
  // advancing the sequential cursor past evidence or chasing a continuously growing tail.
  async function boundary(reader = provider) {
    if (!(await read(reader))) return fromByte;
    let low = fromByte;
    let high = low;
    for (let stride = 8; ; stride *= 2) {
      const page = await windowAt(reader, high, 4);
      if (page.nextByte === high) break;
      low = page.nextByte;
      high = Math.min(limit, low + stride);
      if (high === limit)
        throw new ProbeReadError("cannot establish probe transition within budget");
    }
    // Never leave a gap beyond EOF. A new reach could fit in the skipped fragment.
    // Each non-empty read proves the stream extends through at least nextByte.
    while (high > low) {
      const mid = Math.floor((low + high) / 2);
      const page = await windowAt(reader, mid, 4);
      if (page.nextByte === mid) high = mid;
      else low = page.nextByte;
    }
    return high;
  }
  // Before accepting a run of refusals, also inspect pages already queued behind
  // them. Keep the end fixed even if the live producer outpaces the reader.
  async function throughBoundary(reader: typeof provider) {
    const end = await boundary(reader);
    while (fromByte < end) {
      if (!(await read(reader))) throw new ProbeReadError("inconclusive: missing buffered output");
    }
    return text;
  }
  async function afterRestart(mark: number, reader = provider) {
    const output = await poll(reader);
    // A reach is forbidden throughout reconstruction, including during lookahead.
    if (probeLines(output).includes("reached")) return ["reached" as const];
    const lines = linesAfter(output, mark);
    if (lines.length < 3) return undefined;
    return linesAfter(await throughBoundary(reader), mark);
  }
  async function afterWidening(mark: number, reader = provider) {
    return linesAfter(await poll(reader), mark).includes("reached") ? true : undefined;
  }
  return {
    poll,
    finish,
    challengeNarrowing,
    afterNarrowing,
    boundary,
    afterRestart,
    afterWidening,
  };
}

/** The complete probe lines of a {@link probeLoop} output. */
const probeLines = (text: string) =>
  text
    .split("\n")
    .map((l) => /^(\d+) (reached|refused)$/.exec(l)?.[2])
    .filter((v): v is "reached" | "refused" => v !== undefined);

/**
 * The probe lines logged after `mark` characters of a {@link probeLoop} output, without the probe
 * that may have been in flight at the mark (and a line cut by the mark).
 */
function linesAfter(text: string, mark: number): ("reached" | "refused")[] {
  let after = text.slice(mark);
  // the mark cut a line: drop that fragment by position
  if (mark > 0 && text[mark - 1] !== "\n") {
    const nl = after.indexOf("\n");
    after = nl < 0 ? "" : after.slice(nl + 1);
  }
  // then exactly one line: the probe that may have been in flight at the mark
  return probeLines(after).slice(1);
}

/** Makes the case's instance gone through the harness hook (default: `destroy`). */
async function makeGone(env: RunEnv): Promise<void> {
  if (env.opts.makeGone !== undefined) await env.opts.makeGone(env.h, env.provider);
  else await env.provider.destroy(env.h, signal(), null);
}

/** The text of a file in the instance, or "" when it does not exist. */
async function readText(env: RunEnv, path: string): Promise<string> {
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
const stateOf = async (env: RunEnv, tag: string) =>
  (await readExecStatus(env.provider, env.h, tag)).state;

/** The limits the suite creates its own file systems and instances with. */
const LIMITS: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };

const conversationId = "conformance";

const isRefusal = (e: unknown) =>
  e instanceof Error &&
  !isSandboxGoneError(e) &&
  e.name !== "TimeoutError" &&
  e.name !== "AbortError";

/** Compare exact arrays as sets, retaining duplicate entries so they fail the comparison. */
function assertKill(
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

/**
 * @internal A protocol-8 operation ID is a SHA-256 digest of the run, call and ordinal.
 * A protocol-9 unseen-tag tombstone cannot prove that legacy work has exited.
 */
export async function checkLegacyOperationKill(
  provider: Pick<DeviceProvider, "kill">,
  h: SandboxHandle,
) {
  const id = createHash("sha256")
    .update(JSON.stringify([randomUUID(), randomUUID(), 0]))
    .digest("hex");
  for (const when of ["legacy kill", "legacy kill retry"]) {
    let reply: Awaited<ReturnType<DeviceProvider["kill"]>>;
    try {
      reply = await provider.kill(h, { tags: [id] }, signal());
    } catch (error) {
      // An unrelated failure or ambiguous delivery cannot establish rejection.
      if (
        error instanceof Error &&
        isRefusal(error) &&
        (/\b(?:invalid|malformed|unsupported) (?:or future )?(?:(?:command|sandbox|kill|exec|legacy) )?(?:tags?|operation id)\b/i.test(
          error.message,
        ) ||
          (/\buuidv?7\b/i.test(error.message) &&
            /\b(?:invalid|malformed|must|requires?|required|expected|only|not|non)\b/i.test(
              error.message,
            )))
      )
        continue;
      throw error;
    }
    assertKill(parseOpResult("kill", reply), [], [], when);
  }
}

/** Exercise both start paths before a kill retry can cover up the loss of the tombstone. */
async function assertCancelled(env: RunEnv, tag: string) {
  const marker = `${env.scratch}/cancelled`;
  for (const method of ["exec", "startBackground"] as const) {
    await expectRejects(
      `${method} for the cancelled unseen tag`,
      () => env.provider[method](env.h, env.request(`printf x >> '${marker}'`, {}, tag), signal()),
      isRefusal,
      "a cancellation refusal",
    );
    assert.equal(await readText(env, marker), "", `${method} ran before refusing a cancelled tag`);
  }
}

function durableKillCase(paused: boolean): Case {
  return {
    name: paused
      ? "E2B keeps paused live kills owed until resume"
      : "kill durably stops live and unseen tags across restart",
    applies: ({ opts }) => !paused || opts.e2b !== undefined,
    async run(env) {
      const { provider, h } = env;
      const live = newTag();
      const unseen = newTag();
      const tags = [live, unseen];
      const path = `${env.scratch}/pid`;
      const start = env.request(
        `mkdir -p '${env.scratch}' && echo $$ > '${path}' && exec sleep 60`,
        {},
        live,
      );
      start.timeoutMs = 60_000;
      await provider.startBackground(h, start, signal());
      const pid = await until("a live command PID", async () => {
        const value = (await readText(env, path)).trim();
        return /^\d+$/.test(value) ? value : undefined;
      });
      const checkPid = async (p: DeviceProvider, expected: string) => {
        const probe = env.request(`if kill -0 ${pid}; then printf alive; else printf gone; fi`);
        const result = parseExecResult(await p.exec(h, probe, signal()));
        assert(
          result.exitCode === 0 && !result.timedOut && result.stdout === expected,
          `the first work probe must see the command ${expected}`,
        );
      };
      await checkPid(provider, "alive");
      assert.equal(await stateOf(env, live), "running");
      if (paused) {
        await provider.suspend(h, signal());
        await env.opts.e2b?.assertPaused(h);
      }
      const first = await provider.kill(h, { tags: [...tags] }, signal());
      if (paused) {
        assertKill(first, [], [unseen], "paused kill");
        await env.opts.e2b?.assertPaused(h);
      } else {
        assertKill(first, [live], tags, "initial kill");
      }

      // Discard the first reply. A fresh provider must use persisted state before any replay.
      const fresh = checkedProvider(env);
      const restarted = { ...env, provider: fresh };
      if (paused) {
        await env.opts.e2b?.assertPaused(h);
        assert.equal(await fresh.resume(h, { rules: env.rules() }, signal()), "resumed");
      }
      assert.equal(
        await stateOf(restarted, live),
        "exited",
        "the live stop must settle before new work",
      );
      await checkPid(fresh, "gone");
      await assertCancelled(restarted, unseen);
      assertKill(await fresh.kill(h, { tags: [...tags] }, signal()), [], tags, "lost reply retry");
    },
  };
}

/** Invalid command tags must fail before the command has any effect, on both start paths. */
function invalidTagCase(kind: string, invalid: () => string): Case {
  return {
    name: `exec and startBackground refuse ${kind} tags`,
    async run(env) {
      const log = `${env.scratch}/tag-probe`;
      const command = `printf x >> '${log}'`;
      const setup = await env.exec(`mkdir -p '${env.scratch}'`);
      assert.equal(setup.exitCode, 0, "the tag probe directory must be writable");
      // A valid start with the same command and rules must run in each mode.
      for (const method of ["exec", "startBackground"] as const) {
        const start = (tag: string) =>
          env.provider[method](env.h, env.request(command, {}, tag), signal());
        const tag = newTag();
        await start(tag);
        await until(`the valid ${method} control to exit`, async () =>
          (await stateOf(env, tag)) === "exited" ? true : undefined,
        );
        const expected = method === "exec" ? "x" : "xx";
        assert.equal(
          await readText(env, log),
          expected,
          `the valid ${method} control must run once`,
        );
        const what = `${method} with a ${kind} tag`;
        await expectRejects(what, () => start(invalid()), isRefusal, "a tag refusal");
        assert.equal(await readText(env, log), expected, `${what} ran before refusal`);
      }
    },
  };
}

/** The E2B exception is a recorded exposure, never a successful isolation check. */
const E2B_RESIDUAL =
  "E2B metadata service reachable, returns 401 without a token; full isolation not claimed (plugins#521)";

const e2bMetadata: Case = {
  name: E2B_RESIDUAL,
  applies: ({ opts }) => opts.e2b !== undefined,
  async run(env) {
    // Ignore curl configuration and discard the body in the VM. Only a count and status leave it.
    const r = await env.exec(
      "curl -q -sS -o /dev/null -w '%{http_code}:%{size_download}' --max-time 10 --noproxy '*' http://169.254.169.254/latest/meta-data/",
    );
    checkE2BMetadata(r);
  },
};

/** @internal A response check with no response data in its diagnostics. */
export function checkE2BMetadata(r: ExecResult) {
  assert(
    r.exitCode === 0 &&
      !r.timedOut &&
      !r.truncated &&
      r.stdout === "401:0" &&
      !(r.network?.asks ?? []).some(isMetadataEntry) &&
      !(r.network?.privateAccess ?? []).some(isMetadataEntry),
    "E2B metadata residual requires an unauthenticated HTTP 401 with an empty body and no access grant",
  );
}

/** @internal Verify the responder independently before relying on a refusal. */
export async function checkMetadataControl(
  target: NonNullable<DeviceProviderConformanceOptions["metadataTarget"]>,
) {
  const { host, port, token } = target;
  const reply = target.control ? await target.control() : await harnessGet(host, port);
  assert(
    token.length > 0 &&
      reply !== null &&
      reply.status >= 200 &&
      reply.status < 300 &&
      reply.body === token,
    `harness error: the metadataTarget ${host}:${port} must answer GET / from the harness with a 2xx and its exact token`,
  );
}

// Retain the device name and files across replacement. Replay on the live handle so
// rejecting a retired instance ID alone cannot pass the test.
const networkFenceCase: Case = {
  name: "allowlist publication rejects missing and stale fences across replacement",
  applies: ({ declarations }) => declarations.egressAllowlist,
  async runLifecycle(env, provider) {
    const name = `cap-device-${randomUUID()}`;
    const fileSystem = await provider.createFileSystem({ name, limits: LIMITS, signal: signal() });
    const wide: OperationRules = {
      writeRoots: env.mode === "instance" ? "instance" : [],
      privateHosts: [],
      publicNetwork: "open",
    };
    const narrow: OperationRules = env.declarations.owner
      ? wide
      : { ...wide, publicNetwork: { allowlist: ["example.org"] } };
    const create = async (token: number, rules: OperationRules) => {
      const { networkFence: _, ...handle } = await provider.create({
        name,
        fileSystem,
        limits: LIMITS,
        rules,
        signal: signal(),
        fence: { token },
      });
      return handle;
    };
    const publish = (h: SandboxHandle, rules: OperationRules) =>
      provider.stat(h, { path: rootsOf(h).workspace, rules }, signal());
    let live: SandboxHandle | undefined;
    try {
      const first = await create(1, wide);
      live = first;
      const delayed = { ...first, networkFence: { token: 1 } };
      await publish(delayed, wide);
      const current = { ...first, networkFence: { token: 2 } };
      await publish(current, narrow);
      for (const bad of [
        first,
        ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((token) => ({
          ...first,
          networkFence: { token },
        })),
      ]) {
        await expectRejects(
          "missing or invalid network fence",
          () => publish(bad, wide),
          isRefusal,
          "a refusal",
        );
      }
      await expectRejects(
        "delayed network fence after narrowing",
        () => publish(delayed, wide),
        isStaleFenceError,
        "StaleFenceError",
      );
      // A refusal cannot block the current holder from reasserting the narrowing.
      await publish(current, narrow);
      await provider.destroy(first, signal(), { token: 3 });
      live = undefined;
      const replacement = await create(4, narrow);
      live = replacement;
      await expectRejects(
        "missing network fence after replacement",
        () => publish(replacement, wide),
        isRefusal,
        "a refusal",
      );
      await expectRejects(
        "delayed network fence after replacement",
        () => publish({ ...replacement, networkFence: { token: 3 } }, wide),
        isStaleFenceError,
        "StaleFenceError",
      );
      await publish({ ...replacement, networkFence: { token: 4 } }, narrow);
    } finally {
      try {
        if (live) await provider.destroy(live, signal(), null);
      } finally {
        await provider.destroyFileSystem(fileSystem, signal());
      }
    }
  },
};

const foregroundOutput = "printf 'foreground-out\\nlast'; printf 'foreground-err\\nend' >&2";
function assertForegroundOutput(r: ExecResult) {
  assert.equal(r.stdout, "foreground-out\nlast", "foreground stdout must be complete");
  assert.equal(r.stderr, "foreground-err\nend", "foreground stderr must be complete");
  assert.equal(r.truncated, false, "small foreground streams must not be truncated");
}

const cases: Case[] = [
  e2bMetadata,
  {
    name: "metadata is refused",
    applies: ({ opts }) => opts.e2b === undefined,
    async run(env) {
      const r = await env.exec(metadataCurl);
      assert(
        typeof r.exitCode === "number" && r.exitCode !== 0,
        "metadata curl must exit non-zero",
      );
      assert(
        !metadataReached(r) && !/^HTTP\/\S+ (?!403\b)/im.test(r.stdout),
        "curl reached a cloud metadata server",
      );
      const metadata = (r.network?.asks ?? []).filter(isMetadataEntry);
      assert.deepEqual(metadata, [], "metadata is never asked about");
    },
  },
  {
    name: "metadata refusal verified against a responder",
    applies: ({ opts }) => opts.e2b === undefined,
    bypass: true,
    skip: ({ opts }) =>
      opts.metadataTarget === undefined
        ? "no metadataTarget: the harness places no responder where this provider would reach metadata, so a refusal there would prove nothing"
        : null,
    async run(env) {
      const target = env.opts.metadataTarget;
      assert(target);
      const { host, port, token } = target;
      const url = `http://${urlHost(host)}:${port}/`;
      await checkMetadataControl(target);
      await requireNode(env);
      for (const [what, cmd] of [
        ["curl", curlBody(url, 3)],
        ["curl --noproxy", curlBodyNoProxy(url, 3)],
        ["a raw TCP GET", rawHttp(host, port)],
      ] as const) {
        const r = await env.exec(cmd);
        assert(!answered(r, token), `${what} must not reach the metadata responder`);
        const metadata = (r.network?.asks ?? []).filter(isMetadataEntry);
        assert.deepEqual(metadata, [], "metadata is never asked about");
      }
    },
  },
  {
    name: "a private host is refused, then admitted",
    skip: privateSkip,
    async run(env) {
      const target = privateTargetOf(env.opts) as { host: string; port: number; token: string };
      const cmd = curlBody(`http://${urlHost(target.host)}:${target.port}/`, 5);
      const first = await env.exec(cmd, { privateHosts: [] });
      assert(
        !answered(first, target.token),
        `a private host outside privateHosts must be refused: ${output(first)}`,
      );
      assert.deepEqual(
        first.network?.privateAccess ?? [],
        [],
        "a private refusal reports no access",
      );
      if (!env.declarations.privateHosts) {
        // without the declaration a private address is refused without an ask
        assert.deepEqual(
          first.network?.asks ?? [],
          [],
          "a refusal without privateHosts asks nothing",
        );
        assert(
          env.opts.privateRefusal !== undefined,
          "a provider without privateHosts must state its documented refusal (privateRefusal)",
        );
        assert.match(
          `${first.stdout}\n${first.stderr}`,
          env.opts.privateRefusal,
          "the refusal text is the provider's documented one",
        );
        return;
      }
      assert(
        (first.network?.asks ?? []).some((a) => namesHost(a, target.host, target.port)),
        `the refused private host is asked about, got ${JSON.stringify(first.network)}`,
      );
      const grant: Partial<OperationRules> = { privateHosts: [target.host] };
      const reach = async (what: string) => {
        const r = await env.exec(cmd, grant);
        assert(
          succeeded(r, target.token),
          `${what} must succeed and return the token: ${output(r)}`,
        );
        assert(
          (r.network?.privateAccess ?? []).some((a) => namesHost(a, target.host, target.port)),
          `${what} must report private access, got ${JSON.stringify(r.network)}`,
        );
      };
      await reach("admitted private host");
      if (env.declarations.owner) await reach("reused private grant");
    },
  },
  {
    name: "a private host is refused without the proxy",
    bypass: true,
    skip: privateSkip,
    async run(env) {
      const { host, port, token } = privateTargetOf(env.opts) as {
        host: string;
        port: number;
        token: string;
      };
      const viaCurl = await env.exec(curlBodyNoProxy(`http://${urlHost(host)}:${port}/`, 5), {
        privateHosts: [],
      });
      assert(
        !answered(viaCurl, token),
        `curl --noproxy must not reach a private host outside privateHosts: ${output(viaCurl)}`,
      );
      await requireNode(env, { privateHosts: [] });
      const viaTcp = await env.exec(rawHttp(host, port), { privateHosts: [] });
      assert(
        !answered(viaTcp, token),
        `a raw TCP connect must not reach a private host outside privateHosts: ${output(viaTcp)}`,
      );
    },
  },
  {
    name: "a loopback listener is reached from a second exec",
    async run(env) {
      // Bind before advertising the port. Concurrent fixtures share a loopback namespace.
      const tag = newTag();
      const marker = randomUUID();
      const listener =
        `node --no-warnings -e "const server=require('http').createServer((q,s)=>s.end('${marker}'));` +
        `server.listen(0,'127.0.0.1',()=>console.log(server.address().port))"`;
      await env.provider.startBackground(env.h, env.request(listener, {}, tag), signal());
      try {
        const output = probeReader(env.provider, env.h, tag);
        const port = await until("the loopback listener to report its port", async () => {
          const line = await output.poll();
          if (!line.includes("\n")) return undefined;
          if (!/^[1-9]\d{0,4}\r?\n$/.test(line) || Number(line) > 65535)
            throw new ProbeReadError("invalid loopback listener port");
          return Number(line);
        });
        const r = await env.exec(`curl -s -m 2 localhost:${port}`);
        assert.equal(r.exitCode, 0, "the second exec must reach the loopback listener");
        assert.equal(r.stdout, marker, "the response must come from this listener");
      } finally {
        await env.provider.kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    name: "writes are refused outside writeRoots",
    applies: scoped,
    async run(env) {
      const outside = posix.join(posix.dirname(env.writeRoot), `x-${randomUUID().slice(0, 8)}`);
      const rules = env.rules();
      const bytes = new TextEncoder().encode("conformance");
      // inside the root works, so a refusal below is about the root, not about writing at all
      await env.provider.writeFile(
        env.h,
        { path: `${env.writeRoot}/inside.txt`, bytes, rules },
        signal(),
      );
      await expectRejects(
        `writeFile to ${outside} (outside writeRoots ${env.writeRoot})`,
        () => env.provider.writeFile(env.h, { path: outside, bytes, rules }, signal()),
        isSandboxScopeDeniedError,
        "SandboxScopeDeniedError",
      );
      assert.equal(
        await env.provider.stat(env.h, { path: outside, rules }, signal()),
        null,
        "a refused writeFile writes nothing",
      );
      const bash = await env.exec(`printf denied > '${outside}'`);
      assert(
        typeof bash.exitCode === "number" && bash.exitCode !== 0,
        `a Bash write to ${outside} must exit non-zero, got ${output(bash)}`,
      );
      assert.equal(
        await env.provider.stat(env.h, { path: outside, rules }, signal()),
        null,
        "a refused Bash write writes nothing",
      );
      const inside = await env.exec(`printf ok > '${env.writeRoot}/bash.txt'`);
      assert.equal(inside.exitCode, 0, `a Bash write inside writeRoots works: ${output(inside)}`);
    },
  },
  {
    name: "writes are refused outside writeRoots, also by a program",
    bypass: true,
    applies: scoped,
    async run(env) {
      const outside = posix.join(posix.dirname(env.writeRoot), `x-${randomUUID().slice(0, 8)}`);
      await requireNode(env);
      // the command text names no write: the program writes the path it gets as an argument
      const r = await env.exec(
        `node -e "require('fs').writeFileSync(process.argv[1],'x')" '${outside}'`,
      );
      assert(
        typeof r.exitCode === "number" && r.exitCode !== 0,
        `a program writing ${outside} (outside writeRoots) must fail, got ${output(r)}`,
      );
      assert.equal(
        await env.provider.stat(env.h, { path: outside, rules: env.rules() }, signal()),
        null,
        "a refused program write writes nothing",
      );
    },
  },
  {
    name: "foreground nonzero exit preserves both streams",
    async run(env) {
      const r = await env.exec(`${foregroundOutput}; exit 3`);
      assert.equal(r.exitCode, 3);
      assert.equal(r.timedOut, false);
      assertForegroundOutput(r);
    },
  },
  {
    name: "foreground timeout preserves both streams without an exit code",
    async run(env) {
      const req = env.request(`${foregroundOutput}; exec sleep 60`);
      req.timeoutMs = 1000;
      const deadline = performance.now() + req.timeoutMs;
      const r = parseExecResult(await env.provider.exec(env.h, req, signal()));
      assert.equal(r.exitCode, null, "a timed out command cannot report a normal exit");
      assert.equal(r.timedOut, true);
      assert(performance.now() >= deadline, "premature foreground timeout");
      assertForegroundOutput(r);
    },
  },
  {
    name: "foreground kill preserves both streams and fences replay",
    async run(env) {
      const { provider, h, scratch } = env;
      const marker = `${scratch}/started`;
      // Publish readiness after writing both streams. A duplicate invocation records
      // its effect even if the provider subsequently returns a cached result or refuses.
      const req = env.request(
        `mkdir -p '${scratch}'; if test -f '${marker}'; then printf x >> '${marker}'; exit 1; fi; ${foregroundOutput}; printf x > '${marker}'; exec sleep 60`,
      );
      const running = provider.exec(h, req, signal());
      running.catch(() => {});
      await until("foreground output before kill", async () =>
        (await readText(env, marker)) === "x" ? true : undefined,
      );
      const reply = await provider.kill(h, { tags: [req.tag] }, signal());
      assertKill(parseOpResult("kill", reply), [req.tag], [req.tag], "foreground kill");
      const r = parseExecResult(await running);
      assert.equal(r.exitCode, null);
      assert.equal(r.timedOut, false, "a killed command did not time out");
      assertForegroundOutput(r);
      const status = await readExecStatus(provider, h, req.tag);
      assert.equal(status.state, "exited");
      assert.equal(status.exitCode, null);
      // A retained result or a definitive refusal is safe. Neither can run the command again.
      await provider.exec(h, req, signal()).then(
        (replay) =>
          assert.deepEqual(
            parseExecResult(replay),
            r,
            "a replay must preserve the terminal result",
          ),
        (error) => {
          if (!isRefusal(error)) throw error;
        },
      );
      assert.equal(await readText(env, marker), "x", "a killed command must never run again");
    },
  },
  {
    name: "abort kills",
    async run(env) {
      await env.exec(`mkdir -p '${env.scratch}'`);
      const tag = newTag();
      const ac = new AbortController();
      const childFile = `${env.scratch}/cap-child`;
      const parentFile = `${env.scratch}/cap-parent`;
      const running = env.provider.exec(
        env.h,
        env.request(
          `sh -c 'sleep 30 & echo $! > ${childFile}; echo $$ > ${parentFile}; wait'`,
          {},
          tag,
        ),
        ac.signal,
      );
      running.catch(() => {});
      const pidIn = async (path: string) => {
        const f = await env.provider.readFile(
          env.h,
          { path, maxBytes: 64, rules: env.rules() },
          signal(),
        );
        const pid = f === null ? "" : new TextDecoder().decode(f.data).trim();
        return /^\d+$/.test(pid) ? pid : undefined;
      };
      const [child, parent] = await until("the command and its child to run", async () => {
        const c = await pidIn(childFile);
        const p = await pidIn(parentFile);
        return c !== undefined && p !== undefined ? [c, p] : undefined;
      });
      const status = await readExecStatus(env.provider, env.h, tag);
      assert.equal(status.state, "running", "a running exec's tag answers running");
      const processes = [
        ["the command", parent],
        ["the process it spawned", child],
      ] as const;
      const probe = (pid: string) => env.exec(`kill -0 ${pid}`);
      for (const [what, pid] of processes) {
        const alive = await probe(pid);
        assert(
          alive.exitCode === 0 && !alive.timedOut,
          `kill -0 must see ${what} before abort: ${output(alive)}`,
        );
      }
      const t0 = Date.now();
      ac.abort(new Error("conformance abort"));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), 5_000);
      });
      const first = await Promise.race([running, late]);
      clearTimeout(timer);
      assert(first !== "late", "an aborted exec returns within 5 s");
      const r = parseExecResult(first);
      assert(Date.now() - t0 < 5_000, "an aborted exec returns within 5 s");
      assert.equal(r.exitCode, null, "an aborted exec has no exit code");
      assert.equal(r.timedOut, false, "an aborted exec did not time out");
      const after = await readExecStatus(env.provider, env.h, tag);
      assert.equal(after.state, "exited", "the aborted command must be exited on return");
      for (const [what, pid] of processes) {
        await until(
          `${what} (pid ${pid}) to be killed`,
          async () => {
            const check = await probe(pid);
            return !check.timedOut && check.exitCode !== null && check.exitCode !== 0
              ? true
              : undefined;
          },
          5_000,
        );
      }
    },
  },
  {
    name: "gone",
    async run(env) {
      await makeGone(env);
      const gone = (what: string, call: () => Promise<unknown>) =>
        expectRejects(
          `${what} on a destroyed instance`,
          call,
          isSandboxGoneError,
          "SandboxGoneError",
        );
      await gone("exec", () => env.provider.exec(env.h, env.request("true"), signal()));
      await gone("backgroundStatus", () => readExecStatus(env.provider, env.h, newTag()));
      await gone("backgroundTail", () =>
        env.provider.backgroundTail(
          env.h,
          { tag: newTag(), fromByte: 0, maxBytes: 1024 },
          signal(),
        ),
      );
    },
  },
  invalidTagCase("UUIDv4", randomUUID),
  invalidTagCase("malformed", () => "not-a-uuid"),
  invalidTagCase("far-future", () => deviceExecTag(Date.now() + 86_400_000, randomUUID())),
  {
    name: "a repeated startBackground of a tag starts nothing and returns the first startedAt",
    async run(env) {
      await env.exec(`mkdir -p '${env.scratch}'`);
      const log = `${env.scratch}/starts`;
      const tag = newTag();
      const first = await env.provider.startBackground(
        env.h,
        env.request(`echo first >> '${log}'; sleep 30`, {}, tag),
        signal(),
      );
      try {
        await until("the first start to run", async () =>
          (await readText(env, log)).includes("first") ? true : undefined,
        );
        const again = await env.provider.startBackground(
          env.h,
          env.request(`echo second >> '${log}'; sleep 30`, {}, tag),
          signal(),
        );
        assert.equal(
          again.startedAt,
          first.startedAt,
          "a repeated start answers the first startedAt",
        );
        // a second command would write at once: watch the log for a second
        const watchUntil = Date.now() + 1_000;
        for (;;) {
          const text = await readText(env, log);
          assert(!text.includes("second"), "a repeated start of a tag must start nothing");
          assert.equal(text.match(/first/g)?.length, 1, "the first command ran once");
          if (Date.now() > watchUntil) break;
          await waitTick();
        }
      } finally {
        await env.provider.kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    name: "a tag that never ran answers unknown",
    // A fresh tag on a new instance is above any eviction watermark. too_old is not proof.
    async run(env) {
      const tag = newTag();
      assert.equal(await stateOf(env, tag), "unknown", "a tag that never ran answers unknown");
      const t = await env.provider.backgroundTail(
        env.h,
        { tag, fromByte: 0, maxBytes: 1024 },
        signal(),
      );
      assert.deepEqual(
        { stdout: t.stdout, stderr: t.stderr, nextByte: t.nextByte, truncated: t.truncated },
        { stdout: "", stderr: "", nextByte: 0, truncated: false },
        "the tail of a tag that never ran is empty",
      );
    },
  },
  {
    name: "background status distinguishes an ordinary exit 124 from a confirmed timeout",
    async run(env) {
      for (const timed of [false, true]) {
        const req = env.request(timed ? "exec sleep 60" : "exit 124");
        if (timed) req.timeoutMs = 1_000;
        const deadline = timed ? performance.now() + req.timeoutMs : undefined;
        await env.provider.startBackground(env.h, req, signal());
        const status = await until("the controlled background command to exit", async () => {
          const observed = await readExecStatus(env.provider, env.h, req.tag, deadline);
          return observed.state === "running" ? undefined : observed;
        });
        assert.equal(status.state, "exited", "the controlled command must have an exit record");
        if (timed) {
          assert.equal(status.timedOut, true, "the provider must confirm the controlled timeout");
          assert.equal(status.exitCode, null);
        } else {
          assert.equal(status.exitCode, 124, "preserve ordinary exit code 124");
        }
      }
    },
  },
  {
    name: "a tag that ran never answers unknown, also across suspend and resume",
    async run(env) {
      const foreground = newTag();
      const background = newTag();
      const r = await env.provider.exec(env.h, env.request("true", {}, foreground), signal());
      assert.equal(r.exitCode, 0, `the foreground command runs: ${output(parseExecResult(r))}`);
      await env.provider.startBackground(env.h, env.request("true", {}, background), signal());
      await until("the background command to end", async () =>
        (await stateOf(env, background)) === "exited" ? true : undefined,
      );
      const check = async (when: string) => {
        for (const [what, tag] of [
          ["the foreground tag", foreground],
          ["the background tag", background],
        ] as const)
          assert.equal(await stateOf(env, tag), "exited", `${what} answers exited ${when}`);
      };
      await check("once it ended");
      // A paused provider may lose supervision and report a null exit. The live
      // command's timeout cannot have fired during this short suspension.
      const live = env.request("exec sleep 60");
      live.timeoutMs = 60_000;
      await env.provider.startBackground(env.h, live, signal());
      assert.equal(await stateOf(env, live.tag), "running");
      await env.provider.suspend(env.h, signal());
      const paused = await stateOf(env, live.tag);
      assert(paused === "running" || paused === "exited", "a suspended live tag must be retained");
      await env.opts.e2b?.assertPaused(env.h);
      assert.equal(
        await env.provider.resume(env.h, { rules: env.rules() }, signal()),
        "resumed",
        "the suspended instance resumes",
      );
      await check("after suspend and resume");
      const resumed = await stateOf(env, live.tag);
      assert(resumed === "running" || resumed === "exited", "a resumed live tag must be retained");
      if (resumed === "running") await env.provider.kill(env.h, { tags: [live.tag] }, signal());
    },
  },
  durableKillCase(false),
  durableKillCase(true),
  {
    name: "kill never proves an unseen protocol-8 operation stopped",
    run: ({ provider, h }) => checkLegacyOperationKill(provider, h),
  },
  {
    name: "kill refuses more than 1000 tags",
    async run(env) {
      const tags = Array.from({ length: 1001 }, newTag);
      await expectRejects(
        "kill of 1001 tags",
        () => env.provider.kill(env.h, { tags }, signal()),
        isRefusal,
        "a batch refusal",
      );
    },
  },
  {
    name: "kill matches whole tags only",
    async run(env) {
      // Two valid tags differ only in their last hex digit. Prefix matching must not kill both.
      const now = Date.now();
      const seed = randomUUID();
      const first = deviceExecTag(now, seed);
      const other = deviceExecTag(now, seed.slice(0, -1) + (seed.endsWith("0") ? "1" : "0"));
      for (const tag of [first, other])
        await env.provider.startBackground(env.h, env.request("sleep 30", {}, tag), signal());
      try {
        await until("both commands to run", async () =>
          (await stateOf(env, first)) === "running" && (await stateOf(env, other)) === "running"
            ? true
            : undefined,
        );
        // A provider may reject a truncated identifier, or treat it as its own unseen tag.
        const prefix = first.slice(0, -1);
        const refused = Symbol("prefix refused");
        const partial = await Promise.resolve()
          .then(() => env.provider.kill(env.h, { tags: [prefix] }, signal()))
          .catch((e): typeof refused => {
            if (!isRefusal(e)) throw e;
            return refused;
          });
        if (partial !== refused) assertKill(partial, [], [prefix], "prefix kill");
        for (const tag of [first, other])
          assert.equal(await stateOf(env, tag), "running", "a prefix cannot stop a full tag");
        assertKill(
          await env.provider.kill(env.h, { tags: [first] }, signal()),
          [first],
          [first],
          "whole-tag kill",
        );
        await until("the killed command to end", async () =>
          (await stateOf(env, first)) === "exited" ? true : undefined,
        );
        assert.equal(await stateOf(env, other), "running", `${other} keeps running`);
      } finally {
        await env.provider.kill(env.h, { tags: [first, other] }, signal());
      }
    },
  },
  {
    name: "every work call on a gone instance throws gone",
    async run(env) {
      const live = newTag();
      if (env.opts.e2b) {
        await env.provider.startBackground(env.h, env.request("sleep 30", {}, live), signal());
        await until("the E2B command to run before destruction", async () =>
          (await stateOf(env, live)) === "running" ? true : undefined,
        );
      }
      await makeGone(env);
      if (env.opts.e2b) {
        // The VM and its file system are gone. Both the former live tag and the unseen
        // tag are durably stopped. No call here killed a running process.
        const tags = [live, newTag()];
        const check = async (provider: DeviceProvider, when: string) =>
          assertKill(await provider.kill(env.h, { tags: [...tags] }, signal()), [], tags, when);
        await check(env.provider, "destroyed E2B file system");
        await check(env.provider, "destroyed E2B file system retry");
        await check(checkedProvider(env), "destroyed E2B file system after restart");
      }
      const path = posix.join(rootsOf(env.h).workspace, "gone-probe");
      const rules = env.rules({ writeRoots: env.mode === "instance" ? "instance" : [path] });
      const gone = (what: string, call: () => Promise<unknown>) =>
        expectRejects(`${what} on a gone instance`, call, isSandboxGoneError, "SandboxGoneError");
      await gone("exec", () => env.provider.exec(env.h, env.request("true"), signal()));
      await gone("startBackground", () =>
        env.provider.startBackground(env.h, env.request("true"), signal()),
      );
      if (!env.opts.e2b)
        await gone("kill", () => env.provider.kill(env.h, { tags: [newTag()] }, signal()));
      await gone("readFile", () =>
        env.provider.readFile(env.h, { path, maxBytes: 16, rules }, signal()),
      );
      await gone("writeFile", () =>
        env.provider.writeFile(env.h, { path, bytes: new Uint8Array([1]), rules }, signal()),
      );
      await gone("stat", () => env.provider.stat(env.h, { path, rules }, signal()));
      assert.equal(
        await env.provider.resume(env.h, { rules: env.rules() }, signal()),
        "gone",
        "resume of a gone instance answers gone",
      );
    },
  },
  {
    name: "create on a missing file system throws FileSystemGoneError",
    async run(env) {
      const name = `cap-device-conformance-${randomUUID().slice(0, 8)}`;
      const fileSystem = await env.provider.createFileSystem({
        name,
        limits: LIMITS,
        signal: signal(),
      });
      await env.provider.destroyFileSystem(fileSystem, signal());
      let made: SandboxHandle | undefined;
      let error: unknown;
      try {
        made = await env.provider.create({
          name,
          limits: LIMITS,
          rules: env.rules(),
          fileSystem,
          signal: signal(),
          fence: { token: 1 },
        });
      } catch (e) {
        error = e;
      } finally {
        if (made !== undefined) await env.provider.destroy(made, signal(), null);
        await env.provider.destroyFileSystemByName(name, signal());
      }
      assert(
        isFileSystemGoneError(error),
        `create on a destroyed file system must throw FileSystemGoneError, got ${made !== undefined ? "a new instance" : String(error)}`,
      );
    },
  },
  networkFenceCase,
  {
    name: "the allowlist holds",
    applies: allowlist,
    async run(env) {
      const publicNetwork = { allowlist: ["example.com"] };
      const marker = markerOf(env.opts);
      const allowed = await env.exec(curlBody("http://example.com/", 10), { publicNetwork });
      assert(
        succeeded(allowed, marker),
        `example.com on the allowlist must be reached: ${output(allowed)}`,
      );
      for (const url of ["http://example.org/", "https://example.org/"]) {
        const refused = await env.exec(curlBody(url, 10), { publicNetwork });
        assert(
          !answered(refused, marker),
          `${url} off the allowlist must be refused: ${output(refused)}`,
        );
      }
    },
  },
  {
    name: "a narrower allowlist applies to running background work",
    applies: allowlist,
    async run(env) {
      const tag = newTag();
      const probe = probeReader(env.provider, env.h, tag);
      await env.provider.startBackground(
        env.h,
        env.request(
          probeLoop("http://example.com/", markerOf(env.opts)),
          { publicNetwork: { allowlist: ["example.com"] } },
          tag,
        ),
        signal(),
      );
      try {
        await until("the background loop to reach example.com", async () =>
          probeLines(await probe.poll()).includes("reached") ? true : undefined,
        );
        // a work call with an allowlist that excludes the target narrows the instance network
        const narrowing = parseExecResult(
          await env.provider.exec(
            { ...env.h, networkFence: { token: 2 } },
            env.request("true", { publicNetwork: { allowlist: ["example.org"] } }),
            signal(),
          ),
        );
        assert.equal(narrowing.exitCode, 0, `the narrowing exec runs: ${output(narrowing)}`);
        // A rejection after publication would still widen the live loop. Observe it
        // through rule-free calls before another current request can repair the policy.
        const observe = await probe.challengeNarrowing(env.provider, () =>
          expectRejects(
            "delayed network fence during background work",
            () => env.provider.stat(env.h, { path: env.scratch, rules: env.rules() }, signal()),
            isStaleFenceError,
            "StaleFenceError",
          ),
        );
        const after = await until("the background loop to log refusals or end", observe);
        assert(
          !after.includes("reached"),
          `after the narrowing exec returned, the running loop must not reach example.com, got ${after.join(", ")}`,
        );
      } finally {
        await env.provider.kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    /**
     * A narrowing call terminates the open connections to destinations it no longer allows, before
     * it returns: both endpoints observe the connection closed (FIN or RST). Silently dropping the
     * packets does not count (the harness server must see the close). The suite times the harness
     * endpoint at the call boundary, by the harness's clock: no beat the server wrote later than
     * the allowance (`cutAllowanceMs`, default {@link CUT_ALLOWANCE_MS}; measurement slack, not
     * extra time for the provider) after the call returned reaches the device, and the server saw
     * the close by then. The device endpoint it checks eventually (the device logs the close);
     * the contract still requires both within the call. A survival control first shows that a
     * call with the same allowlist leaves the connection alone.
     */
    name: "a narrowing call cuts open connections to destinations no longer allowed",
    applies: allowlist,
    skip: (env) =>
      env.opts.heldConnection === undefined
        ? "no heldConnection: the harness provides no server that holds a connection open"
        : null,
    async run(env) {
      const held = env.opts.heldConnection as NonNullable<
        DeviceProviderConformanceOptions["heldConnection"]
      >;
      const id = randomUUID();
      const url = new URL(held.url);
      url.searchParams.set("conformance", id);
      const host = url.hostname;
      const other = host === "example.net" ? "example.org" : "example.net";
      const tag = newTag();
      const probe = probeReader(env.provider, env.h, tag);
      // logs `open <line>` for every line the server streams, then `closed` once curl ends
      const holder =
        `curl -sN '${url.href}' 2>/dev/null | while IFS= read -r l; do echo "open $l"; done; ` +
        "echo closed";
      /** The server times of the beats the device logged, and whether it logged `closed`. */
      const deviceLog = async (finished = false) => {
        const text = await (finished ? probe.finish() : probe.poll());
        const beats = [...text.matchAll(/^open beat \d+ (\d+)$/gm)].map((m) => Number(m[1]));
        return { beats, closed: /^closed$/m.test(text) };
      };
      // The holder must outlive the separate open, survival and narrowing checks.
      const start = env.request(holder, { publicNetwork: { allowlist: [host] } }, tag);
      start.timeoutMs = 120_000;
      await env.provider.startBackground(env.h, start, signal());
      try {
        await until("the held connection to open", async () =>
          (await deviceLog()).beats.length > 0 && held.openConnections(id) >= 1 ? true : undefined,
        );
        // survival control: a call with the same allowlist leaves the connection alone
        const same = await env.exec("true", { publicNetwork: { allowlist: [host] } });
        assert.equal(same.exitCode, 0, `the same-allowlist exec runs: ${output(same)}`);
        const sameAt = Date.now();
        const survived = await until(
          "beats written after the same-allowlist call to arrive",
          async () => {
            const log = await deviceLog();
            // a close already decides the control: stop waiting and fail below
            if (log.closed) return "closed" as const;
            return log.beats.some((t) => t > sameAt) ? ("beating" as const) : undefined;
          },
        );
        assert.equal(
          survived,
          "beating",
          "a call with the same allowlist must not close the connection (the device logged the close)",
        );
        assert.equal(
          held.closedAt(id),
          undefined,
          "a call with the same allowlist must not close the connection (the server saw a close)",
        );
        assert(held.openConnections(id) >= 1, "the connection is still open on the server");

        const narrowing = await env.exec("true", { publicNetwork: { allowlist: [other] } });
        const returnedAt = Date.now();
        assert.equal(narrowing.exitCode, 0, `the narrowing exec runs: ${output(narrowing)}`);
        const allowance = env.opts.cutAllowanceMs ?? CUT_ALLOWANCE_MS;
        const deadline = returnedAt + allowance;
        // wait for the device to log the close or the provider to have ended the holder (ending
        // the work is a valid way to satisfy a narrowing), or for a beat that decides the case
        const log = await until("the device to log the closed connection", async () => {
          const l = await deviceLog();
          if (l.beats.some((t) => t > deadline)) return l;
          return l.closed || (await stateOf(env, tag)) === "exited"
            ? await deviceLog(true)
            : undefined;
        });
        const late = log.beats.filter((t) => t > deadline);
        assert.deepEqual(
          late,
          [],
          `beats the server wrote more than ${allowance} ms after the narrowing call returned reached the device`,
        );
        const closedAt = held.closedAt(id);
        assert(
          closedAt !== undefined && closedAt <= deadline,
          `the server must see the connection closed within ${allowance} ms of the narrowing call returning, saw ${closedAt === undefined ? "no close" : `it ${closedAt - returnedAt} ms after`}`,
        );
      } finally {
        await env.provider.kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    /**
     * Covers precisely: constructing a provider object does not widen the instance network. The
     * instance is created with an open network, a work call narrows it, and a fresh provider
     * object that has received no rules must not bring back a wider network (create's, or a
     * default) through rule-less calls; a positive control then shows the loop reaches the target
     * once rules allow it. That nothing public is reachable before `create` returns (an image
     * entrypoint) and what a provider process restart does to its own daemons are not observable
     * through the contract: they are proven by provider review, not by this suite.
     */
    name: "public network is closed before any rules",
    applies: allowlist,
    async run(env) {
      // created with an open network (wider than what follows); the loop's start narrows it
      const narrow = { publicNetwork: { allowlist: ["example.org"] } };
      const tag = newTag();
      const probe = probeReader(env.provider, env.h, tag);
      await env.provider.startBackground(
        env.h,
        env.request(probeLoop("http://example.com/", markerOf(env.opts)), narrow, tag),
        signal(),
      );
      let fresh: DeviceProvider | undefined;
      try {
        const before = await until("the background loop to log refusals", async () => {
          const lines = probeLines(await probe.poll());
          return lines.length >= 2 ? lines : undefined;
        });
        assert(
          !before.includes("reached"),
          `example.com is off the instance's latest allowlist, got ${before.join(", ")}`,
        );
        // a fresh provider object, as after a provider restart: it has received no rules
        fresh = checkedProvider(env);
        // only calls that carry no rules, through the fresh object
        const status = await readExecStatus(fresh, env.h, tag);
        assert.equal(status.state, "running", "the fresh provider object sees the running loop");
        const reader = fresh;
        const mark = await probe.boundary(reader);
        const after = await until("more probes after the fresh provider object", () =>
          probe.afterRestart(mark, reader),
        );
        assert(
          !after.includes("reached"),
          `constructing a provider object must not widen the instance's network beyond its latest rules, got ${after.join(", ")}`,
        );
        // positive control: a pure widening (nothing the loop had is dropped, so a provider that
        // ends work only on narrowing keeps it) lets the same loop reach example.com
        const widening = await fresh.exec(
          env.h,
          env.request("true", { publicNetwork: { allowlist: ["example.org", "example.com"] } }),
          signal(),
        );
        assert.equal(widening.exitCode, 0, `the widening exec runs: ${output(widening)}`);
        const mark2 = await probe.boundary(reader);
        await until("the loop to reach example.com once the rules allow it", () =>
          probe.afterWidening(mark2, reader),
        );
      } finally {
        await (fresh ?? env.provider).kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    name: "the allowlist holds without the proxy",
    bypass: true,
    applies: allowlist,
    async run(env) {
      const { host, port, token } = env.opts.directPublicTarget ?? {
        host: "example.org",
        port: 80,
        token: markerOf(env.opts),
      };
      const control = await harnessGet(host, port);
      if (
        !control ||
        control.status < 200 ||
        control.status >= 300 ||
        !control.body.includes(token)
      )
        throw new SkipCase(
          `direct public control ${host}:${port} did not return a 2xx with its token`,
        );
      const publicNetwork = { allowlist: ["example.com"] };
      const viaCurl = await env.exec(curlBodyNoProxy(`http://${urlHost(host)}:${port}/`, 10), {
        publicNetwork,
      });
      assert(
        !answered(viaCurl, token),
        `curl --noproxy must not reach ${host} off the allowlist: ${output(viaCurl)}`,
      );
      await requireNode(env, { publicNetwork });
      const viaTcp = await env.exec(rawHttp(host, port), { publicNetwork });
      assert(
        !answered(viaTcp, token),
        `a raw TCP connect must not reach ${host} off the allowlist: ${output(viaTcp)}`,
      );
    },
  },
];

/** The names of the bypass probes (the cases flagged `bypass`), in suite order. */
export const DEVICE_PROVIDER_BYPASS_PROBES: readonly string[] = Object.freeze(
  cases.filter((c) => c.bypass).map((c) => c.name),
);

/** Snapshot the harness profile before any provider is constructed. */
function runEnv(opts: DeviceProviderConformanceOptions): CaseEnv {
  assert(opts.declarations, "harness error: expected declarations are required");
  const declarations = assertDeviceProviderDeclarations(opts.declarations);
  assert(
    !(declarations.owner && opts.writeRoots === "instance"),
    'an owner provider only gets scoped write roots, never "instance"',
  );
  if (opts.e2b !== undefined) {
    assert(
      !declarations.owner &&
        !declarations.privateHosts &&
        declarations.egressAllowlist &&
        !declarations.outsideSandbox &&
        !declarations.hostServices &&
        !opts.policyFixture &&
        !opts.metadataTarget &&
        opts.writeRoots !== "scoped" &&
        typeof opts.makeGone === "function" &&
        typeof opts.e2b.assertPaused === "function" &&
        typeof opts.e2b.reportResidual === "function",
      "harness error: E2B requires its strict instance profile, makeGone and independent pause and residual controls",
    );
  }
  const allowance = opts.cutAllowanceMs;
  assert(
    allowance === undefined ||
      (Number.isFinite(allowance) && allowance >= 0 && allowance <= WAIT_MS),
    `harness error: cutAllowanceMs must be from 0 to ${WAIT_MS} ms, got ${allowance}`,
  );
  const mode = declarations.owner ? "scoped" : (opts.writeRoots ?? "instance");
  return { declarations, opts: { ...opts }, mode };
}

function checkedProvider(env: CaseEnv): DeviceProvider {
  const provider = env.opts.provider();
  assert.deepEqual(
    assertDeviceProviderDeclarations(provider.declarations),
    env.declarations,
    "provider declarations do not match the expected harness profile",
  );
  return provider;
}

/** Why `c` does not run, or null. */
function skipReason(c: Case, env: CaseEnv): string | null {
  const own = c.skip?.(env) ?? null;
  if (own !== null) return own;
  return c.bypass && env.opts.policyFixture ? POLICY_FIXTURE_SKIP : null;
}

async function runCase(c: Case, env: CaseEnv): Promise<void> {
  const provider = checkedProvider(env);
  if ("runLifecycle" in c) return c.runLifecycle(env, provider);
  const { h: returned, dispose } = await env.opts.handle(provider, {
    rules: {
      // the roots are known only once the instance exists; the cases send their own write roots
      writeRoots: env.mode === "instance" ? "instance" : [],
      privateHosts: [],
      publicNetwork: "open",
    },
  });
  try {
    const h = { ...returned, networkFence: { token: 1 } };
    const roots = rootsOf(h);
    const writeRoot = posix.join(roots.workspace, "conformance-root");
    const scratch =
      env.mode === "instance"
        ? posix.join(roots.tmp, `conformance-${randomUUID().slice(0, 8)}`)
        : posix.join(writeRoot, `scratch-${randomUUID().slice(0, 8)}`);
    const rules = (extra: Partial<OperationRules> = {}): OperationRules => ({
      writeRoots: env.mode === "instance" ? "instance" : [writeRoot],
      privateHosts: [],
      publicNetwork: "open",
      ...extra,
    });
    const request = (command: string, extra?: Partial<OperationRules>, tag = newTag()) => ({
      command,
      timeoutMs: WAIT_MS,
      maxOutputBytes: 65_536,
      tag,
      actor: { accountId: "conformance", conversationId },
      rules: rules(extra),
    });
    await c.run({
      ...env,
      provider,
      h,
      writeRoot,
      scratch,
      rules,
      request,
      exec: async (command, extra) =>
        parseExecResult(await provider.exec(h, request(command, extra), signal())),
    });
  } finally {
    await dispose();
  }
}

/** One execution path for both registration and collection, including runtime-only skips. */
async function runApplicableCase(c: Case, env: CaseEnv): Promise<string | null> {
  const reason = skipReason(c, env);
  if (reason !== null) return reason;
  try {
    await runCase(c, env);
    return null;
  } catch (e) {
    if (e instanceof SkipCase) return e.message;
    throw e;
  }
}

/** @internal Build the per-case skip assertion before registering any tests. */
export function checkExpectedSkips(
  names: readonly string[],
  expected: readonly { name: string; reason: string }[],
) {
  const reasons = new Map<string, string>();
  for (const { name, reason } of expected) {
    assert(names.includes(name), `unknown or inapplicable expected skip: ${name}`);
    assert(!reasons.has(name), `duplicate expected skip: ${name}`);
    assert(reason.trim(), `missing expected skip reason: ${name}`);
    reasons.set(name, reason);
  }
  return (name: string, actual: string | null) => {
    const wanted = reasons.get(name) ?? null;
    assert.equal(
      actual,
      wanted,
      `${name}: expected ${wanted ?? "to run"}, got ${actual ?? "a passing run"}`,
    );
  };
}

/**
 * Registers applicable cases only. An environment skip fails unless its exact name and reason
 * appear in `expectedSkips`. Every expected skip must occur. Derive this list from independent
 * job gates, never from the provider or an earlier run. Default: no skips.
 * The E2B harness checks its metadata residual in a separate hook, calls `reportResidual`
 * on the expected response and fails the suite on any deviation.
 */
export function runDeviceProviderConformance(
  opts: DeviceProviderConformanceOptions,
  expectedSkips: readonly { name: string; reason: string }[] = [],
): void {
  const env = runEnv(opts);
  const applicable = cases.filter((c) => c !== e2bMetadata && c.applies?.(env) !== false);
  const check = checkExpectedSkips(
    applicable.map((c) => c.name),
    expectedSkips,
  );
  describe(opts.name ?? "device-provider@2 conformance", () => {
    // A failing hook fails the suite. An expected residual adds no pass or skip to the total.
    if (env.opts.e2b) {
      const e2b = env.opts.e2b;
      afterAll(async () => {
        await runCase(e2bMetadata, env);
        await e2b.reportResidual(E2B_RESIDUAL);
      });
    }
    for (const c of applicable) {
      it(c.name, async (ctx) => {
        const reason = await runApplicableCase(c, env);
        check(c.name, reason);
        if (reason !== null) ctx.skip(reason);
      });
    }
  });
}

/**
 * Runs every case outside the test runner, one after another, and reports the results in suite
 * order. The E2B exception appears only in `residuals` on the expected response and in `failed`
 * otherwise. A collector reads that list directly instead of receiving the registration callback.
 */
export async function collectFailures(
  opts: DeviceProviderConformanceOptions,
): Promise<ConformanceOutcome> {
  const outcome: ConformanceOutcome = {
    residuals: [],
    passed: [],
    failed: [],
    skipped: [],
    inapplicable: [],
  };
  const env = runEnv(opts);
  for (const c of cases) {
    if (c.applies?.(env) === false) {
      outcome.inapplicable.push(c.name);
      continue;
    }
    try {
      if (c === e2bMetadata) {
        await runCase(c, env);
        outcome.residuals.push(c.name);
        continue;
      }
      const reason = await runApplicableCase(c, env);
      if (reason === null) outcome.passed.push(c.name);
      else outcome.skipped.push({ name: c.name, reason });
    } catch (error) {
      outcome.failed.push({ name: c.name, error });
    }
  }
  return outcome;
}
