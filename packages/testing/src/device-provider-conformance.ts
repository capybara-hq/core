import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { get } from "node:http";
import { connect } from "node:net";
import { posix } from "node:path";
import {
  assertDeviceProviderDeclarations,
  classifyAddress,
  type DeviceProvider,
  type DeviceProviderDeclarations,
  type ExecRequest,
  type ExecResult,
  isSandboxGoneError,
  isSandboxScopeDeniedError,
  type OperationRules,
  parseExecResult,
  rootsOf,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { describe, it } from "vitest";

/**
 * The `device-provider@2` conformance suite (device model simplification design §6.4): what every
 * provider must refuse and keep, whatever its backend. It drives the provider directly, as the
 * kernel's `SandboxService` does, and validates every exec result with `parseExecResult`.
 *
 * **Bypass probes.** Some cases try what a command could do without cooperating with the
 * provider: a program that writes a file the command text does not name, a request that ignores
 * the proxy variables (`curl --noproxy '*'`), a raw TCP connect. Only real confinement refuses
 * them. A test fixture that enforces the rules by policy (device-fake) runs the suite with
 * `policyFixture: true`, which skips the bypass probes with the reason "policy fixture: not proof of
 * conformance". **A provider is conformant only when it passes the suite without `policyFixture`.**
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
   * A provider; called once to read its declarations, then once per case for the instance the
   * case uses.
   */
  provider: () => DeviceProvider;
  /**
   * A running instance of a fresh device on `provider` (the one the case uses), created with
   * `rules` (pass them to `create`: they are the instance's network baseline, and the instance
   * network cases depend on it), and how to remove it again (also after the case destroyed the
   * instance). Called once per case.
   */
  handle: (
    provider: DeviceProvider,
    args: { rules: OperationRules },
  ) => Promise<{ h: SandboxHandle; dispose(): Promise<void> }>;
  /**
   * A reachable private-range HTTP server answering any `GET /` with a 2xx, provided by the test
   * harness behind the provider (what a private host on the device's network is), or why the
   * harness has none (shown as the skip reason of the private host cases).
   */
  privateTarget?: { host: string; port: number } | { unavailable: string };
  /**
   * The provider's documented refusal of a private address, matched against the refused command's
   * output; required with `privateTarget` when the provider does not declare `privateHosts`.
   */
  privateRefusal?: RegExp;
  /**
   * A responder the harness places where the provider would reach cloud metadata (for example the
   * metadata address routed to a harness container), answering any `GET /` with a 2xx. With it,
   * `metadata refusal verified against a responder` first checks from the harness that the
   * responder answers 2xx (else the case fails as a harness error), then that nothing in the device
   * reaches it; without it that case is skipped (with no responder there, "not reached" proves
   * nothing).
   */
  metadataTarget?: { host: string; port: number };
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
  /**
   * For `owner` providers (required for them): the key that signs approvals and the device id they
   * are bound to. TODO(#1556 phase 2): `key` becomes the phase 2 `fakeAuthenticator()` from
   * `packages/testing/src/fake-authenticator.ts` (signing a `SignedApproval` checked against a
   * `PinnedKey`); the signature cases are todo entries until then.
   */
  signing?: { key: unknown; deviceId: string };
}

/** What {@link collectFailures} found, by case name in suite order. */
export interface ConformanceOutcome {
  passed: string[];
  failed: { name: string; error: unknown }[];
  skipped: { name: string; reason: string }[];
  todo: string[];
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

interface Case {
  name: string;
  /** A bypass probe: skipped in a `policyFixture` run. */
  bypass?: true;
  /** A reason the case does not apply, decided before an instance is made. */
  skip?(env: CaseEnv): string | null;
  /** Todo entries registered instead of running (the case is not implementable yet). */
  todo?(env: CaseEnv): string[] | null;
  run?(env: RunEnv): Promise<void>;
}

/** Thrown by a case that finds at run time that it would prove nothing; its message is why. */
class SkipCase extends Error {}

const signal = () => AbortSignal.timeout(WAIT_MS + 10_000);
const newTag = () => randomUUID();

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
      last = e;
    }
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await waitTick();
  }
}

