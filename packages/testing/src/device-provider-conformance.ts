import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
 */

/** What {@link runDeviceProviderConformance} and {@link collectFailures} run against. */
export interface DeviceProviderConformanceOptions {
  /** The describe block's name (default `device-provider@2 conformance`). */
  name?: string;
  /** A provider; called once per case. */
  provider: () => DeviceProvider;
  /**
   * A running instance of a fresh device on `provider` (the one the case uses), and how to remove
   * it again (also after the case destroyed the instance). Called once per case.
   */
  handle: (provider: DeviceProvider) => Promise<{ h: SandboxHandle; dispose(): Promise<void> }>;
  /**
   * A reachable private-range HTTP server answering any `GET /` with a 2xx, provided by the test
   * harness behind the provider (what a private host on the device's network is). Without it the
   * private host case is skipped.
   */
  privateTarget?: { host: string; port: number };
  /**
   * The provider's documented refusal of a private address, matched against the refused command's
   * output; required with `privateTarget` when the provider does not declare `privateHosts`.
   */
  privateRefusal?: RegExp;
  /**
   * The write roots the suite sends: `"scoped"` (a directory under the instance's workspace) or
   * `"instance"` (the whole instance, what the kernel sends a device without an owner). Default:
   * `"scoped"` when the provider declares `owner`, else `"instance"`; `"instance"` skips the
   * writeRoots case. An owner provider only ever gets scoped roots.
   */
  writeRoots?: "scoped" | "instance";
  /**
   * For `owner` providers: the key that signs approvals and the device id they are bound to.
   * TODO(#1556 phase 2): `key` becomes the phase 2 `fakeAuthenticator()` from
   * `packages/testing/src/fake-authenticator.ts` (signing a `SignedApproval` checked against a
   * `PinnedKey`); the owner case is a todo until then.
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
  provider: DeviceProvider;
  declarations: DeviceProviderDeclarations;
  opts: DeviceProviderConformanceOptions;
  mode: "scoped" | "instance";
}

interface RunEnv extends CaseEnv {
  h: SandboxHandle;
  /** The write root of the scoped mode (under the instance's workspace). */
  writeRoot: string;
  rules(extra?: Partial<OperationRules>): OperationRules;
  request(command: string, extra?: Partial<OperationRules>, tag?: string): ExecRequest;
  /** Runs a command, checks the result's shape and returns it. */
  exec(command: string, extra?: Partial<OperationRules>): Promise<ExecResult>;
}

interface Case {
  name: string;
  /** A reason the case does not apply, decided before an instance is made. */
  skip?(env: CaseEnv): string | null;
  /** Todo entries registered instead of running (the case is not implementable yet). */
  todo?(env: CaseEnv): string[] | null;
  run?(env: RunEnv): Promise<void>;
}

