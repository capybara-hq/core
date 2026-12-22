import { randomUUID } from "node:crypto";
import { deviceExecTag, NetDeniedError } from "@capybara-hq/plugin-sdk";
import { type FakeE2BServer, startFakeE2B } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { policy } from "../../src/extensions/isolated/e2b-work.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { AGENT_DIGEST, agentFrame } from "../../src/sandbox/provider-transports/e2b-agent.js";
import {
  confirmsE2bNetwork,
  type E2bNetworkPolicy,
} from "../../src/sandbox/provider-transports/e2b-egress.js";
import {
  E2bEndpoint,
  e2bEndpointDigest,
  e2bEndpointNet,
  isE2bError,
} from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import {
  e2bProfile,
  e2bResponseDomain,
} from "../../src/sandbox/provider-transports/e2b-profile.js";
import { removeOwned, sweep } from "./e2b-live-cleanup.js";

// For interrupted runs, see e2b-live.md beside this file.
// Load the local test environment only in the vitest command. Never log a wire object,
// response, configured endpoint, template or credential. A fresh build needs a separate opt-in.
// Run this file as a whole. Each sequential suite shares one private sandbox and
// its afterAll verifies absence even when a supervisor or policy assertion fails.
const env = process.env;
const liveKey = env.CAPYBARA_TEST_E2B_API_KEY?.trim();
function controlPlane(live: boolean) {
  describe.skipIf(live && !liveKey)(
    live ? "E2B live control plane" : "E2B fake control plane",
    { concurrent: false },
    () => {
      let fake: FakeE2BServer | undefined;
      let key: string | undefined;
      beforeAll(async () => {
        if (live) {
          key = liveKey;
          return;
        }
        fake = await startFakeE2B({
          templates: [template],
          supervisor: async ([verb]) => {
            const incarnation = "boot-" + (fake?.reboots.get(sandbox ?? "") ?? 0);
            const replies: Record<string, unknown> = {
              settle: { incarnation, swept: 0 },
              harden: { hardened: true, incarnation },
              version: { contract: 2, treeSha256: AGENT_DIGEST },
              exec: { accepted: true, startedAt: new Date().toISOString() },
              status: { exitCode: 0, state: "exited" },
            };
            if (!verb || !Object.hasOwn(replies, verb)) throw Error("Unexpected supervisor verb");
            const body = Buffer.from(
              JSON.stringify({ ok: true, t: "result", value: replies[verb] }),
            );
            const header = Buffer.alloc(4);
            header.writeUInt32BE(body.length);
            return Buffer.concat([header, body]);
          },
        });
        key = fake.apiKey;
      });
      const domain = !live ? "e2b.invalid" : env.CAPYBARA_TEST_E2B_DOMAIN || "e2b.app";
      const apiUrl = !live
        ? "https://api.e2b.invalid"
        : env.CAPYBARA_TEST_E2B_API_URL || `https://api.${domain}`;
      let template = !live
        ? "e2b-test"
        : env.CAPYBARA_TEST_E2B_TEMPLATE || "capybara-sandbox-0-1-0-rc-46-h1";
      const lifetime = new AbortController();
      const net = live
        ? e2bEndpointNet(
            {
              config: {
                get: () => ({ net: KernelConfigSchema.shape.net.parse({}) }),
              } as unknown as KernelConfigService,
              allowances: {
                policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }),
              },
              log: { warn: () => {} },
            },
            async () => ({ allowed: false, reason: "ungranted" }),
            lifetime.signal,
          )
        : {
            fetch: async (url: string, init?: RequestInit) => {
              const target = new URL(url);
              const sb = target.hostname.match(/^49983-([a-z0-9]+)\.e2b\.invalid$/)?.[1];
              if (fake && sb)
                return fetch(fake.url + target.pathname + target.search, {
                  ...init,
                  headers: { ...init?.headers, "e2b-sandbox-id": sb },
                });
              if (!fake || !url.startsWith(`${apiUrl}/`))
                throw new Error("Unexpected fake endpoint");
              return fetch(fake.url + url.slice(apiUrl.length), init);
            },
          };
      const endpoint = new E2bEndpoint({ config: async () => ({ apiUrl, domain }), net });
      const pin = e2bEndpointDigest(new URL(apiUrl).origin, domain);
      async function request(
        method: string,
        path: string,
        body?: unknown,
        query: Record<string, string> = {},
      ) {
        try {
          return await endpoint.requestFor(
            pin,
            ({ apiOrigin }) =>
              JSON.stringify({
                origin: apiOrigin,
                method,
                path,
                body,
                query,
                headers: {
                  "X-API-Key": key,
                  ...(body !== undefined && { "Content-Type": "application/json" }),
                },
              }),
            lifetime.signal,
          );
        } catch (error) {
          if (error instanceof NetDeniedError)
            throw new Error(`E2B live refused by kernel ${error.code}`);
          throw new Error("E2B live request failed before a usable response");
        }
      }
      async function profile() {
        if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(template)) throw new Error("Invalid live alias");
        const reply = await request("GET", `/templates/aliases/${template}`);
        expect(reply.status).toBe(200);
        const result = e2bProfile({ template, timeoutSeconds: 300 }, reply.body);
        if (!result) throw new Error("Private template required");
        return result;
      }
      const id = z.string().regex(/^[a-z0-9]{1,56}$/);
      const name = "capybara-sandbox-name";
      const marker = `w2312-${randomUUID()}`;
      const metadata = { [name]: marker };
      const owned = z.object({ sandboxID: id, metadata: z.object({ [name]: z.literal(marker) }) });
      async function listing(state?: string) {
        const reply = await request("GET", "/v2/sandboxes", undefined, {
          metadata: `${name}=${marker}`,
          state: "running,paused",
          limit: "100",
        });
        if (reply.status !== 200 || reply.nextToken) throw new Error("E2B live incomplete listing");
        const rows = z
          .array(state ? owned.extend({ state: z.literal(state) }) : owned)
          .safeParse(reply.body);
        if (!rows.success) throw new Error("E2B live marker mismatch");
        return rows.data.map((row) => row.sandboxID);
      }
      const remove = (sandbox: string) => removeOwned(request, sandbox, marker);

      let verified: Awaited<ReturnType<typeof profile>> | undefined;
      let sandbox: string | undefined;
      function evidence(body: unknown) {
        return {
          templateMatches:
            !!verified &&
            z.object({ templateID: z.literal(verified.templateID) }).safeParse(body).success,
          omitted: !!body && typeof body === "object" && !Object.hasOwn(body, "domain"),
          domainMatches: z.object({ domain: e2bResponseDomain(domain) }).safeParse(body).success,
          tokenPresent: z.object({ envdAccessToken: z.string().min(1) }).safeParse(body).success,
        };
      }
      let createdEvidence: ReturnType<typeof evidence> | undefined;
      let attempted = false;
      let lastBoot: string | undefined;
      async function inspect(current: string) {
        const reply = await request("GET", "/sandboxes/" + current);
        const result = owned
          .extend({
            sandboxID: z.literal(current),
            domain: e2bResponseDomain(domain),
            templateID: z.literal(verified?.templateID ?? ""),
            state: z.enum(["running", "paused"]),
            envdAccessToken: z.string().nullish(),
          })
          .safeParse(reply.body);
        if (reply.status !== 200 || !result.success) throw Error("Inspection failed");
        return result.data;
      }
      async function token(current: string) {
        const vm = await inspect(current);
        if (vm.state !== "running" || !vm.envdAccessToken) throw Error("Missing running sandbox");
        return vm.envdAccessToken;
      }
      // Read a non-secret kernel boot identifier without running a guest command.
      // The endpoint expects JSON, while the envd file response is plain text.
      async function bootId(current: string) {
        if (fake) return String(fake.reboots.get(current) ?? 0);
        const reader = new E2bEndpoint({
          config: async () => ({ apiUrl, domain }),
          net: {
            fetch: async (url, init) => {
              const response = await net.fetch(String(url), init);
              if (response.status !== 200) {
                await response.body?.cancel();
                throw Error("No boot identifier");
              }
              const value = z.uuid().safeParse((await response.text()).trim());
              if (!value.success) throw Error("Invalid boot identifier");
              return Response.json(value.data);
            },
          },
        });
        const access = await token(current);
        const reply = await reader.requestFor(
          pin,
          ({ domain }) =>
            JSON.stringify({
              origin: `https://49983-${current}.${domain}`,
              method: "GET",
              path: "/files",
              query: { path: "/proc/sys/kernel/random/boot_id" },
              headers: { "X-Access-Token": access, Authorization: "Basic cm9vdDo=" },
            }),
          lifetime.signal,
        );
        if (typeof reply.body !== "string") throw Error("Missing boot identifier");
        return reply.body;
      }
      async function unauthenticatedStatus(current: string) {
        await token(current);
        // Deliberately omit the credential on a harmless read. The normal endpoint
        // refuses locally, so use its pinned net to measure envd's own status.
        const response = await net.fetch(
          `https://49983-${current}.${domain}/files?path=/etc/os-release`,
          { redirect: "manual", signal: AbortSignal.timeout(15000) },
        );
        await response.body?.cancel();
        return response.status;
      }
      async function agent(
        current: string,
        verb: string,
        fields: Record<string, unknown> = {},
        args: string[] = [],
      ) {
        try {
          return await endpoint.runAgent(
            pin,
            current,
            [verb, ...args],
            agentFrame(fields),
            () => token(current),
            lifetime.signal,
          );
        } catch {
          throw Error("Supervisor failed at " + verb);
        }
      }
      const rules = { writeRoots: "instance" as const, privateHosts: [] };
      const closed = policy({ ...rules, publicNetwork: { allowlist: [] } }, true);
      const open = policy({ ...rules, publicNetwork: "open" }, true);
      const allowlist = policy({ ...rules, publicNetwork: { allowlist: ["example.com"] } }, true);
      async function apply(current: string, policy: E2bNetworkPolicy) {
        const path = "/sandboxes/" + current;
        const update = await request("PUT", path + "/network", policy);
        expect(update.status).toBe(204);
        const read = await request("GET", path);
        const detail = owned
          .extend({
            sandboxID: z.literal(current),
            templateID: z.literal(verified?.templateID ?? ""),
            domain: e2bResponseDomain(domain),
            state: z.literal("running"),
          })
          .safeParse(read.body);
        if (read.status !== 200 || !detail.success) throw Error("Inspection failed");
        expect(confirmsE2bNetwork(read.body, policy)).toBe(true);
      }
      async function boot(current: string) {
        const settled = z
          .object({ incarnation: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), swept: z.literal(0) })
          .safeParse(await agent(current, "settle", { now: Date.now(), live: [] }));
        if (!settled.success) throw Error("Unverified settle");
        const { incarnation } = settled.data;
        const hardened = z
          .object({ hardened: z.literal(true), incarnation: z.literal(incarnation) })
          .safeParse(await agent(current, "harden"));
        if (!hardened.success) throw Error("Unverified hardening");
        const version = z
          .object({ contract: z.literal(2), treeSha256: z.literal(AGENT_DIGEST) })
          .safeParse(await agent(current, "version"));
        if (!version.success) throw Error("Supervisor digest mismatch");
        return incarnation;
      }
      async function checkPermissions(current: string) {
        const tag = deviceExecTag(Date.now(), randomUUID());
        const command = [
          'test "$(id -un)" = sandbox || exit 1',
          'test "$(id -u)" != 0 || exit 1',
          "command -v su >/dev/null || exit 1",
          'su root -c true </dev/null; test "$?" = 1 || exit 1',
          'su user -c true </dev/null; test "$?" = 1 || exit 1',
          'if command -v sudo >/dev/null; then sudo -n true; test "$?" = 1 || exit 1; fi',
          "exit 0",
        ].join("\n");
        const started = await agent(
          current,
          "exec",
          {
            command,
            cwd: "/workspace",
            env: {},
            timeoutMs: 15000,
            maxOutputBytes: 4096,
            runAs: "sandbox",
          },
          [tag],
        );
        expect(z.object({ accepted: z.literal(true) }).safeParse(started).success).toBe(true);
        await expect
          .poll(
            async () => {
              const result = await agent(current, "status", {}, [tag]);
              return z
                .object({
                  state: z.literal("exited"),
                  exitCode: z.literal(0),
                  timedOut: z.literal(false).optional(),
                })
                .safeParse(result).success;
            },
            { timeout: 20000, interval: 500 },
          )
          .toBe(true);
      }
      async function pausedPut(current: string) {
        // A close is the only update allowed here. Never issue work on an
        // incarnation that might have resumed implicitly.
        const reply = await request("PUT", "/sandboxes/" + current + "/network", closed);
        const { state } = await inspect(current);
        expect(state).toBe("paused");
        expect(reply.status).toBe(404);
      }
      afterAll(async () => {
        try {
          if (!attempted) return;
          // Never repeat a create. Resolve an uncertain reply by this run's unique marker.
          if (sandbox) await remove(sandbox);
          else {
            const ids = await listing();
            for (const found of ids) await remove(found);
            if (!ids.length) throw new Error("E2B live uncertain create needs follow-up");
          }
          const remaining = await listing();
          expect(remaining.length).toBe(0);
        } finally {
          lifetime.abort();
          await fake?.close();
        }
      });
      const action = env.CAPYBARA_TEST_E2B_SWEEP;
      if (live && action !== undefined) {
        it("sweeps interrupted live runs", async () => {
          const markers = await sweep(action, request);
          console.info(
            "E2B sweep",
            action === "list" ? "found" : "deleted",
            markers.length,
            ...markers,
          );
        });
        return;
      }
      if (live && env.CAPYBARA_TEST_E2B_BUILD === "1") {
        beforeAll(async () => {
          if (!liveKey) throw Error("Missing E2B test credential");
          const { buildLiveTemplate } = await import("./e2b-live-build.js");
          template = await buildLiveTemplate(endpoint, pin, liveKey);
        });
      }
      it("checks the private template alias", async () => {
        verified = await profile();
      });
      it("lists the exact sandbox immediately after create", async (ctx) => {
        if (!verified) return ctx.skip("No verified private template");
        attempted = true;
        const reply = await request("POST", "/v2/sandboxes", {
          templateID: verified.templateID,
          metadata,
          timeout: verified.timeout,
          autoPause: true,
          autoPauseMemory: false,
          secure: true,
          allow_internet_access: false,
          network: { allowOut: [], denyOut: ["0.0.0.0/0"] },
        });
        createdEvidence = evidence(reply.body);
        const created = z.object({ sandboxID: id }).safeParse(reply.body);
        if (created.success) sandbox = created.data.sandboxID;
        expect(reply.status).toBe(201);
        if (!sandbox) throw new Error("E2B live missing sandbox ID");
        const ids = await listing("running");
        expect(ids.length === 1 && ids[0] === sandbox).toBe(true);
      });
      it("matches the reviewed private template on create and inspection", async (ctx) => {
        if (!verified || !sandbox) return ctx.skip("No sandbox");
        const current = await profile();
        expect(current.templateID === verified.templateID).toBe(true);
        const read = await request("GET", "/sandboxes/" + sandbox);
        expect(read.status).toBe(200);
        expect(createdEvidence?.templateMatches, "created template").toBe(true);
        expect(evidence(read.body).templateMatches, "inspected template").toBe(true);
      });
      it("checks the kernel domain and secure envd contract on create and inspection", async (ctx) => {
        if (!sandbox || !createdEvidence) return ctx.skip("No sandbox");
        const read = await request("GET", "/sandboxes/" + sandbox);
        expect(read.status).toBe(200);
        for (const [stage, proof] of [
          ["create", createdEvidence],
          ["inspect", evidence(read.body)],
        ] as const) {
          expect.soft(proof.omitted, stage + " omitted").toBe(true);
          expect.soft(proof.domainMatches, stage + " domain").toBe(true);
          expect.soft(proof.tokenPresent, stage + " token").toBe(true);
        }
      });
      it("refuses a tokenless envd file request", async (ctx) => {
        if (!sandbox) return ctx.skip("No sandbox");
        expect(await unauthenticatedStatus(sandbox)).toBe(401);
      });
      it("refuses a tokenless process list", async (ctx) => {
        if (!sandbox) return ctx.skip("No sandbox");
        await token(sandbox);
        const response = await net.fetch(
          `https://49983-${sandbox}.${domain}/process.Process/List`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
            body: "{}",
            redirect: "manual",
            signal: AbortSignal.timeout(15000),
          },
        );
        await response.body?.cancel();
        expect(response.status).toBe(401);
      });
      it("verifies settle, harden and the pinned version before any sandbox command", async (ctx) => {
        if (!sandbox) return ctx.skip("No sandbox");
        await apply(sandbox, closed);
        lastBoot = await boot(sandbox);
      });
      it("checks su and sudo restrictions after verified hardening", async (ctx) => {
        if (!sandbox || !lastBoot) return ctx.skip("No verified boot");
        await checkPermissions(sandbox);
      });
      let priorId: string | undefined;
      it("captures the original kernel boot id", async (ctx) => {
        if (!sandbox) return ctx.skip("No sandbox");
        priorId = await bootId(sandbox);
      });
      it("lists the exact paused sandbox", async (ctx) => {
        if (!sandbox || !verified) return ctx.skip("No live sandbox");
        const current = sandbox;
        expect((await inspect(current)).state).toBe("running");
        await apply(current, closed);
        expect(
          (await request("POST", `/sandboxes/${current}/pause`, { memory: false })).status,
        ).toBe(204);
        expect((await inspect(current)).state).toBe("paused");
        expect(await listing("paused")).toEqual([current]);
      });
      it("returns 404 on a paused network update and keeps the sandbox paused", async (ctx) => {
        if (!sandbox) return ctx.skip("No sandbox");
        expect((await inspect(sandbox)).state).toBe("paused");
        await pausedPut(sandbox);
      });
      for (const [mode, policy] of [
        ["open", open],
        ["allowlist", allowlist],
      ] as const) {
        let resumed = false;
        it("connects without memory for " + mode + " and observes a new boot id", async (ctx) => {
          if (!sandbox || !verified) return ctx.skip("No sandbox");
          const current = sandbox;
          const path = "/sandboxes/" + current;
          if (mode === "allowlist" && (await inspect(current)).state === "running") {
            await apply(current, closed);
            priorId = await bootId(current);
            expect((await request("POST", path + "/pause", { memory: false })).status).toBe(204);
          }
          expect((await inspect(current)).state).toBe("paused");
          const connected = await request("POST", "/v2" + path + "/connect", {
            timeout: verified.timeout,
            memory: false,
          });
          await apply(current, closed);
          expect(connected.status).toBe(201);
          const result = z
            .object({
              sandboxID: z.literal(current),
              domain: e2bResponseDomain(domain),
              envdAccessToken: z.string().min(1),
            })
            .safeParse(connected.body);
          if (!result.success || result.data.envdAccessToken !== (await token(current)))
            throw Error("Unverified connect");
          expect(evidence(connected.body).omitted).toBe(true);
          expect(await listing("running")).toEqual([current]);
          if (!priorId) throw Error("Missing original boot evidence");
          expect((await bootId(current)) !== priorId).toBe(true);
          resumed = true;
        });
        it("verifies a fresh incarnation then reads back " + mode + " on resume", async (ctx) => {
          if (!sandbox || !resumed) return ctx.skip("No verified connect");
          const incarnation = await boot(sandbox);
          expect(incarnation !== lastBoot).toBe(true);
          lastBoot = incarnation;
          try {
            await apply(sandbox, policy);
          } finally {
            await apply(sandbox, closed);
          }
        });
      }
    },
  );
}
controlPlane(false);
controlPlane(true);
describe("w2312 cleanup", () => {
  const marker = "w2312-" + randomUUID();
  const row = { sandboxID: "mine", metadata: { "capybara-sandbox-name": marker } };
  const absent = { status: 404, body: { code: 404, message: "gone" } };
  it("lists only generated markers across pages and sends no deletes by default", async () => {
    const pages = [
      {
        status: 200,
        body: [{ ...row, metadata: { "capybara-sandbox-name": "w2312-other" } }],
        nextToken: "next",
      },
      { status: 200, body: [row] },
    ];
    const found = await sweep("list", async (method, path, _, query) => {
      expect(method).toBe("GET");
      expect(path).toBe("/v2/sandboxes");
      expect(query?.nextToken).toBe(pages.length === 2 ? undefined : "next");
      return pages.shift() ?? absent;
    });
    expect(found).toEqual([marker]);
  });
  it("refuses marker drift between listing and delete", async () => {
    const methods: string[] = [];
    await expect(
      sweep("delete:" + marker, async (method, path) => {
        methods.push(method);
        return { status: 200, body: path === "/v2/sandboxes" ? [row] : { ...row, metadata: {} } };
      }),
    ).rejects.toThrow("ownership");
    expect(methods).toEqual(["GET", "GET"]);
  });
  it("deletes only an exact confirmed marker and verifies absence", async () => {
    const methods: string[] = [];
    await sweep("delete:" + marker, async (method, path) => {
      methods.push(method + " " + path);
      if (path === "/v2/sandboxes")
        return {
          status: 200,
          body: [
            row,
            {
              ...row,
              sandboxID: "other",
              metadata: { "capybara-sandbox-name": "w2312-" + randomUUID() },
            },
          ],
        };
      if (method === "DELETE") return { status: 204, body: null };
      return methods.length === 2 ? { status: 200, body: row } : absent;
    });
    expect(methods).toEqual([
      "GET /v2/sandboxes",
      "GET /sandboxes/mine",
      "DELETE /sandboxes/mine",
      "GET /sandboxes/mine",
    ]);
  });
  it("rejects a wildcard deletion", async () => {
    await expect(sweep("delete:w2312-*", async () => absent)).rejects.toThrow("marker");
  });
});
