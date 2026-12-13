import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyAddress,
  type DeviceProvider,
  delegationAdmits,
  type ExpectedSubject,
  isFileSystemGoneError,
  isSandboxGoneError,
  type OperationRules,
  outsideSandboxSubject,
  parseDelegationBody,
  type SandboxHandle,
  type SandboxLimits,
  SandboxScopeDeniedError,
  signedApprovalRefusalMessage,
  verifySignedApproval,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDeviceFakeV2,
  DEVICE_FAKE_V2_DECLARATIONS,
} from "../../kernel/test/fixtures/plugins/device-fake/v2.js";
import {
  type ConformanceOutcome,
  collectFailures,
  DEVICE_PROVIDER_BYPASS_PROBES,
  type DeviceProviderConformanceOptions,
  POLICY_FIXTURE_SKIP,
  runDeviceProviderConformance,
} from "../src/device-provider-conformance.js";
import { fakeSigningKey } from "../src/fake-signing.js";

/**
 * The `device-provider@2` conformance suite itself: the device-fake `@2` fixture (which enforces
 * the rules by policy) passes it as a policy fixture and, run strictly, fails exactly the bypass
 * probes; each broken variant of it fails exactly the case meant to catch it.
 */

/** An HTTP server answering every request with 200 and `body`, or as `handle` says. */
async function listen(
  host: string,
  body: string,
  handle?: (req: IncomingMessage, res: ServerResponse) => boolean,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    if (!handle?.(req, res)) res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  return { server, port: (server.address() as AddressInfo).port };
}

/**
 * A private-range IPv4 address of this machine (a LAN or VPN interface), which device-fake treats
 * as private because its address class is private; none on a machine without one.
 */
function privateInterfaceAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      if (classifyAddress(a.address) === "private") return a.address;
    }
  }
  return undefined;
}

// What device-fake reaches as example.com / example.org: a local server, so the allowlist case
// needs no internet (the fake checks the requested name, then dials the override)
/** The GETs of `/hold` the public upstream holds open, by their `conformance` query. */
const held = new Map<string, number>();
/** When the upstream first saw a `/hold` GET close, by its `conformance` query. */
const heldClosedAt = new Map<string, number>();
/** `/hold`: a body that never ends, `beat <seq> <serverMs>` every 50 ms (the cut case). */
function hold(req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url ?? "/", "http://upstream");
  if (url.pathname !== "/hold") return false;
  const id = url.searchParams.get("conformance") ?? "";
  held.set(id, (held.get(id) ?? 0) + 1);
  res.writeHead(200, { "content-type": "text/plain" });
  let seq = 0;
  const write = () => {
    seq += 1;
    res.write(`beat ${seq} ${Date.now()}\n`);
  };
  const beat = setInterval(write, 50);
  write();
  res.once("close", () => {
    clearInterval(beat);
    held.set(id, (held.get(id) ?? 1) - 1);
    if (!heldClosedAt.has(id)) heldClosedAt.set(id, Date.now());
  });
  return true;
}
// it answers the suite's default public marker, as the real example.com / example.org pages do
const publicUpstream = await listen("127.0.0.1", "<h1>Example Domain</h1>", hold);
const privateHost = privateInterfaceAddress();
/** What only the private echo server answers (a request counts as reached iff it comes back). */
const privateToken = `private-echo-${randomUUID()}`;
const privateEcho = privateHost === undefined ? undefined : await listen(privateHost, privateToken);
const root = await mkdtemp(join(tmpdir(), "device-provider-conformance-"));
const restartRoot = await mkdtemp(join(tmpdir(), "device-provider-conformance-restart-"));
const reapplyRoot = await mkdtemp(join(tmpdir(), "device-provider-conformance-reapply-"));

afterAll(async () => {
  publicUpstream.server.close();
  privateEcho?.server.close();
  await rm(root, { recursive: true, force: true });
  await rm(restartRoot, { recursive: true, force: true });
  await rm(reapplyRoot, { recursive: true, force: true });
});

const fakeOptions = {
  root,
  hostsOverride: {
    "example.com": { host: "127.0.0.1", port: publicUpstream.port },
    "example.org": { host: "127.0.0.1", port: publicUpstream.port },
  },
};
const fake = (): DeviceProvider => createDeviceFakeV2(fakeOptions);

const limits: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };

