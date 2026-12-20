import { randomUUID } from "node:crypto";
import { NetDeniedError } from "@capybara-hq/plugin-sdk";
import { type FakeE2BServer, startFakeE2B } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import {
  E2bEndpoint,
  e2bEndpointDigest,
  e2bEndpointNet,
  isE2bError,
} from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { e2bProfile } from "../../src/sandbox/provider-transports/e2b-profile.js";

// Load the local test environment only in the vitest command. Never log a wire object,
// response, configured endpoint, template or credential. Never build a template here.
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
        fake = await startFakeE2B({ templates: [template] });
        key = fake.apiKey;
      });
      const domain = !live ? "e2b.invalid" : env.CAPYBARA_TEST_E2B_DOMAIN || "e2b.app";
      const apiUrl = !live
        ? "https://api.e2b.invalid"
        : env.CAPYBARA_TEST_E2B_API_URL || `https://api.${domain}`;
      const template = !live
        ? "e2b-test"
        : env.CAPYBARA_TEST_E2B_TEMPLATE || "capybara-sandbox-0-1-0-rc-37";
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
              if (!fake || !url.startsWith(`${apiUrl}/`))
                throw new Error("Unexpected fake endpoint");
              return fetch(fake.url + url.slice(apiUrl.length), init);
            },
          };
      const endpoint = new E2bEndpoint({ config: async () => ({ apiUrl, domain }), net });
      async function request(
        method: string,
        path: string,
        body?: unknown,
        query: Record<string, string> = {},
      ) {
        try {
          return await endpoint.requestFor(
            e2bEndpointDigest(new URL(apiUrl).origin, domain),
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
        const result = e2bProfile({ template, timeoutSeconds: 120 }, reply.body);
        if (!result) throw new Error("Private template required");
        return result;
      }
      const id = z.string().regex(/^[a-z0-9]{1,56}$/);
      const name = "capybara-sandbox-name";
      const marker = `test-${randomUUID()}`;
      const metadata = { [name]: marker };
      const owned = z.object({ sandboxID: id, metadata: z.object({ [name]: z.literal(marker) }) });
      async function listing() {
        const reply = await request("GET", "/v2/sandboxes", undefined, {
          metadata: `${name}=${marker}`,
          state: "running,paused",
          limit: "100",
        });
        if (reply.status !== 200 || reply.nextToken) throw new Error("E2B live incomplete listing");
        const rows = z.array(owned).safeParse(reply.body);
        if (!rows.success) throw new Error("E2B live marker mismatch");
        return rows.data.map((row) => row.sandboxID);
      }
      async function remove(sandbox: string) {
        const path = `/sandboxes/${sandbox}`;
        const read = await request("GET", path);
        if (read.status === 404 && isE2bError(read)) return;
        const match = owned.safeParse(read.body);
        if (read.status !== 200 || !match.success || match.data.sandboxID !== sandbox)
          throw new Error("E2B live cleanup could not confirm ownership");
        const removed = await request("DELETE", path);
        if (removed.status !== 204 && !(removed.status === 404 && isE2bError(removed)))
          throw new Error("E2B live cleanup refused");
        const verify = await request("GET", path);
        if (verify.status !== 404 || !isE2bError(verify))
          throw new Error("E2B live deletion unconfirmed");
      }

      let verified: Awaited<ReturnType<typeof profile>> | undefined;
      let sandbox: string | undefined;
      let attempted = false;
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
          expect((await listing()).length).toBe(0);
        } finally {
          lifetime.abort();
          await fake?.close();
        }
      });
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
        const created = z.object({ sandboxID: id }).safeParse(reply.body);
        if (created.success) sandbox = created.data.sandboxID;
        expect(reply.status).toBe(201);
        if (!sandbox) throw new Error("E2B live missing sandbox ID");
        const ids = await listing();
        expect(ids.length === 1 && ids[0] === sandbox).toBe(true);
        expect(
          z
            .object({
              templateID: z.literal(verified.templateID),
              domain: z.literal(domain).optional(),
              envdAccessToken: z.string().min(1),
            })
            .safeParse(reply.body).success,
        ).toBe(true);
      });
      it("pauses and reconnects without memory", async (ctx) => {
        if (!sandbox || !verified) return ctx.skip("No live sandbox");
        const current = sandbox;
        const path = `/sandboxes/${current}`;
        async function check(state: string) {
          const reply = await request("GET", path);
          expect(reply.status).toBe(200);
          expect(
            owned
              .extend({
                sandboxID: z.literal(current),
                domain: z.literal(domain).optional(),
                state: z.literal(state),
              })
              .safeParse(reply.body).success,
          ).toBe(true);
        }
        await check("running");
        expect((await request("POST", `${path}/pause`, { memory: false })).status).toBe(204);
        await check("paused");
        const connected = await request("POST", `/v2${path}/connect`, {
          timeout: verified.timeout,
          memory: false,
        });
        expect(connected.status).toBe(201);
        expect(
          z
            .object({
              sandboxID: z.literal(sandbox),
              domain: z.literal(domain).optional(),
              envdAccessToken: z.string().min(1),
            })
            .safeParse(connected.body).success,
        ).toBe(true);
        await check("running");
      });
    },
  );
}
controlPlane(false);
controlPlane(true);
