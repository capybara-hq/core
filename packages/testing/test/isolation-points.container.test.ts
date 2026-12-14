import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  ExtensionHost,
  ExtensionRegistry,
  ISOLATED_START_DIAGNOSTICS,
  kernelDb,
  type LaneStartSample,
  withOrgScope,
} from "@capybara-hq/kernel";
import type {
  ContextProvider,
  CounterProvider,
  Directory,
  FilePreviewArgs,
  FilePreviewProvider,
  WebFetchProvider,
  WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL } from "../../kernel/src/extensions/isolated/child-protocol.js";
// the kernel's render entry point attaches the file's read source to the args it passes; the
// harness's kernel runs from source, so this is the module instance its isolated adapter reads
import { previewSources } from "../../kernel/src/extensions/isolated/codecs/file-preview.js";
import {
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
} from "../../kernel/src/extensions/isolated/cold-start.js";
import { routeRateKey } from "../../kernel/src/extensions/routes/rate-limits.js";
import { selfSigned } from "../../kernel/test/net/self-signed.js";
import { type FakeExtensionName, fakeExtensionDir } from "../src/fixtures.js";
import {
  executionTierOf,
  expectIsolated,
  type IsolatedTestKernel,
  type IsolationSeamsInput,
  type IsolationStack,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "../src/isolation/index.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  waitFor,
} from "../src/kernel-helpers.js";
import { seedLoginSources } from "../src/login-sources.js";

// Runtime evidence for the extension points plan task 2.5b marks isolatable (catalog 10): for each
// point, a packed fixture provider runs on the real isolated tier (isolation profile only, like
// isolation.container.test.ts) and a kernel call through its registration is answered by the
// sandboxed child. Each fixture fails here if it would need full access: the harness grants only a
// review that asks for none (the kernel then refuses to start it), the tier must be isolated, and
// the answer names a process other than the kernel's.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${skip}`);
  });
});

const dirs: string[] = [];
let stack: IsolationStack | undefined;
afterAll(async () => {
  await stack?.stop();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sharedStack(): Promise<IsolationStack> {
  if (!probe.ok) throw new Error(probe.reason);
  stack ??= await startIsolationStack({
    engineSocket: probe.profile.engineSocket,
    stateDir: probe.profile.stateDirectory,
    image: probe.profile.image,
  });
  return stack;
}

/**
 * Starts an isolated test kernel running only `fixture`, with an org that enabled it, asserts the
 * fixture runs isolated under a grant with no full-access realm, then hands both to `use`.
 */
async function withIsolatedPoint(
  fixture: FakeExtensionName,
  use: (kernel: IsolatedTestKernel, orgId: string) => Promise<void>,
  /** The test seam's reviewed destinations sent to local fakes, and their CA. */
  net?: IsolationSeamsInput["net"],
  /** The fixture's deployment config (`extensionConfig`), e.g. a secret key. */
  extensionConfig?: Record<string, unknown>,
  /** The kernel's log lines, when the test checks them. */
  log?: (line: string) => void,
): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), `isolation-points-${fixture}-`));
  dirs.push(work);
  const archive = await packPluginArchive(fakeExtensionDir(fixture), work);
  const kernel = await startIsolatedTestKernel({
    stack: await sharedStack(),
    extensions: [archive.file],
    config: {
      roles: ["api", "worker"],
      ...(extensionConfig && { extensionConfig: { [fixture]: extensionConfig } }),
    },
    ...(net && { net }),
    ...(log && { log: { level: "debug", write: log } }),
  });
  try {
    await expectIsolated(kernel, fixture);
    expect(executionTierOf(kernel, fixture)).toBe("isolated");
    const raw = createDb(kernel.db.adminUrl, 1);
    try {
      const grant = await kernelDb(raw)
        .selectFrom("extension_revision_grants")
        .select(["realms", "state"])
        .where("plugin", "=", fixture)
        .where("state", "in", ["approved", "partially_revoked"])
        .executeTakeFirstOrThrow();
      // no full-access realm: the review placed it isolated
      expect(grant.realms).toEqual({});
      await createLocalAccount(kernelDb(raw), "points-admin");
    } finally {
      await raw.destroy();
    }
    const req = await login(kernel, "points-admin");
    const orgId = await createOrg(req, `Points ${fixture}`);
    await enableOrgExtension(req, orgId, fixture);
    await use(kernel, orgId);
  } finally {
    await kernel.close();
  }
}