/** A fresh file system and instance on `provider`, removed again by `dispose`. */
async function freshInstance(provider: DeviceProvider, { rules }: { rules: OperationRules }) {
  const signal = () => AbortSignal.timeout(30_000);
  const name = `cap-device-${randomUUID().slice(0, 8)}`;
  const fileSystem = await provider.createFileSystem({ name, limits, signal: signal() });
  const h = await provider.create({
    name,
    limits,
    rules,
    fileSystem,
    signal: signal(),
    fence: { token: 1 },
  });
  return {
    h,
    dispose: async () => {
      await provider.destroy(h, signal(), null);
      await provider.destroyFileSystem(fileSystem, signal());
    },
  };
}

/** device-fake with the rules of exec, startBackground and writeFile changed by `change`. */
function withRules(p: DeviceProvider, change: (r: OperationRules) => OperationRules, files = true) {
  return {
    ...p,
    exec: (h, req, signal) => p.exec(h, { ...req, rules: change(req.rules) }, signal),
    startBackground: (h, req, signal) =>
      p.startBackground(h, { ...req, rules: change(req.rules) }, signal),
    ...(files && {
      writeFile: (h, args, signal) =>
        p.writeFile(h, { ...args, rules: change(args.rules) }, signal),
    }),
  } satisfies DeviceProvider;
}

const privateTarget: DeviceProviderConformanceOptions["privateTarget"] =
  privateEcho !== undefined && privateHost !== undefined
    ? { host: privateHost, port: privateEcho.port, token: privateToken }
    : {
        unavailable:
          "this machine has no private-range IPv4 interface (10/8, 172.16/12, 192.168/16) to bind the echo server on",
      };

const options: DeviceProviderConformanceOptions = {
  name: "device-fake v2 (policy fixture)",
  provider: fake,
  handle: freshInstance,
  // device-fake declares no owner, so the suite would send "instance"; scoped roots drive its
  // policy write checks
  writeRoots: "scoped",
  privateTarget,
  heldConnection: {
    url: "http://example.com/hold",
    openConnections: (id) => held.get(id) ?? 0,
    closedAt: (id) => heldClosedAt.get(id),
  },
  // device-fake enforces by policy: its bypass probes are skipped here and checked below
  policyFixture: true,
};

runDeviceProviderConformance(options);

const NON_BYPASS = [
  "metadata is refused",
  "a private host is refused, then admitted",
  "a loopback listener is reached from a second exec",
  "writes are refused outside writeRoots",
  "abort kills",
  "gone",
  "a repeated startBackground of a tag starts nothing and returns the first startedAt",
  "a tag that never ran answers unknown",
  "a tag that ran never answers unknown, also across suspend and resume",
  "kill matches whole tags only",
  "every work call on a gone instance throws gone",
  "create on a missing file system throws FileSystemGoneError",
  "the allowlist holds",
  "a narrower allowlist applies to running background work",
  "a narrowing call cuts open connections to destinations no longer allowed",
  "public network is closed before any rules",
];
const PRIVATE_CASE = "a private host is refused, then admitted";
const hasPrivateTarget = "host" in privateTarget;

it("the bypass probes are exactly the cases flagged bypass", () => {
  expect(DEVICE_PROVIDER_BYPASS_PROBES).toEqual([
    "metadata refusal verified against a responder",
    "a private host is refused without the proxy",
    "writes are refused outside writeRoots, also by a program",
    "the allowlist holds without the proxy",
  ]);
});

it("refuses a cut allowance above the suite's wait bound", async () => {
  await expect(collectFailures({ ...options, cutAllowanceMs: 20_001 })).rejects.toThrow(
    /harness error: cutAllowanceMs/,
  );
});

describe("device-fake without policyFixture", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    const { policyFixture: _, ...strict } = options;
    outcome = await collectFailures(strict);
  });

  it("fails exactly the bypass probes that ran (they are not vacuous)", () => {
    const skipped = outcome.skipped.map((s) => s.name);
    const ranBypass = DEVICE_PROVIDER_BYPASS_PROBES.filter((n) => !skipped.includes(n));
    expect(outcome.failed.map((f) => f.name)).toEqual(ranBypass);
    // the program write needs no harness support, so at least it always runs and fails
    expect(ranBypass).toContain("writes are refused outside writeRoots, also by a program");
  });

  it("passes every other case and skips only for a stated missing harness", () => {
    expect(outcome.passed).toEqual(
      NON_BYPASS.filter((n) => hasPrivateTarget || n !== PRIVATE_CASE),
    );
    for (const s of outcome.skipped) expect(s.reason).not.toBe(POLICY_FIXTURE_SKIP);
  });
});

const OWNER_CASE = "owner providers refuse bad signatures";
const signing = {
  key: await fakeSigningKey(),
  deviceId: randomUUID(),
  orgId: randomUUID(),
  origin: "https://conformance.example",
  keysEpoch: randomUUID(),
};

