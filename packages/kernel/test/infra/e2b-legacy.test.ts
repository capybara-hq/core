import { createHash, randomUUID } from "node:crypto";
import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { prepareRlsTestDb, startTestPostgres, testKernelConfig } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { rememberExtensionFiles } from "../../src/config/extension-files.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import * as host from "../../src/extensions/e2b-endpoint-host.js";
import { cleanupLegacyE2b } from "../../src/infra/cli/e2b-legacy.js";
import { createLogger } from "../../src/log.js";
import * as endpoint from "../../src/sandbox/provider-transports/e2b-endpoint.js";

const apiUrl = "https://api.example.org",
  apiKey = "secret-canary";
let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  db: ReturnType<typeof createDb>,
  config: KernelConfig;
const logger = createLogger("error");
const marker = "capybara-sandbox-name",
  deployment = "capybara-deployment";
const ids: Record<string, string> = {
  a: randomUUID(),
  b: randomUUID(),
  wrong: randomUUID(),
  foreign: randomUUID(),
};
const digest = (...ids: string[]) =>
  createHash("sha256").update(JSON.stringify(ids.sort())).digest("hex");
const item = (id: string, state = "running", name = "cap-device-" + (ids[id] ?? id)) => ({
  sandboxID: id,
  state,
  metadata: { [marker]: name },
  envdAccessToken: "token-canary",
});
const listed = [
  item("a"),
  item("b", "paused"),
  item("x"),
  item("foreign"),
  item("wrong"),
  item("c", "running", "other"),
  { ...item("d"), metadata: { [marker]: "cap-device-d", [deployment]: "" } },
  item("e", "stopped"),
  item("f", "running", "cap-device-"),
];
let sent: string[], gone: Set<string>, messages: string[];
const run = (confirm?: string) =>
  cleanupLegacyE2b(config, { logger, confirm, print: (line) => messages.push(line) });
beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  config = testKernelConfig(
    { pg: pg.url, redis: "redis://localhost:6379" },
    {
      extensions: [],
      extensionConfig: { "device-e2b": { apiUrl, apiKey, domain: "example.org" } },
    },
  );
  rememberExtensionFiles(config, ["device-e2b.apiKey"]);
  config.db = { ...config.db, ...(await prepareRlsTestDb({ ...config.db, rls: "enforce" })) };
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One')`.execute(db);
  for (const key of ["a", "b", "wrong"]) {
    const admin = randomUUID();
    await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
      db,
    );
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${ids[key]},'one','personal',${admin},${key === "wrong" ? "device-docker" : "device-e2b"})`.execute(
      db,
    );
  }
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db.destroy();
  await pg.stop();
});
const api =
  vi.fn<
    (req: {
      method: string;
      path: string;
      query: Record<string, string>;
    }) => Promise<endpoint.E2bReply>
  >();
beforeEach(async () => {
  await sql`DELETE FROM capybara.audit_events WHERE action LIKE 'device.cloud_legacy_%'`.execute(
    db,
  );
  sent = [];
  gone = new Set();
  messages = [];
  vi.restoreAllMocks();
  vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(endpoint, "e2bEndpointNet").mockReturnValue({
    fetch: async (url, init) => {
      const u = new URL(url.toString());
      expect(u.origin).toBe(apiUrl);
      expect(new Headers(init?.headers).get("X-API-Key")).toBe(apiKey);
      const { status, body, nextToken } = await api({
        method: init?.method ?? "GET",
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
      });
      return status === 204
        ? new Response(null, { status })
        : Response.json(body, { status, headers: nextToken ? { "x-next-token": nextToken } : {} });
    },
  });
  api.mockReset().mockImplementation(async (req) => {
    sent.push(req.method + " " + req.path);
    if (req.path === "/v2/sandboxes") {
      expect(req.query.state).toBe("running,paused");
      const rest = req.query.nextToken === "next";
      return {
        status: 200,
        body: (rest ? listed.slice(1) : listed.slice(0, 1)).filter((s) => !gone.has(s.sandboxID)),
        ...(!rest && { nextToken: "next" }),
      };
    }
    const id = req.path.split("/").pop() ?? "";
    if (req.method === "GET") return { status: 200, body: listed.find((s) => s.sandboxID === id) };
    gone.add(id);
    return { status: 204, body: null };
  });
});
async function events() {
  return (
    await sql<{
      target: string;
      detail: unknown;
    }>`SELECT target,detail FROM capybara.audit_events WHERE action='device.cloud_legacy_deleted' ORDER BY target`.execute(
      db,
    )
  ).rows;
}
it("lists every page by default and emits only safe fields", async () => {
  await run();
  expect(sent).toEqual(["GET /v2/sandboxes", "GET /v2/sandboxes"]);
  expect(messages.join(" ")).toContain("cap-device-" + ids.a);
  expect(messages.join(" ")).toContain("cap-device-" + ids.b);
  expect(messages.join(" ")).not.toMatch(/canary|cap-device-[de]\b/);
  expect(await events()).toEqual([]);
});
it("inspects before deletion, audits only confirmed deletions and is idempotent", async () => {
  await run(digest("a", "b"));
  await run(digest());
  expect([...gone]).toEqual(["a", "b"]);
  expect(sent.slice(2, 6)).toEqual([
    "GET /sandboxes/a",
    "DELETE /sandboxes/a",
    "GET /sandboxes/b",
    "DELETE /sandboxes/b",
  ]);
  const rows = await events();
  expect(rows.map((r) => r.target)).toEqual(["a", "b"]);
  expect(JSON.stringify(rows)).not.toContain("canary");
});
it.each(["marked", "other", "id", "bare404", "failure"])(
  "fails closed on %s during reinspection",
  async (kind) => {
    api.mockResolvedValueOnce({ status: 200, body: [item("a")] }).mockResolvedValueOnce(
      kind === "bare404"
        ? { status: 404, body: {} }
        : kind === "failure"
          ? { status: 401, body: { message: apiKey } }
          : {
              status: 200,
              body:
                kind === "marked"
                  ? {
                      ...item("a"),
                      metadata: { [marker]: "cap-device-" + ids.a, [deployment]: "new" },
                    }
                  : kind === "other"
                    ? item("a", "paused", "cap-device-other")
                    : item("b"),
            },
    );
    await expect(run(digest("a"))).rejects.toThrow(/E2B/);
    expect(gone.size).toBe(0);
    expect(await events()).toEqual([]);
  },
);
it("does not claim deletion if the sandbox is already absent", async () => {
  api
    .mockResolvedValueOnce({ status: 200, body: [item("a")] })
    .mockResolvedValueOnce({ status: 404, body: { code: 404, message: "missing" } });
  await run(digest("a"));
  expect(await events()).toEqual([]);
  expect(gone.size).toBe(0);
});
it("refuses an incomplete inventory before sending any delete", async () => {
  const call = api
    .mockResolvedValueOnce({ status: 200, body: [item("a")], nextToken: "same" })
    .mockResolvedValueOnce({ status: 200, body: [], nextToken: "same" });
  await expect(run(digest("a"))).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(2);
  expect(gone.size).toBe(0);
});
it.each([401, 404, 500])("never reports a bare delete failure %s as success", async (status) => {
  api
    .mockResolvedValueOnce({ status: 200, body: [item("a")] })
    .mockResolvedValueOnce({ status: 200, body: item("a") })
    .mockResolvedValueOnce({ status, body: { message: apiKey } });
  await expect(run(digest("a"))).rejects.toThrow(/E2B/);
  expect(await events()).toEqual([]);
  expect(messages.join(" ")).not.toContain(apiKey);
});
it("records the deletion attempt but no success when a concurrent delete wins", async () => {
  api
    .mockResolvedValueOnce({ status: 200, body: [item("a")] })
    .mockResolvedValueOnce({ status: 200, body: item("a") })
    .mockResolvedValueOnce({ status: 404, body: { code: 404, message: "absent" } });
  await run(digest("a"));
  expect(
    (
      await sql`SELECT target FROM capybara.audit_events WHERE action='device.cloud_legacy_delete_requested'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ target: "a" }]);
  expect(await events()).toEqual([]);
});

