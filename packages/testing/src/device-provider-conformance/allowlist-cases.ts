import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  type DeviceProvider,
  isStaleFenceError,
  type OperationRules,
  parseExecResult,
  rootsOf,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import {
  allowlist,
  answered,
  checkedProvider,
  curlBody,
  curlBodyNoProxy,
  expectRejects,
  harnessGet,
  isRefusal,
  newTag,
  output,
  rawHttp,
  readExecStatus,
  requireNode,
  signal,
  stateOf,
  succeeded,
  until,
  urlHost,
} from "./helpers.js";
import { probeLines, probeLoop, probeReader } from "./probe-reader.js";
import {
  type Case,
  CUT_ALLOWANCE_MS,
  type DeviceProviderConformanceOptions,
  LIMITS,
  SkipCase,
} from "./types.js";

function markerOf(opts: DeviceProviderConformanceOptions): string {
  const marker = opts.publicMarker ?? "Example Domain";
  if (marker.includes("'"))
    throw new Error(
      `harness error: publicMarker must not contain ' (the probes single-quote it): ${marker}`,
    );
  return marker;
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

export const allowlistCases: Case[] = [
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