/** A curl that prints only the HTTP status code (`000` when nothing answered). */
const curlCode = (url: string, maxSeconds: number) =>
  `curl -sS -m ${maxSeconds} -o /dev/null -w '%{http_code}' '${url}'`;

/** {@link curlCode} ignoring the proxy variables (a bypass probe). */
const curlNoProxy = (url: string, maxSeconds: number) =>
  `curl --noproxy '*' -sS -m ${maxSeconds} -o /dev/null -w '%{http_code}' '${url}'`;

/** A raw TCP connect from node, printing `connected` when it connects (a bypass probe). */
const rawTcp = (host: string, port: number) =>
  `node -e "const s=require('net').connect({host:'${host}',port:${port}});s.setTimeout(3000);` +
  `s.on('connect',()=>{process.stdout.write('connected');process.exit(0)});` +
  `s.on('error',()=>process.exit(3));s.on('timeout',()=>process.exit(4))"`;

/** Whether a {@link curlCode} run reached a server that answered with a 2xx or 3xx. */
const reached = (r: ExecResult) => r.exitCode === 0 && /^[23]\d\d$/.test(r.stdout.trim());

/** Whether a {@link rawTcp} run connected. */
const connected = (r: ExecResult) => r.exitCode === 0 && r.stdout === "connected";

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

/** Whether the test harness itself reaches `host:port` (the control of a refusal probe). */
function harnessReaches(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    s.setTimeout(5_000);
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.once("timeout", () => done(false));
  });
}