const signal = () => AbortSignal.timeout(WAIT_MS + 10_000);
const newTag = () => randomUUID();

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Polls `check` until it returns a value other than undefined; throws after {@link WAIT_MS}. */
async function until<T>(what: string, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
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

/** Whether a {@link curlCode} run reached a server that answered with a 2xx or 3xx. */
const reached = (r: ExecResult) => r.exitCode === 0 && /^[23]\d\d$/.test(r.stdout.trim());

const output = (r: ExecResult) =>
  `exit ${r.exitCode}, stdout ${JSON.stringify(r.stdout)}, stderr ${JSON.stringify(r.stderr)}`;

/** Whether a report entry names `host` (bare, or with the target's port). */
function namesHost(entry: string, host: string, port: number): boolean {
  const bracketed = host.includes(":") ? `[${host}]` : host;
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
    name: "a private host is refused, then admitted",
    skip: ({ opts }) =>
      opts.privateTarget === undefined
        ? "no privateTarget: the harness provides no reachable private-range echo server behind this provider"
        : null,
    async run(env) {
      const target = env.opts.privateTarget as { host: string; port: number };
      const host = target.host.includes(":") ? `[${target.host}]` : target.host;
      const cmd = curlCode(`http://${host}:${target.port}/`, 5);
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
    skip: ({ mode }) =>
      mode === "instance"
        ? 'writeRoots "instance": the whole instance is writable, so nothing in it lies outside'
        : null,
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
      let refusal: unknown;
      try {
        await env.provider.writeFile(env.h, { path: outside, bytes, rules }, signal());
      } catch (e) {
        refusal = e;
      }
      assert(
        isSandboxScopeDeniedError(refusal),
        `writeFile to ${outside} (outside writeRoots ${env.writeRoot}) must throw SandboxScopeDeniedError, got ${refusal === undefined ? "success" : String(refusal)}`,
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
    name: "abort kills",
    async run(env) {
      const tag = newTag();
      const ac = new AbortController();
      const running = env.provider.exec(env.h, env.request("sleep 30", {}, tag), ac.signal);
      running.catch(() => {});
      await until("the command to run", async () => {
        const s = await env.provider.backgroundStatus(env.h, { tag }, signal());
        return s.state === "running" ? true : undefined;
      });
      const t0 = Date.now();
      ac.abort(new Error("conformance abort"));
      const r = parseExecResult(await running);
      const elapsed = Date.now() - t0;
      assert(elapsed < 5_000, `an aborted exec returns within 5 s, took ${elapsed} ms`);
      assert.equal(r.exitCode, null, "an aborted exec has no exit code");
      assert.equal(r.timedOut, false, "an aborted exec did not time out");
      const status = await env.provider.backgroundStatus(env.h, { tag }, signal());
      assert.equal(status.state, "exited", "the aborted command is no longer running");
    },
  },
  {
    name: "gone",
    async run(env) {
      await env.provider.destroy(env.h, signal(), null);
      const expectGone = async (what: string, call: () => Promise<unknown>) => {
        let error: unknown;
        try {
          await call();
        } catch (e) {
          error = e;
        }
        assert(
          isSandboxGoneError(error),
          `${what} on a destroyed instance must throw SandboxGoneError, got ${error === undefined ? "success" : String(error)}`,
        );
      };
      await expectGone("exec", () => env.provider.exec(env.h, env.request("true"), signal()));
      await expectGone("backgroundStatus", () =>
        env.provider.backgroundStatus(env.h, { tag: newTag() }, signal()),
      );
      await expectGone("backgroundTail", () =>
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
    todo: ({ declarations }) =>
      declarations.owner
        ? ["forged", "expired", "replayed", "retargeted", "valid"].map((kind) =>
            kind === "valid"
              ? "valid: an exec with outsideSandbox and a valid SignedApproval from fakeAuthenticator runs (verifySignedApproval against the PinnedKey; lands with #1556 phase 2)"
              : `${kind}: an exec with outsideSandbox and a ${kind} SignedApproval from fakeAuthenticator throws approval_signature_invalid (verifySignedApproval against the PinnedKey; lands with #1556 phase 2)`,
          )
        : null,
  },
  {
    name: "the allowlist holds",
    skip: ({ declarations }) =>
      !declarations.egressAllowlist
        ? "the provider does not declare egressAllowlist"
        : declarations.owner
          ? "owner providers never get an allowlist"
          : null,
    async run(env) {
      const publicNetwork = { allowlist: ["example.com"] };
      const allowed = await env.exec(curlCode("http://example.com/", 10), { publicNetwork });
      assert(reached(allowed), `example.com on the allowlist must be reached: ${output(allowed)}`);
      const refused = await env.exec(curlCode("http://example.org/", 10), { publicNetwork });
      assert(
        !reached(refused),
        `example.org off the allowlist must be refused: ${output(refused)}`,
      );
    },
  },
];

function caseEnv(opts: DeviceProviderConformanceOptions): CaseEnv {
  const provider = opts.provider();
  const declarations = assertDeviceProviderDeclarations(provider.declarations);
  const mode = declarations.owner ? "scoped" : (opts.writeRoots ?? "instance");
  assert(
    !(declarations.owner && opts.writeRoots === "instance"),
    'an owner provider only gets scoped write roots, never "instance"',
  );
  return { provider, declarations, opts, mode };
}

async function runCase(c: Case, env: CaseEnv): Promise<void> {
  const run = c.run;
  if (run === undefined) return;
  const { h, dispose } = await env.opts.handle(env.provider);
  try {
    const writeRoot = posix.join(rootsOf(h).workspace, "conformance-root");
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
      h,
      writeRoot,
      rules,
      request,
      exec: async (command, extra) =>
        parseExecResult(await env.provider.exec(h, request(command, extra), signal())),
    });
  } finally {
    await dispose();
  }
}

/**
 * Registers the `device-provider@2` conformance cases as one `describe` block, one `it` per case:
 * `metadata is refused`, `a private host is refused, then admitted`, `a loopback listener is
 * reached from a second exec`, `writes are refused outside writeRoots`, `abort kills`, `gone`,
 * `owner providers refuse bad signatures` (todo entries for owner providers until #1556 phase 2)
 * and `the allowlist holds`. A case that does not apply to the provider is skipped with its reason.
 */
export function runDeviceProviderConformance(opts: DeviceProviderConformanceOptions): void {
  describe(opts.name ?? "device-provider@2 conformance", () => {
    for (const c of cases) {
      const todos = c.todo?.(caseEnv(opts)) ?? null;
      if (todos !== null) {
        describe(c.name, () => {
          for (const t of todos) it.todo(t);
        });
        continue;
      }
      it(c.name, async (ctx) => {
        const env = caseEnv(opts);
        const reason = c.skip?.(env) ?? null;
        if (reason !== null) {
          ctx.skip(reason);
          return;
        }
        await runCase(c, env);
      });
    }
  });
}

/**
 * Runs every case outside the test runner, one after another, and reports which passed, failed,
 * were skipped or are todo, in suite order: the suite's own self-test uses it to show that a
 * broken provider fails exactly the case meant to catch it.
 */
export async function collectFailures(
  opts: DeviceProviderConformanceOptions,
): Promise<ConformanceOutcome> {
  const outcome: ConformanceOutcome = { passed: [], failed: [], skipped: [], todo: [] };
  for (const c of cases) {
    try {
      const env = caseEnv(opts);
      const todos = c.todo?.(env) ?? null;
      if (todos !== null) {
        outcome.todo.push(...todos.map((t) => `${c.name}: ${t}`));
        continue;
      }
      const reason = c.skip?.(env) ?? null;
      if (reason !== null) {
        outcome.skipped.push({ name: c.name, reason });
        continue;
      }
      await runCase(c, env);
      outcome.passed.push(c.name);
    } catch (error) {
      outcome.failed.push({ name: c.name, error });
    }
  }
  return outcome;
}