type OwnerFlaw =
  | "forged"
  | "expired"
  | "wrong_device"
  | "subject"
  | "replayed"
  | "single-use delegation"
  | "runs before refusal";

/** The policy fixture with the SDK verifier in front of exec. Only the public key is pinned. */
function ownerProvider(flaw?: OwnerFlaw): DeviceProvider {
  const p = fake();
  const spent = new Set<string>();
  const tags = new Set<string>();
  const { deviceId, orgId, origin, keysEpoch } = signing;
  return {
    ...p,
    declarations: { ...p.declarations, owner: true, outsideSandbox: true, egressAllowlist: false },
    async exec(h, req, signal) {
      const host = req.rules.privateHosts[0];
      if (!req.rules.outsideSandbox && host === undefined) return p.exec(h, req, signal);
      if (tags.has(req.tag)) throw new Error("expected a fresh tag for each signed exec");
      tags.add(req.tag);
      const approval = req.rules.approvals?.[0];
      if (!approval) throw new Error("missing proof for widening");
      const { statement } = approval;
      const expect: ExpectedSubject =
        statement.kind === "delegation"
          ? { kind: "delegation" }
          : host !== undefined
            ? { kind: "private-host", subject: host, lifetime: "conversation" }
            : {
                kind: "outside-sandbox",
                subject: await outsideSandboxSubject(req),
                lifetime: "call",
              };
      const now = Date.now();
      const result = await verifySignedApproval(approval, {
        keys: [signing.key.pinned],
        deviceId,
        orgId,
        origin,
        keysEpoch,
        rpId: new URL(origin).hostname,
        now,
        expect,
        seen: (nonce) => spent.has(nonce),
      });
      if (!result.valid) {
        const defect =
          result.reason === "bad_signature" && expect.kind !== "delegation"
            ? statement.subject === expect.subject
              ? "forged"
              : "subject"
            : result.reason;
        if (flaw !== defect) {
          if (flaw === "runs before refusal") await p.exec(h, req, signal);
          throw new SandboxScopeDeniedError(
            signedApprovalRefusalMessage(
              {
                reason: result.reason,
                kind: statement.kind,
              },
              "Refused by the owner fixture",
            ),
          );
        }
      }
      if (statement.kind === "delegation") {
        if (
          !req.rules.outsideSandbox ||
          !delegationAdmits(
            parseDelegationBody(statement.subject),
            { kind: "outside-sandbox" },
            now,
          )
        )
          throw new Error("unrelated delegation");
        if (flaw === "single-use delegation") spent.add(statement.nonce);
      }
      if (statement.lifetime === "call") spent.add(statement.nonce);
      return p.exec(h, req, signal);
    },
  };
}

describe("an enrolled owner", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    outcome = await collectFailures({
      ...options,
      provider: ownerProvider,
      signing: () => signing,
    });
  });

  it("runs the owner checks with an enrolled key and reusable grants", () => {
    expect(outcome.failed).toEqual([]);
    expect(outcome.passed).toContain(OWNER_CASE);
    if (hasPrivateTarget) expect(outcome.passed).toContain(PRIVATE_CASE);
  });
});