/** The kernel-side registration of a point the fixture provides (the isolated adapter). */
function provided<T>(kernel: IsolatedTestKernel, plugin: string, point: `${string}@${number}`): T {
  const impl = kernel.app.get(ExtensionRegistry).current(plugin)?.provided.get(point);
  if (impl === undefined) throw new Error(`${plugin} provides no ${point}`);
  return impl as T;
}

/**
 * What kernel callers get for `plugin`'s `point`: the registry's entry (for a tracked point the
 * in-flight tracker's Proxy, else the isolated adapter itself) keeps the lane start budget of an
 * isolated point (#1519).
 */
function expectLaneStartBudget(kernel: IsolatedTestKernel, point: string, plugin: string): void {
  const listed = kernel.app
    .get(ExtensionRegistry)
    .list(point)
    .find((entry) => entry.plugin === plugin)?.impl;
  expect(listed).toBeDefined();
  expect(isolatedCallBudget(listed, 2_000)).toBe(2_000 + LANE_COLD_START_BUDGET_MS);
}

/**
 * The error code of a kernel answer, and nothing else of its body: a body may hold a token or
 * a secret, so a failure message names only this.
 */
async function errorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } };
    return typeof body.error?.code === "string" ? body.error.code : "no error code";
  } catch {
    return "not JSON";
  }
}

/** A signed-in account's session cookies on the kernel's port (password login, as a browser). */
async function sessionCookies(port: number, account: string, password: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-capybara-csrf": "1" },
    body: JSON.stringify({ login: account, password }),
  });
  if (res.status !== 200)
    throw new Error(`login answered HTTP ${res.status}: ${await errorCode(res)}`);
  await res.body?.cancel();
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/**
 * An open server-sent event stream: `next()` reads its next event block (the text between blank
 * lines), `ended` settles when the server ends the response or it fails, `close()` disconnects.
 */
