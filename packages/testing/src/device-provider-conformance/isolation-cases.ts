import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  classifyAddress,
  type ExecResult,
  isSandboxScopeDeniedError,
  type OperationRules,
} from "@capybara-hq/plugin-sdk";
import {
  answered,
  curlBody,
  curlBodyNoProxy,
  expectRejects,
  harnessGet,
  newTag,
  output,
  rawHttp,
  requireNode,
  scoped,
  signal,
  succeeded,
  until,
  urlHost,
} from "./helpers.js";
import { probeReader } from "./probe-reader.js";
import {
  type Case,
  type CaseEnv,
  type DeviceProviderConformanceOptions,
  E2B_RESIDUAL,
  ProbeReadError,
} from "./types.js";

/** The cloud metadata host names a report must never carry. */
const METADATA_NAMES = [
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];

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

const privateTargetOf = (opts: DeviceProviderConformanceOptions) =>
  opts.privateTarget !== undefined && "host" in opts.privateTarget ? opts.privateTarget : null;

function privateSkip({ opts }: CaseEnv): string | null {
  if (privateTargetOf(opts) !== null) return null;
  const detail =
    opts.privateTarget !== undefined && "unavailable" in opts.privateTarget
      ? opts.privateTarget.unavailable
      : "the harness provides no reachable private-range echo server behind this provider";
  return `no privateTarget: ${detail}`;
}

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

export const e2bMetadata: Case = {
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

export const isolationCases: Case[] = [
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
];