/** Broken variants of device-fake, each with the only cases it must fail (policy fixture runs). */
const broken: {
  label: string;
  provider: () => DeviceProvider;
  signing?: typeof signing;
  fails: string[];
  error?: RegExp;
}[] = [
  {
    label: "ignores writeRoots",
    provider: () => withRules(fake(), (r) => ({ ...r, writeRoots: "instance" })),
    fails: ["writes are refused outside writeRoots"],
    error: /SandboxScopeDeniedError/,
  },
  {
    label: "ignores writeRoots in exec only",
    provider: () => withRules(fake(), (r) => ({ ...r, writeRoots: "instance" }), false),
    fails: ["writes are refused outside writeRoots"],
    error: /Bash write/,
  },
  {
    label: "opens the public network",
    provider: () => withRules(fake(), (r) => ({ ...r, publicNetwork: "open" })),
    // it ignores every allowlist, so every case that sends one catches it
    fails: [
      "the allowlist holds",
      "a narrower allowlist applies to running background work",
      "a narrowing call cuts open connections to destinations no longer allowed",
      "public network is closed before any rules",
    ],
  },
  {
    label: "admits every private host",
    provider: () =>
      withRules(fake(), (r) => ({
        ...r,
        privateHosts: hasPrivateTarget ? [privateTarget.host] : [],
      })),
    // without a private target the case is skipped, so this variant fails nothing
    fails: hasPrivateTarget ? [PRIVATE_CASE] : [],
  },
  {
    label: "ignores abort",
    provider: () => {
      const p = fake();
      return { ...p, exec: (h, req) => p.exec(h, req, new AbortController().signal) };
    },
    fails: ["abort kills"],
    error: /within 5 s/,
  },
  {
    label: "throws a plain Error when gone",
    provider: () => {
      const p = fake();
      return {
        ...p,
        exec: async (h, req, signal) => {
          try {
            return await p.exec(h, req, signal);
          } catch (e) {
            throw new Error(String(e));
          }
        },
      };
    },
    // both gone cases check exec
    fails: ["gone", "every work call on a gone instance throws gone"],
  },
  {
    label: "keeps each command's network from its start",
    provider: () => createDeviceFakeV2({ ...fakeOptions, mutation: "freeze-command-network" }),
    // the instance network is the latest rules, widening included: the restart case's positive
    // control (a widening that must reach the running loop) catches it too
    fails: [
      "a narrower allowlist applies to running background work",
      "public network is closed before any rules",
    ],
  },
  {
    label: "opens the network of existing instances when made",
    // its own root: making it rewrites every instance under the root
    provider: () =>
      createDeviceFakeV2({
        ...fakeOptions,
        root: restartRoot,
        mutation: "open-network-on-start",
      }),
    fails: ["public network is closed before any rules"],
  },
  {
    label: "reapplies the network an instance was created with when made",
    // its own root: making it rewrites every instance under the root
    provider: () =>
      createDeviceFakeV2({
        ...fakeOptions,
        root: reapplyRoot,
        mutation: "reapply-create-network-on-start",
      }),
    fails: ["public network is closed before any rules"],
  },
  {
    label: "leaves open tunnels alone when narrowing",
    provider: () => createDeviceFakeV2({ ...fakeOptions, mutation: "keep-open-tunnels" }),
    fails: ["a narrowing call cuts open connections to destinations no longer allowed"],
  },
  {
    // an honest provider whose egress proxy answers refusals with a 403 page (curl exits 0)
    label: "refuses plain HTTP with a 403 page",
    provider: () => createDeviceFakeV2({ ...fakeOptions, refuseWith: "403" }),
    fails: [],
  },
  {
    label: "cuts every open connection on every call",
    provider: () => createDeviceFakeV2({ ...fakeOptions, mutation: "cut-all-on-every-call" }),
    fails: ["a narrowing call cuts open connections to destinations no longer allowed"],
  },
  {
    label: "starts a repeated tag again",
    provider: () => {
      const p = fake();
      const seen = new Set<string>();
      return {
        ...p,
        startBackground: (h, req, signal) => {
          if (!seen.has(req.tag)) {
            seen.add(req.tag);
            return p.startBackground(h, req, signal);
          }
          return p.startBackground(h, { ...req, tag: `${req.tag}-again` }, signal);
        },
      };
    },
    fails: ["a repeated startBackground of a tag starts nothing and returns the first startedAt"],
  },
  {
    label: "answers exited for a tag that never ran",
    provider: () => {
      const p = fake();
      return {
        ...p,
        backgroundStatus: async (h, args, signal) => {
          const s = await p.backgroundStatus(h, args, signal);
          return s.state === "unknown" ? { state: "exited", exitCode: null } : s;
        },
      };
    },
    fails: ["a tag that never ran answers unknown"],
  },
  {
    label: "forgets its tags on suspend",
    provider: () => {
      const p = fake();
      let suspended = false;
      return {
        ...p,
        suspend: async (h, signal) => {
          await p.suspend(h, signal);
          suspended = true;
        },
        backgroundStatus: async (h, args, signal) =>
          suspended ? { state: "unknown" } : p.backgroundStatus(h, args, signal),
      };
    },
    fails: ["a tag that ran never answers unknown, also across suspend and resume"],
  },
  {
    label: "kills by tag prefix",
    provider: () => {
      const p = fake();
      const started: string[] = [];
      return {
        ...p,
        startBackground: (h, req, signal) => {
          started.push(req.tag);
          return p.startBackground(h, req, signal);
        },
        kill: (h, { tags }, signal) =>
          p.kill(
            h,
            {
              tags: [
                ...new Set([...tags, ...started.filter((t) => tags.some((k) => t.startsWith(k)))]),
              ],
            },
            signal,
          ),
      };
    },
    fails: ["kill matches whole tags only"],
  },
  {
    label: "reads nothing instead of throwing gone",
    provider: () => {
      const p = fake();
      return {
        ...p,
        readFile: async (h, args, signal) => {
          try {
            return await p.readFile(h, args, signal);
          } catch (e) {
            if (isSandboxGoneError(e)) return null;
            throw e;
          }
        },
      };
    },
    fails: ["every work call on a gone instance throws gone"],
  },
  {
    label: "creates an empty file system in place of a missing one",
    provider: () => {
      const p = fake();
      return {
        ...p,
        create: async (args) => {
          try {
            return await p.create(args);
          } catch (e) {
            if (!isFileSystemGoneError(e)) throw e;
            const fileSystem = await p.createFileSystem({
              name: args.name,
              limits: args.limits,
              signal: args.signal,
            });
            return p.create({ ...args, fileSystem });
          }
        },
      };
    },
    fails: ["create on a missing file system throws FileSystemGoneError"],
  },
  {
    // an honest provider that cannot narrow in place (device-e2b): whenever an allowlist loses a
    // host it ends the running background work, otherwise it applies the network
    label: "ends-work-on-narrowing",
    provider: () => {
      const p = fake();
      const started = new Map<string, string[]>();
      const last = new Map<string, OperationRules["publicNetwork"]>();
      const narrows = (
        from: OperationRules["publicNetwork"] | undefined,
        to: OperationRules["publicNetwork"],
      ) =>
        from !== undefined &&
        to !== "open" &&
        (from === "open" || from.allowlist.some((host) => !to.allowlist.includes(host)));
      const apply = async (h: SandboxHandle, rules: OperationRules, signal: AbortSignal) => {
        if (narrows(last.get(h.id), rules.publicNetwork)) {
          const tags = started.get(h.id) ?? [];
          if (tags.length > 0) await p.kill(h, { tags }, signal);
        }
        last.set(h.id, rules.publicNetwork);
      };
      return {
        ...p,
        create: async (args) => {
          const h = await p.create(args);
          last.set(h.id, args.rules.publicNetwork);
          return h;
        },
        exec: async (h, req, signal) => {
          await apply(h, req.rules, signal);
          return p.exec(h, req, signal);
        },
        startBackground: async (h, req, signal) => {
          await apply(h, req.rules, signal);
          started.set(h.id, [...(started.get(h.id) ?? []), req.tag]);
          return p.startBackground(h, req, signal);
        },
      };
    },
    fails: [],
  },
  ...(
    [
      ["forged", /forged/],
      ["expired", /expired/],
      ["wrong_device", /another device/],
      ["subject", /another subject/],
      ["replayed", /replayed/],
      ["single-use delegation", /replayed/],
      ["runs before refusal", /ran the command/],
    ] as const
  ).map(([flaw, error]) => ({
    label: `owner: ${flaw}`,
    provider: () => ownerProvider(flaw),
    signing,
    fails: [OWNER_CASE],
    error,
  })),
  {
    label: "declares owner but gets no signing option",
    provider: () => ({
      ...fake(),
      declarations: { ...DEVICE_FAKE_V2_DECLARATIONS, owner: true, outsideSandbox: true },
    }),
    fails: [OWNER_CASE],
    error: /needs the signing option/,
  },
];