it("never deletes unattributed names, foreign devices or devices of another provider", async () => {
  await run(digest("a", "b"));
  expect([...gone]).toEqual(["a", "b"]);
  for (const id of ["x", "wrong", "foreign"])
    expect(messages).toContain(id + " running cap-device-" + (ids[id] ?? id) + " unattributed");
});
it("prints the digest in sorted order and refuses a changed rescan before deletion", async () => {
  api.mockResolvedValueOnce({ status: 200, body: [item("b"), item("a")] });
  await run();
  expect(messages.join(" ")).toContain("--confirm " + digest("a", "b"));
  gone.add("b");
  await expect(run(digest("a", "b"))).rejects.toThrow(/E2B/);
  expect([...gone]).toEqual(["b"]);
  expect(await events()).toEqual([]);
});
it("rejects duplicate ids across pages", async () => {
  api
    .mockResolvedValueOnce({ status: 200, body: [item("a")], nextToken: "next" })
    .mockResolvedValueOnce({ status: 200, body: [item("a")] });
  await expect(run()).rejects.toThrow(/E2B/);
  expect(api).toHaveBeenCalledTimes(2);
});
it("caps the inventory at 1000 pages even with distinct tokens", async () => {
  let pages = 0;
  api.mockImplementation(async () => ({
    status: 200,
    body: [],
    ...(++pages <= 1000 && { nextToken: String(pages) }),
  }));
  await expect(run()).rejects.toThrow(/E2B/);
  expect(pages).toBe(1000);
});
it.each(["ungranted", "revoked"])("refuses a private alias (%s) before dispatch", async (kind) => {
  vi.mocked(endpoint.e2bEndpointNet).mockRestore();
  const real = endpoint.e2bEndpointNet;
  const dispatcherFor = vi.fn(() => {
    throw Error("unexpected dispatch");
  });
  vi.spyOn(endpoint, "e2bEndpointNet").mockImplementation((services, decision, signal) =>
    real(
      {
        ...services,
        seams: { lookup: async () => [{ address: "10.9.0.5", family: 4 }], dispatcherFor },
      },
      decision,
      signal,
    ),
  );
  const key = PRIVATE_ENDPOINT_KEY_PREFIX + "e2b";
  const grant = vi.spyOn(host, "deployedE2bGrant").mockResolvedValue(
    kind === "ungranted"
      ? undefined
      : {
          generation: 1,
          keys: [key],
          disabledKeys: [key],
          retiredKeys: [],
          realms: {},
          retiredForcing: {},
          state: "partially_revoked",
        },
  );
  const net: KernelConfig["net"] = {
    ...config.net,
    privateEndpoints: {
      e2b: {
        origin: apiUrl,
        pathPrefix: "/",
        plugins: ["device-e2b"],
        operations: ["fetch"],
        allowLoopback: false,
      },
    },
  };
  await expect(
    cleanupLegacyE2b({ ...config, net }, { logger, confirm: undefined, print: () => {} }),
  ).rejects.toThrow(/E2B/);
  expect(grant).toHaveBeenCalled();
  expect(dispatcherFor).not.toHaveBeenCalled();
});
it("logs only the failed stage before returning a generic error", async () => {
  api.mockResolvedValueOnce({ status: 401, body: { message: apiKey, detail: "body-canary" } });
  await expect(run()).rejects.toThrow(/^E2B legacy cleanup incomplete$/);
  expect(vi.mocked(logger.error).mock.calls).toEqual([
    ["E2B legacy cleanup failed", { stage: "list" }],
  ]);
});

it("refuses a public file field before legacy E2B discovery", async () => {
  const input = { ...config, extensionConfig: { ...config.extensionConfig } };
  rememberExtensionFiles(input, ["device-e2b.apiKey", "device-e2b.apiUrl"]);
  await expect(
    cleanupLegacyE2b(input, { logger, confirm: undefined, print: (line) => messages.push(line) }),
  ).rejects.toThrow(
    new Error(
      "extensionConfig.device-e2b.apiUrl is supplied from a file but is not a secret field. Set it in configuration instead.",
    ),
  );
  expect(sent).toEqual([]);
  expect(messages).toEqual([]);
});