async function openEvents(url: string, authorization: string) {
  const client = new AbortController();
  const res = await fetch(url, { headers: { authorization }, signal: client.signal });
  if (res.status !== 200 || !res.body)
    throw new Error(`the stream answered HTTP ${res.status}: ${await errorCode(res)}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let done = false;
  const blocks: string[] = [];
  const waiters: (() => void)[] = [];
  const wake = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  const ended = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buffered += chunk.value;
        let end = buffered.indexOf("\n\n");
        while (end >= 0) {
          blocks.push(buffered.slice(0, end));
          buffered = buffered.slice(end + 2);
          end = buffered.indexOf("\n\n");
        }
        wake();
      }
    } catch {
      // disconnected
    } finally {
      done = true;
      wake();
    }
  })();
  return {
    ended,
    async next(): Promise<string> {
      while (blocks.length === 0) {
        if (done) throw new Error("the event stream ended");
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      return blocks.shift() as string;
    },
    close() {
      client.abort();
    },
  };
}

/** The process id an answer names (`from process <pid>`). */
function answeringProcess(text: string): number {
  const match = /from process (\d+)/.exec(text);
  if (!match?.[1]) throw new Error(`no process in ${JSON.stringify(text)}`);
  return Number(match[1]);
}

describe.skipIf(skip !== null)(
  `isolatable extension points on the real isolated tier${skip ? ` (skipped: ${skip})` : ""}`,
  () => {
    it("context@1: the sandboxed provider adds its context", async () => {
      const starts: LaneStartSample[] = [];
      const events = channel(ISOLATED_START_DIAGNOSTICS);
      const capture = (event: unknown) => {
        const sample = event as LaneStartSample;
        if (sample.plugin === "isolation-context") starts.push(sample);
      };
      events.subscribe(capture);
      try {
        await withIsolatedPoint("isolation-context", async (kernel, orgId) => {
          const context = provided<ContextProvider>(kernel, "isolation-context", "context@1");
          expectLaneStartBudget(kernel, "context", "isolation-context");
          const runId = randomUUID();
          const result = await context.provide({
            orgId,
            accountId: randomUUID(),
            agentId: randomUUID(),
            agentName: "Points agent",
            conversationId: randomUUID(),
            runId,
            source: "web",
            role: "owner",
            ownerAccountId: randomUUID(),
            ownerName: "Owner",
            tools: [],
            config: {},
            signal: AbortSignal.timeout(30_000),
          });
          expect(result?.text).toMatch(new RegExp(`^context for Points agent in ${runId} from`));
          expect(answeringProcess(result?.text ?? "")).not.toBe(process.pid);
        });
        expect(starts.some((s) => s.kind === "serving" && s.milliseconds > 0)).toBe(true);
      } finally {
        events.unsubscribe(capture);
        console.info("context@1 admission to init (ms)", JSON.stringify(starts));
      }
    });

    it("directory@1: the sandboxed provider lists the org's members", async () => {
      await withIsolatedPoint("isolation-directory", async (kernel, orgId) => {
        const directory = provided<Directory>(kernel, "isolation-directory", "directory@1");
        expectLaneStartBudget(kernel, "directory", "isolation-directory");
        const page = await directory.listMembers({
          orgId,
          config: {},
          signal: AbortSignal.timeout(30_000),
        });
        expect(page.next).toBeUndefined();
        expect(page.members).toEqual([
          {
            externalId: `member-${orgId}`,
            tenantId: "points",
            emailVerified: false,
            displayName: expect.stringMatching(/^Member from process \d+$/),
            active: true,
          },
        ]);
        expect(answeringProcess(page.members[0]?.displayName ?? "")).not.toBe(process.pid);
      });
    });

    it("web-search@1: the sandboxed provider searches, its results filtered", async () => {
      await withIsolatedPoint("isolation-web-search", async (kernel, orgId) => {
        const search = provided<WebSearchProvider>(kernel, "isolation-web-search", "web-search@1");
        expectLaneStartBudget(kernel, "web-search", "isolation-web-search");
        const { results } = await search.search({
          query: "capybara points",
          blockedDomains: ["blocked.example"],
          maxResults: 5,
          orgId,
          config: {},
          signal: AbortSignal.timeout(30_000),
        });
        expect(results).toEqual([
          {
            title: expect.stringMatching(/^capybara points from process \d+$/),
            url: "https://points.example/search?q=capybara%20points",
          },
        ]);
        expect(answeringProcess(results[0]?.title ?? "")).not.toBe(process.pid);
      });
    });

    it("counter@1: the sandboxed counter reads its observations", async () => {
      await withIsolatedPoint("isolation-counter", async (kernel, orgId) => {
        const counter = provided<CounterProvider>(kernel, "isolation-counter", "counter@1");
        expectLaneStartBudget(kernel, "counter", "isolation-counter");
        const read = counter.readUsageCounters;
        if (!read) throw new Error("the counter offers no readUsageCounters");
        const day = {
          day: "2026-12-10",
          from: "2026-12-10T00:00:00.000Z",
          to: "2026-12-11T00:00:00.000Z",
        };
        const observations = await read({
          orgId,
          tz: "UTC",
          days: [day],
          config: {},
          signal: AbortSignal.timeout(30_000),
        });
        expect(observations).toEqual([
          {
            day: day.day,
            metric: expect.stringMatching(/^process-\d+$/),
            unit: "count",
            count: 1,
            observedAt: day.from,
          },
        ]);
        expect(Number(observations[0]?.metric.slice("process-".length))).not.toBe(process.pid);
        // only the SDK's methods crossed
        expect(counter.report).toBeUndefined();
      });
    });

    it("counter@1: a custom method is refused on the isolated tier", async () => {
      const work = await mkdtemp(join(tmpdir(), "isolation-points-legacy-counter-"));
      dirs.push(work);
      const legacy = "isolation-load-legacy-counter";
      const archive = await packPluginArchive(fakeExtensionDir(legacy), work);
      const lines: string[] = [];
      await expect(
        startIsolatedTestKernel({
          stack: await sharedStack(),
          extensions: [archive.file],
          config: { roles: ["api", "worker"] },
          log: { level: "warn", write: (line) => lines.push(line) },
        }),
      ).rejects.toThrow(
        `expected ${legacy} to run isolated, but the kernel serves no instance of it`,
      );
      // the closed refusal, never the extension's method name
      const logged = lines.join("\n");
      expect(logged).toMatch(
        /contract_refused|setup refused a provider method its extension point does not define/,
      );
      expect(logged).not.toContain("custom method: get");
    });

    it("file-preview@1: the sandboxed previewer reads the file through its grant", async () => {
      await withIsolatedPoint("isolation-file-preview", async (kernel, orgId) => {
        const { previewers } = provided<FilePreviewProvider>(
          kernel,
          "isolation-file-preview",
          "file-preview@1",
        );
        expectLaneStartBudget(kernel, "file-preview", "isolation-file-preview");
        const [text] = previewers;
        expect(text).toMatchObject({ id: "text", maxBytes: 1024 });
        if (!text?.render) throw new Error("the text previewer renders no view");
        const bytes = new TextEncoder().encode("hello points");
        const signal = AbortSignal.timeout(30_000);
        const args: FilePreviewArgs = {
          source: "share",
          orgId,
          shareId: randomUUID(),
          locale: "en",
          file: {
            id: randomUUID(),
            name: "hello.txt",
            contentType: "text/plain",
            size: bytes.length,
          },
          config: {},
          signal,
          read: async () => bytes,
        };
        // as the kernel's render entry point does once it authorized the file
        previewSources.set(args, {
          open: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
          deadline: performance.now() + 30_000,
        });
        const view = await text.render(args);
        expect(view.blocks).toEqual([
          { type: "text", markdown: expect.stringMatching(/^hello points from process \d+$/) },
        ]);
        const [block] = view.blocks;
        expect(answeringProcess(block?.type === "text" ? block.markdown : "")).not.toBe(
          process.pid,
        );
      });
    });
    it("runs policy hooks in the sandbox and denies failed decisions", async () => {
      await withIsolatedPoint("isolation-policy", async (kernel, orgId) => {
        const host = kernel.app.get(ExtensionHost);
        const run = (input: Record<string, unknown>) =>
          withOrgScope(orgId, () =>
            host.hooks.run(
              "tool.preExecute",
              {
                orgId,
                accountId: "account",
                agentId: "agent",
                agentVersion: 1,
                conversationId: "conversation",
                runId: "run",
                step: 1,
                callId: "call",
                toolKey: "echo",
                specHash: "hash",
                input,
              },
              new AbortController().signal,
            ),
          );
        const result = await run({ action: "deny", data: "x".repeat(150000) });
        expect(result).toMatchObject({
          allowed: false,
          cause: "deny",
          reason: expect.stringMatching(/^process-\d+-150000$/),
        });
        expect(result).not.toMatchObject({ reason: `process-${process.pid}-150000` });
        expect(await run({})).toEqual({ allowed: true });
        for (const action of ["malformed", "exit"])
          expect(await run({ action })).toMatchObject({ allowed: false, cause: "hook_error" });
      });
    });

    it("declared routes (catalog 12): the sandboxed child answers through the kernel's policy", async () => {
      await withIsolatedPoint("isolation-http", async (kernel) => {
        const pid = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-http/pid",
        });
        expect(pid.statusCode, pid.body).toBe(200);
        // answered by the child, and the kernel stripped its cookie and added its own headers
        expect((pid.json() as { pid: number }).pid).not.toBe(process.pid);
        expect(pid.headers).not.toHaveProperty("set-cookie");
        expect(pid.headers["x-frame-options"]).toBe("DENY");
        expect(pid.headers["x-content-type-options"]).toBe("nosniff");
        // Seed only this route's counter on the test Redis. A wrong type makes the
        // reservation fail without disrupting other clients or the sandbox itself.
        const redis = new Redis(kernel.redisUrl);
        const counter = routeRateKey("isolation-http", "GET /pid", { kind: "ip", ip: "127.0.0.1" });
        const probe = () =>
          kernel.http.inject({
            method: "GET",
            url: "/plugins/isolation-http/pid",
            remoteAddress: "127.0.0.1",
          });
        try {
          await redis.set(counter, "1000000", "EX", 60);
          const busy = await probe();
          expect(busy.statusCode).toBe(429);
          expect(busy.headers["retry-after"]).toBeDefined();
          await redis.del(counter);
          await redis.lpush(counter, "invalid");
          const unavailable = await probe();
          expect(unavailable.statusCode).toBe(503);
          expect(unavailable.json().error.code).toBe("extension.unavailable");
        } finally {
          await redis.del(counter);
          redis.disconnect();
        }
        // the kernel validates before the child is called
        const bad = await kernel.http.inject({
          method: "POST",
          url: "/plugins/isolation-http/echo/c1",
          headers: { "content-type": "application/json" },
          payload: { text: 1 },
        });
        expect(bad.statusCode).toBe(400);
        const echo = await kernel.http.inject({
          method: "POST",
          url: "/plugins/isolation-http/echo/c1?x=1",
          headers: { "content-type": "application/json", host: "attacker.example" },
          payload: { text: "hi" },
        });
        expect(echo.statusCode, echo.body).toBe(200);
        expect(echo.json()).toEqual({
          params: { id: "c1" },
          body: { text: "hi" },
          path: "/plugins/isolation-http/echo/c1",
          origin: "https://extension.invalid",
        });
        const away = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-http/away",
        });
        expect(away.statusCode).toBe(502);
        expect(away.json().error.code).toBe("extension.bad_response");
      });
    });
    it("declared routes (catalog 12): pulled bodies, written responses, streams and sockets", async () => {
      await withIsolatedPoint("isolation-http", async (kernel) => {
        // a 1 MiB body the child pulls through the credit stream
        const body = Buffer.alloc(1024 * 1024, 3);
        const size = await kernel.http.inject({
          method: "POST",
          url: "/plugins/isolation-http/size",
          headers: { "content-type": "application/octet-stream" },
          payload: body,
        });
        expect(size.statusCode, size.body).toBe(200);
        expect(size.json()).toEqual({
          length: body.byteLength,
          sum: (3 * body.byteLength) % 65_521,
        });
        // a 4 MiB unary response the child writes chunk by chunk
        const large = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-http/large",
        });
        expect(large.statusCode).toBe(200);
        expect(large.rawPayload.byteLength).toBe(4 * 1024 * 1024);
        expect(large.rawPayload.every((b) => b === 7)).toBe(true);
        // a streamed response, passed on as the child writes it
        const events = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-http/events",
        });
        expect(events.statusCode).toBe(200);
        expect(events.body).toBe("data: 0\n\ndata: 1\n\ndata: 2\n\n");
        // a WebSocket echoed by the sandboxed child through the kernel's socket
        const ws = new WebSocket(`ws://127.0.0.1:${kernel.port}/plugins/isolation-http/live`);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        const reply = new Promise<string>((resolve) =>
          ws.once("message", (data) => resolve(String(data))),
        );
        ws.send("hi");
        expect(await reply).toBe("echo hi");
        const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
        ws.close(1000);
        expect(await closed).toBe(1000);
      });
    });

    it("request bus subscriptions (catalog 12): an SSE route streams events until its client, the cap or a revocation ends it", async () => {
      const kernelLog: string[] = [];
      /**
       * The messages of the kernel's warnings and errors, for a failure message: only their fixed
       * `msg`, never their fields (which may carry child text or values).
       */
      const problems = () =>
        kernelLog
          .flatMap((line) => {
            try {
              const entry = JSON.parse(line) as { level?: unknown; msg?: unknown };
              return entry.level === "warn" || entry.level === "error" ? [String(entry.msg)] : [];
            } catch {
              return [];
            }
          })
          .join("\n");
      await withIsolatedPoint(
        "isolation-http",
        async (kernel, orgId) => {
          const port = kernel.port;
          if (port === undefined) throw new Error("the kernel listens on no port");
          const base = `http://127.0.0.1:${port}/plugins/isolation-http/orgs/${orgId}`;
          // member routes take a person's personal API token, never a session cookie
          const issued = await (await login(kernel, "points-admin"))({
            method: "POST",
            url: "/api/v1/me/tokens",
            payload: { name: "request bus" },
          });
          // the body holds the token: never in an assertion message
          expect(issued.statusCode).toBe(201);
          const auth = `Bearer ${(issued.json() as { token: string }).token}`;
          // the kernel bus's Redis: its subscriber holds one channel per topic with a listener
          const redis = new Redis(kernel.redisUrl, { lazyConnect: true });
          await redis.connect();
          const listening = async (topic: string) => {
            const [, count] = (await redis.pubsub("NUMSUB", `cap:isolation-http:${topic}`)) as [
              string,
              number,
            ];
            return Number(count);
          };
          const publish = async (body: unknown) => {
            const res = await fetch(`${base}/bus/publish`, {
              method: "POST",
              headers: { authorization: auth, "content-type": "application/json" },
              body: JSON.stringify(body),
            });
            if (res.status !== 200)
              throw new Error(`publish answered HTTP ${res.status}: ${await errorCode(res)}`);
          };
          try {
            // two requests subscribe; a publish reaches both streams through their own calls
            const one = await openEvents(`${base}/bus/events`, auth);
            const two = await openEvents(`${base}/bus/events`, auth);
            expect(await one.next()).toBe(": subscribed");
            expect(await two.next()).toBe(": subscribed");
            expect(await listening("board")).toBe(1);
            await publish({ card: 1 });
            expect(await one.next()).toBe('data: {"card":1}');
            expect(await two.next()).toBe('data: {"card":1}');
            // a client that goes away ends its request's subscription, not the other's
            one.close();
            await one.ended;
            await publish({ card: 2 });
            expect(await two.next()).toBe('data: {"card":2}');
            two.close();
            await two.ended;
            await waitFor(async () => (await listening("board")) === 0, 15_000, "no listener");

            // a call's limit: refused with an actionable error, and all end with the call
            const many = await fetch(
              `${base}/bus/many?n=${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL + 1}`,
              { headers: { authorization: auth } },
            );
            if (many.status !== 200)
              throw new Error(
                `many answered HTTP ${many.status}: ${await errorCode(many)}\n${problems()}`,
              );
            const answer = (await many.json()) as { subscribed: number; error?: string };
            expect(answer.subscribed).toBe(ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL);
            expect(answer.error).toContain(
              `${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL} live subscriptions`,
            );
            await waitFor(
              async () =>
                (await listening("many-0")) === 0 &&
                (await listening(`many-${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL - 1}`)) === 0,
              15_000,
              "the call's subscriptions to end",
            );
            const again = await fetch(`${base}/bus/many?n=2`, { headers: { authorization: auth } });
            expect(await again.json()).toEqual({ subscribed: 2 });

            // revoking the revision's grant drops its live subscriptions and ends the stream
            const held = await openEvents(`${base}/bus/events`, auth);
            expect(await held.next()).toBe(": subscribed");
            expect(await listening("board")).toBe(1);
            // a super admin for this revocation only, with a password nobody else learns
            const superPassword = randomUUID();
            const raw = createDb(kernel.db.adminUrl, 1);
            let revision: { version: string; sha512: string };
            try {
              revision = await kernelDb(raw)
                .selectFrom("extension_revision_grants")
                .select(["version", "sha512"])
                .where("plugin", "=", "isolation-http")
                .where("state", "in", ["approved", "partially_revoked"])
                .executeTakeFirstOrThrow();
              await createLocalAccount(kernelDb(raw), "points-super", "Points super", {
                superAdmin: true,
                password: superPassword,
              });
            } finally {
              await raw.destroy();
            }
            const admin = await sessionCookies(port, "points-super", superPassword);
            const revoked = await fetch(
              `http://127.0.0.1:${port}/api/v1/admin/extension-permissions/isolation-http/revoke`,
              {
                method: "POST",
                headers: {
                  cookie: admin,
                  "content-type": "application/json",
                  "x-capybara-csrf": "1",
                },
                body: JSON.stringify({ revision, reason: "request bus revocation" }),
              },
            );
            if (revoked.status !== 200)
              throw new Error(
                `revoke answered HTTP ${revoked.status}: ${await errorCode(revoked)}`,
              );
            await waitFor(
              async () => (await listening("board")) === 0,
              15_000,
              "the revoked revision's subscription to end",
            );
            held.close();
            await held.ended;
          } finally {
            redis.disconnect();
          }
        },
        undefined,
        undefined,
        (line) => kernelLog.push(line),
      );
    });

    it("undeclared capabilities (#1519, catalog 12): kv, lock, bus and queue are refused and audited", async () => {
      await withIsolatedPoint("isolation-undeclared", async (kernel, orgId) => {
        const port = kernel.port;
        if (port === undefined) throw new Error("the kernel listens on no port");
        const base = `http://127.0.0.1:${port}/plugins/isolation-undeclared/orgs/${orgId}`;
        // member routes take a person's personal API token, never a session cookie
        const issued = await (await login(kernel, "points-admin"))({
          method: "POST",
          url: "/api/v1/me/tokens",
          payload: { name: "undeclared capabilities" },
        });
        // the body holds the token: never in an assertion message
        expect(issued.statusCode).toBe(201);
        const auth = `Bearer ${(issued.json() as { token: string }).token}`;
        const raw = createDb(kernel.db.adminUrl, 1);
        try {
          for (const name of ["kv", "lock", "bus", "queue"]) {
            const res = await fetch(`${base}/probe/${name}`, {
              headers: { authorization: auth },
            });
            if (res.status !== 200)
              throw new Error(`probe ${name} answered HTTP ${res.status}: ${await errorCode(res)}`);
            // the kernel's refusal reaches the sandboxed child as a failed broker call
            expect(await res.json()).toEqual({
              ok: false,
              name: "IsolatedRpcError",
              message: "Isolated RPC handler failed",
            });
            // and the kernel side refused it as undeclared, audited like any denial
            await waitFor(
              async () =>
                (
                  await kernelDb(raw)
                    .selectFrom("audit_events")
                    .select(["detail"])
                    .where("action", "=", "extension.permission_denied")
                    .where("target", "=", "isolation-undeclared")
                    .execute()
                ).some(
                  (row) =>
                    (row.detail as { item?: unknown } | null)?.item === `permissions.${name}`,
                ),
              15_000,
              `the audited denial of permissions.${name}`,
            );
          }
        } finally {
          await raw.destroy();
        }
      });
    });

    it("UI embeds (catalog 12): the ticket resolved by the kernel, the routes by the child", async () => {
      await withIsolatedPoint("isolation-embed", async (kernel, orgId) => {
        const req = await login(kernel, "points-admin");
        // the embed is listed and its ticket minted from the manifest, as in process
        const listed = await req({
          method: "GET",
          url: `/api/v1/orgs/${orgId}/ui/contributions?slot=org.page`,
        });
        expect(listed.statusCode, listed.body).toBe(200);
        expect(listed.json().items).toContainEqual(
          expect.objectContaining({ plugin: "isolation-embed", id: "board", kind: "embed" }),
        );
        const issued = await req({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/ui/embeds/isolation-embed/board/token`,
          payload: {},
        });
        // the body carries the embed token: a failure names only the error code
        expect(
          issued.statusCode,
          String((issued.json() as { error?: { code?: string } }).error?.code),
        ).toBe(200);
        const { token, src } = issued.json() as { token: string; src: string };
        expect(src).toBe("/plugin-ui/isolation-embed/board");
        // the page an iframe loads, answered by the sandboxed child
        const page = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-embed/ui/board",
        });
        expect(page.statusCode, page.body).toBe(200);
        expect(answeringProcess(page.body)).not.toBe(process.pid);
        // an embed route without a ticket never reaches the child
        const anonymous = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-embed/ui/claims",
        });
        expect(anonymous.statusCode).toBe(401);
        // with the ticket: the kernel verified it, the child got the resolved caller
        const claims = await kernel.http.inject({
          method: "GET",
          url: "/plugins/isolation-embed/ui/claims",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(claims.statusCode, claims.body).toBe(200);
        const body = claims.json() as { caller: Record<string, unknown>; pid: number };
        expect(body.pid).not.toBe(process.pid);
        expect(body.caller).toMatchObject({
          access: "embed",
          scope: "org",
          orgId,
          contribution: "board",
        });
      });
    });

    it("web-fetch@1 (catalog 12, Jina rc.17 reader placement): each hop brokered and bounded, the page through the sink", async () => {
      const host = "fetch.isolation.test";
      const { cert, key } = selfSigned([host], ["127.0.0.1"]);
      const seen: string[] = [];
      const authorization = new Map<string, string | undefined>();
      // 3.3a prerequisite (a): the key reaches the page server and nothing else
      const canary = "fetch-key-canary-5e1c9a7d3b2f4086";
      const lines: string[] = [];
      const page = "a".repeat(300_000);
      const fake: Server = createServer({ cert, key }, (req, res) => {
        const path = req.url ?? "";
        seen.push(path);
        authorization.set(path, req.headers.authorization);
        const loop = /^\/loop\/(\d+)$/.exec(path);
        if (path === "/start") res.writeHead(302, { location: "/page" }).end();
        else if (path === "/keyed/page" && req.method === "POST")
          res.writeHead(200).end("keyed page");
        else if (path === "/page") res.writeHead(200, { "content-type": "text/plain" }).end(page);
        else if (loop) res.writeHead(302, { location: `/loop/${Number(loop[1]) + 1}` }).end();
        // a hop to the metadata address: the broker refuses that request itself
        else if (path === "/private")
          res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data" }).end();
        else res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = fake.address() as AddressInfo;
        await withIsolatedPoint(
          "isolation-web-fetch",
          async (kernel, orgId) => {
            const provider = provided<WebFetchProvider>(
              kernel,
              "isolation-web-fetch",
              "web-fetch@1",
            );
            expectLaneStartBudget(kernel, "web-fetch", "isolation-web-fetch");
            const fetch = (path: string) =>
              provider.fetch({
                url: `https://${host}${path}`,
                config: {},
                orgId,
                signal: AbortSignal.timeout(60_000),
              });
            // a redirect on the same site, followed hop by hop; 300 KB arrive whole in chunks
            const fetched = await fetch("/start");
            expect(fetched.finalUrl).toBe(`https://${host}/page`);
            expect(fetched.markdown).toBe(page);
            expect(answeringProcess(fetched.title ?? "")).not.toBe(process.pid);
            expect(seen).toEqual(["/start", "/page"]);
            // a redirect loop stops at the bound of 10 requests, with an actionable error
            seen.length = 0;
            await expect(fetch("/loop/0")).rejects.toThrow(
              /more than 10 network requests \(redirects included\)/,
            );
            expect(seen).toHaveLength(10);
            // a hop to a closed address is refused by the broker: the provider fails
            seen.length = 0;
            await expect(fetch("/private")).rejects.toMatchObject({ kind: "unavailable" });
            expect(seen).toEqual(["/private"]);
            // the key, placed by the kernel, reaches the reviewed path only (a credentialed request
            // is never answered with a redirect, so redirecting pages get no key)
            const keyed = await fetch("/keyed/page");
            expect(keyed.markdown).toBe("keyed page");
            expect(authorization.get("/keyed/page")).toBe(`Bearer ${canary}`);
            for (const [path, value] of authorization)
              if (path !== "/keyed/page") expect(value, path).toBeUndefined();
          },
          { hosts: { [`${host}:443`]: { address: "127.0.0.1", port } }, ca: cert },
          { apiKey: canary, readerUrl: `https://${host}` },
          (line) => lines.push(line),
        ).catch((error: unknown) => {
          // the kernel's warnings and errors, for the diagnosis of a failure on the real tier
          const notable = lines.filter(
            (line) =>
              /"level":"(warn|error|fatal)"/.test(line) ||
              /denied|refus|fail|permission/i.test(line),
          );
          console.error(
            `kernel log (warnings, denials and failures, last 200 of ${notable.length}):\n${notable
              .slice(-200)
              .map((line) => line.slice(0, 1_000).replaceAll(canary, "<canary>"))
              .join("\n")}`,
          );
          throw error;
        });
        expect(lines.join("\n")).not.toContain(canary);
      } finally {
        await new Promise<void>((resolve) => fake.close(() => resolve()));
      }
    });

    it("identity-source@1: the first sign-in start answers from a cold deployment lane", async () => {
      const plugin = "isolation-identity";
      const work = await mkdtemp(join(tmpdir(), `isolation-points-${plugin}-`));
      dirs.push(work);
      const archive = await packPluginArchive(fakeExtensionDir(plugin), work);
      // the kernel's warnings (the refusal's closed code and elapsed time), shown on a failure
      const lines: string[] = [];
      const kernel = await startIsolatedTestKernel({
        stack: await sharedStack(),
        extensions: [archive.file],
        log: { level: "warn", write: (line) => lines.push(line.slice(0, 600)) },
        config: {
          roles: ["api", "worker"],
          http: { port: 0, publicUrl: "https://cap.example" },
          extensionConfig: {
            [plugin]: { clientId: "points-client", clientSecret: "points-secret" },
          },
        },
      });
      try {
        await expectIsolated(kernel, plugin);
        expect(executionTierOf(kernel, plugin)).toBe("isolated");
        expectLaneStartBudget(kernel, "identity-source", plugin);
        const raw = createDb(kernel.db.adminUrl, 1);
        try {
          await seedLoginSources(kernelDb(raw), [{ plugin }]);
        } finally {
          await raw.destroy();
        }
        // No call has reached the deployment lane yet: this start waits for its lane (and before
        // that for its grant check and admission), which takes longer than the 2 s authorize
        // limit on a loaded runner. Only the plugin's own work counts against that limit.
        const started = performance.now();
        const res = await kernel.http.inject({
          method: "GET",
          url: `/api/v1/auth/sso/${plugin}/start?returnTo=%2Fchat`,
        });
        const elapsedMs = Math.round(performance.now() - started);
        const location = String(res.headers.location ?? "");
        const context = `start answered ${res.statusCode} ${location} after ${elapsedMs} ms; kernel log:\n${lines.join("\n")}`;
        expect(res.statusCode, context).toBe(302);
        const authorize = new URL(location);
        expect(authorize.origin + authorize.pathname, context).toBe(
          "https://identity.isolation.test/authorize",
        );
        expect(authorize.searchParams.get("client_id")).toBe("points-client");
        expect(authorize.searchParams.get("redirect_uri")).toBe(
          `https://cap.example/api/v1/auth/sso/${plugin}/callback`,
        );
        expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
        expect(location).not.toContain("points-secret");
      } finally {
        await kernel.close();
      }
    });
  },
);