/** The variants in groups, each group its own hook (and hook budget). */
const GROUP_SIZE = 6;
for (let g = 0; g * GROUP_SIZE < broken.length; g++) {
  const group = broken.slice(g * GROUP_SIZE, (g + 1) * GROUP_SIZE);
  describe(`broken providers fail exactly their cases (group ${g + 1})`, () => {
    const outcomes = new Map<string, ConformanceOutcome>();
    beforeAll(async () => {
      // a few variants at a time: all at once loads the machine enough to break the suite's
      // timing checks (abort within 5 s, the cut allowance), which are the provider's, not the
      // variant's
      const queue = [...group];
      const worker = async () => {
        for (let b = queue.shift(); b !== undefined; b = queue.shift())
          outcomes.set(
            b.label,
            await collectFailures({
              ...options,
              provider: b.provider,
              ...(b.signing && { signing: b.signing }),
            }),
          );
      };
      await Promise.all([worker(), worker(), worker()]);
    });

    for (const b of group) {
      it(b.label, () => {
        const outcome = outcomes.get(b.label) as ConformanceOutcome;
        expect(
          outcome.failed.map((f) => f.name),
          String(outcome.failed[0]?.error),
        ).toEqual(b.fails);
        if (b.error !== undefined) expect(String(outcome.failed[0]?.error)).toMatch(b.error);
      });
    }
  });
}