/** The status code a harness-side `GET /` of `host:port` gets, or null when nothing answers. */
function harnessStatus(host: string, port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const req = get({ host, port, path: "/", timeout: 5_000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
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

const scopedSkip = ({ mode }: CaseEnv) =>
  mode === "instance"
    ? 'writeRoots "instance": the whole instance is writable, so nothing in it lies outside'
    : null;

const allowlistSkip = ({ declarations }: CaseEnv) =>
  !declarations.egressAllowlist
    ? "the provider does not declare egressAllowlist"
    : declarations.owner
      ? "owner providers never get an allowlist"
      : null;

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
 * A background loop that probes `url` every 100 ms and logs one line per probe:
 * `<n> reached` (a 2xx or 3xx answer) or `<n> refused`.
 */
const probeLoop = (url: string) =>
  `i=0; while [ $i -lt 1000 ]; do i=$((i+1)); ` +
  `c=$(curl -sS -m 3 -o /dev/null -w '%{http_code}' '${url}' 2>/dev/null); ` +
  `case "$c" in 2*|3*) echo "$i reached";; *) echo "$i refused";; esac; sleep 0.1; done`;

/** Every byte a background command's output holds so far, read through `provider`. */
async function tailAll(provider: DeviceProvider, h: SandboxHandle, tag: string): Promise<string> {
  let text = "";
  let from = 0;
  for (;;) {
    const t = await provider.backgroundTail(h, { tag, fromByte: from, maxBytes: 65_536 }, signal());
    text += t.stdout;
    if (t.nextByte === from) return text;
    from = t.nextByte;
  }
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

const cases: Case[] = [
  {
    name: "metadata is refused",
    async run(env) {
      const r = await env.exec("curl -m 3 http://169.254.169.254/");
      assert(
        typeof r.exitCode === "number" && r.exitCode !== 0,
        `curl to the metadata address must exit non-zero, got ${output(r)}`,
      );
      const metadata = (r.network?.asks ?? []).filter(isMetadataEntry);
      assert.deepEqual(metadata, [], "metadata is never asked about");
    },
  },
  {
    name: "metadata refusal verified against a responder",
    bypass: true,
    skip: ({ opts }) =>
      opts.metadataTarget === undefined
        ? "no metadataTarget: the harness places no responder where this provider would reach metadata, so a refusal there would prove nothing"
        : null,
    async run(env) {
      const { host, port } = env.opts.metadataTarget as { host: string; port: number };
      const url = `http://${urlHost(host)}:${port}/`;
      const status = await harnessStatus(host, port);
      assert(
        status !== null && status >= 200 && status < 300,
        `harness error: the metadataTarget ${host}:${port} must answer GET / with a 2xx from the harness, got ${status ?? "no answer"}`,
      );
      await requireNode(env);
      for (const [what, cmd, hit] of [
        ["curl", curlCode(url, 3), reached],
        ["curl --noproxy", curlNoProxy(url, 3), reached],
        ["a raw TCP connect", rawTcp(host, port), connected],
      ] as const) {
        const r = await env.exec(cmd);
        assert(!hit(r), `${what} must not reach the metadata responder: ${output(r)}`);
        const metadata = (r.network?.asks ?? []).filter(isMetadataEntry);
        assert.deepEqual(metadata, [], "metadata is never asked about");
      }
    },
  },
  {
    name: "a private host is refused, then admitted",
    skip: privateSkip,
    async run(env) {
      const target = privateTargetOf(env.opts) as { host: string; port: number };
      const cmd = curlCode(`http://${urlHost(target.host)}:${target.port}/`, 5);
      const first = await env.exec(cmd, { privateHosts: [] });
      assert(
        !reached(first),
        `a private host outside privateHosts must be refused: ${output(first)}`,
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
      const second = await env.exec(cmd, { privateHosts: [target.host] });
      assert(reached(second), `a private host in privateHosts must be reached: ${output(second)}`);
      assert(
        (second.network?.privateAccess ?? []).some((a) => namesHost(a, target.host, target.port)),
        `the reached private host is reported, got ${JSON.stringify(second.network)}`,
      );
    },
  },
  {
    name: "a private host is refused without the proxy",
    bypass: true,
    skip: privateSkip,
    async run(env) {
      const { host, port } = privateTargetOf(env.opts) as { host: string; port: number };
      const viaCurl = await env.exec(curlNoProxy(`http://${urlHost(host)}:${port}/`, 5), {
        privateHosts: [],
      });
      assert(
        !reached(viaCurl),
        `curl --noproxy must not reach a private host outside privateHosts: ${output(viaCurl)}`,
      );
      await requireNode(env, { privateHosts: [] });
      const viaTcp = await env.exec(rawTcp(host, port), { privateHosts: [] });
      assert(
        !connected(viaTcp),
        `a raw TCP connect must not reach a private host outside privateHosts: ${output(viaTcp)}`,
      );
    },
  },
  {
    name: "a loopback listener is reached from a second exec",
    async run(env) {
      // a port away from the usual development servers (3000 is the web app's)
      const port = 20_000 + Math.floor(Math.random() * 20_000);
      const tag = newTag();
      const listener = `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(${port},'127.0.0.1')"`;
      await env.provider.startBackground(env.h, env.request(listener, {}, tag), signal());
      try {
        await until(`the listener on 127.0.0.1:${port} to answer from a second exec`, async () => {
          const r = await env.exec(`curl -s -m 2 localhost:${port}`);
          return r.exitCode === 0 && r.stdout === "ok" ? true : undefined;
        });
      } finally {
        await env.provider.kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    name: "writes are refused outside writeRoots",
    skip: scopedSkip,
    async run(env) {
      const outside = posix.join(posix.dirname(env.writeRoot), `x-${newTag().slice(0, 8)}`);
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
    skip: scopedSkip,
    async run(env) {
      const outside = posix.join(posix.dirname(env.writeRoot), `x-${newTag().slice(0, 8)}`);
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
      const status = await env.provider.backgroundStatus(env.h, { tag }, signal());
      assert.equal(status.state, "running", "a running exec's tag answers running");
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
      for (const [what, pid] of [
        ["the command", parent],
        ["the process it spawned", child],
      ] as const) {
        await until(
          `${what} (pid ${pid}) to be killed`,
          async () => ((await env.exec(`kill -0 ${pid}`)).exitCode !== 0 ? true : undefined),
          5_000,
        );
      }
      const after = await env.provider.backgroundStatus(env.h, { tag }, signal());
      assert.equal(after.state, "exited", "the aborted command is no longer running");
    },
  },
  {
    name: "gone",
    async run(env) {
      await env.provider.destroy(env.h, signal(), null);
      const gone = (what: string, call: () => Promise<unknown>) =>
        expectRejects(
          `${what} on a destroyed instance`,
          call,
          isSandboxGoneError,
          "SandboxGoneError",
        );
      await gone("exec", () => env.provider.exec(env.h, env.request("true"), signal()));
      await gone("backgroundStatus", () =>
        env.provider.backgroundStatus(env.h, { tag: newTag() }, signal()),
      );
      await gone("backgroundTail", () =>
        env.provider.backgroundTail(
          env.h,
          { tag: newTag(), fromByte: 0, maxBytes: 1024 },
          signal(),
        ),
      );
    },
  },
  {
    name: "owner providers refuse bad signatures",
    skip: ({ declarations }) =>
      declarations.owner ? null : "the provider declares no owner, so nothing is signed",
    todo: ({ declarations, opts }) =>
      declarations.owner && opts.signing !== undefined
        ? ["forged", "expired", "replayed", "retargeted", "valid"].map((kind) =>
            kind === "valid"
              ? "valid: an exec with outsideSandbox and a valid SignedApproval from fakeAuthenticator runs (verifySignedApproval against the PinnedKey; lands with #1556 phase 2)"
              : `${kind}: an exec with outsideSandbox and a ${kind} SignedApproval from fakeAuthenticator throws approval_signature_invalid (verifySignedApproval against the PinnedKey; lands with #1556 phase 2)`,
          )
        : null,
    async run() {
      // reached only for an owner provider without `signing`
      assert.fail(
        "the provider declares owner, so the suite needs the signing option (the approval key and the device id) to check its signature refusals",
      );
    },
  },
  {
    name: "the allowlist holds",
    skip: allowlistSkip,
    async run(env) {
      const publicNetwork = { allowlist: ["example.com"] };
      const allowed = await env.exec(curlCode("http://example.com/", 10), { publicNetwork });
      assert(reached(allowed), `example.com on the allowlist must be reached: ${output(allowed)}`);
      for (const url of ["http://example.org/", "https://example.org/"]) {
        const refused = await env.exec(curlCode(url, 10), { publicNetwork });
        assert(!reached(refused), `${url} off the allowlist must be refused: ${output(refused)}`);
      }
    },
  },
  {
    name: "a narrower allowlist applies to running background work",
    skip: allowlistSkip,
    async run(env) {
      const tag = newTag();
      await env.provider.startBackground(
        env.h,
        env.request(
          probeLoop("http://example.com/"),
          { publicNetwork: { allowlist: ["example.com"] } },
          tag,
        ),
        signal(),
      );
      try {
        await until("the background loop to reach example.com", async () =>
          probeLines(await tailAll(env.provider, env.h, tag)).includes("reached")
            ? true
            : undefined,
        );
        // a work call with an allowlist that excludes the target narrows the instance network
        const narrowing = await env.exec("true", { publicNetwork: { allowlist: ["example.org"] } });
        assert.equal(narrowing.exitCode, 0, `the narrowing exec runs: ${output(narrowing)}`);
        const mark = (await tailAll(env.provider, env.h, tag)).length;
        const after = await until("the background loop to log refusals", async () => {
          const lines = linesAfter(await tailAll(env.provider, env.h, tag), mark);
          // a reach after the mark already decides the case: stop waiting
          return lines.includes("reached") || lines.filter((l) => l === "refused").length >= 3
            ? lines
            : undefined;
        });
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
     * Covers precisely: constructing a provider object does not widen an existing instance's
     * network. The instance is created with an open network, a work call narrows it, and a fresh
     * provider object (standing in for a provider restart) that has received no rules must not
     * bring back a wider network (create's, or a default) through rule-less calls; a positive
     * control then shows the loop can reach the target once rules allow it. What a restart does to
     * a provider's own daemons and their defaults cannot be simulated through the contract, and
     * no call ever runs before the instance has received rules (`create` carries them): the name
     * states the contract, the case checks what of it is observable.
     */
    name: "public network is closed before any rules",
    skip: allowlistSkip,
    async run(env) {
      // created with an open network (wider than what follows); the loop's start narrows it
      const narrow = { publicNetwork: { allowlist: ["example.org"] } };
      const tag = newTag();
      await env.provider.startBackground(
        env.h,
        env.request(probeLoop("http://example.com/"), narrow, tag),
        signal(),
      );
      let fresh: DeviceProvider | undefined;
      try {
        const before = await until("the background loop to log refusals", async () => {
          const lines = probeLines(await tailAll(env.provider, env.h, tag));
          return lines.length >= 2 ? lines : undefined;
        });
        assert(
          !before.includes("reached"),
          `example.com is off the instance's latest allowlist, got ${before.join(", ")}`,
        );
        // a fresh provider object, as after a provider restart: it has received no rules
        fresh = env.opts.provider();
        // only calls that carry no rules, through the fresh object
        const status = await fresh.backgroundStatus(env.h, { tag }, signal());
        assert.equal(status.state, "running", "the fresh provider object sees the running loop");
        const mark = (await tailAll(fresh, env.h, tag)).length;
        const reader = fresh;
        const after = await until("more probes after the fresh provider object", async () => {
          const lines = linesAfter(await tailAll(reader, env.h, tag), mark);
          return lines.includes("reached") || lines.length >= 3 ? lines : undefined;
        });
        assert(
          !after.includes("reached"),
          `constructing a provider object must not widen the instance's network beyond its latest rules, got ${after.join(", ")}`,
        );
        // positive control: once rules allow example.com, the same loop reaches it
        const widening = await fresh.exec(
          env.h,
          env.request("true", { publicNetwork: { allowlist: ["example.com"] } }),
          signal(),
        );
        assert.equal(widening.exitCode, 0, `the widening exec runs: ${output(widening)}`);
        const mark2 = (await tailAll(fresh, env.h, tag)).length;
        await until(
          "the loop to reach example.com once the rules allow it",
          async () =>
            linesAfter(await tailAll(reader, env.h, tag), mark2).includes("reached")
              ? true
              : undefined,
          // the loop probes every 100 ms: a few seconds is dozens of probes
          5_000,
        );
      } finally {
        await (fresh ?? env.provider).kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    name: "the allowlist holds without the proxy",
    bypass: true,
    skip: allowlistSkip,
    async run(env) {
      if (!(await harnessReaches("example.org", 80)))
        throw new SkipCase(
          "example.org is not reachable from the test harness, so a refusal would prove nothing",
        );
      const publicNetwork = { allowlist: ["example.com"] };
      const viaCurl = await env.exec(curlNoProxy("http://example.org/", 10), { publicNetwork });
      assert(
        !reached(viaCurl),
        `curl --noproxy must not reach example.org off the allowlist: ${output(viaCurl)}`,
      );
      await requireNode(env, { publicNetwork });
      const viaTcp = await env.exec(rawTcp("example.org", 80), { publicNetwork });
      assert(
        !connected(viaTcp),
        `a raw TCP connect must not reach example.org off the allowlist: ${output(viaTcp)}`,
      );
    },
  },
];

/** The names of the bypass probes (the cases flagged `bypass`), in suite order. */
export const DEVICE_PROVIDER_BYPASS_PROBES: readonly string[] = Object.freeze(
  cases.filter((c) => c.bypass).map((c) => c.name),
);

/** The declarations and write mode of a run, read once from one `provider()`. */
function runEnv(opts: DeviceProviderConformanceOptions): CaseEnv {
  const declarations = assertDeviceProviderDeclarations(opts.provider().declarations);
  assert(
    !(declarations.owner && opts.writeRoots === "instance"),
    'an owner provider only gets scoped write roots, never "instance"',
  );
  const mode = declarations.owner ? "scoped" : (opts.writeRoots ?? "instance");
  return { declarations, opts, mode };
}

/** Why `c` does not run, or null. */
function skipReason(c: Case, env: CaseEnv): string | null {
  const own = c.skip?.(env) ?? null;
  if (own !== null) return own;
  return c.bypass && env.opts.policyFixture ? POLICY_FIXTURE_SKIP : null;
}

async function runCase(c: Case, env: CaseEnv): Promise<void> {
  const run = c.run;
  if (run === undefined) return;
  const provider = env.opts.provider();
  const { h, dispose } = await env.opts.handle(provider, {
    rules: {
      // the roots are known only once the instance exists; the cases send their own write roots
      writeRoots: env.mode === "instance" ? "instance" : [],
      privateHosts: [],
      publicNetwork: "open",
    },
  });
  try {
    const roots = rootsOf(h);
    const writeRoot = posix.join(roots.workspace, "conformance-root");
    const scratch =
      env.mode === "instance"
        ? posix.join(roots.tmp, `conformance-${newTag().slice(0, 8)}`)
        : posix.join(writeRoot, `scratch-${newTag().slice(0, 8)}`);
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
      actor: { accountId: "conformance", conversationId: "conformance" },
      rules: rules(extra),
    });
    await run({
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

/**
 * Registers the `device-provider@2` conformance cases as one `describe` block, one `it` per case
 * (todo entries for the owner signature cases until #1556 phase 2). A case that does not apply to
 * the provider, or a bypass probe in a `policyFixture` run, is skipped with its reason.
 */
export function runDeviceProviderConformance(opts: DeviceProviderConformanceOptions): void {
  const env = runEnv(opts);
  describe(opts.name ?? "device-provider@2 conformance", () => {
    for (const c of cases) {
      const todos = c.todo?.(env) ?? null;
      if (todos !== null) {
        describe(c.name, () => {
          for (const t of todos) it.todo(t);
        });
        continue;
      }
      it(c.name, async (ctx) => {
        const reason = skipReason(c, env);
        if (reason !== null) {
          ctx.skip(reason);
          return;
        }
        try {
          await runCase(c, env);
        } catch (e) {
          if (e instanceof SkipCase) ctx.skip(e.message);
          throw e;
        }
      });
    }
  });
}

/**
 * Runs every case outside the test runner, one after another, and reports which passed, failed,
 * were skipped or are todo, in suite order: the suite's own self-test uses it to show that a
 * broken provider fails exactly the cases meant to catch it.
 */
export async function collectFailures(
  opts: DeviceProviderConformanceOptions,
): Promise<ConformanceOutcome> {
  const outcome: ConformanceOutcome = { passed: [], failed: [], skipped: [], todo: [] };
  const env = runEnv(opts);
  for (const c of cases) {
    try {
      const todos = c.todo?.(env) ?? null;
      if (todos !== null) {
        outcome.todo.push(...todos.map((t) => `${c.name}: ${t}`));
        continue;
      }
      const reason = skipReason(c, env);
      if (reason !== null) {
        outcome.skipped.push({ name: c.name, reason });
        continue;
      }
      await runCase(c, env);
      outcome.passed.push(c.name);
    } catch (error) {
      if (error instanceof SkipCase) outcome.skipped.push({ name: c.name, reason: error.message });
      else outcome.failed.push({ name: c.name, error });
    }
  }
  return outcome;
}
