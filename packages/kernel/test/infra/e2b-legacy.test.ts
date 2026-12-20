import { prepareRlsTestDb, startTestPostgres, testKernelConfig } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { KernelConfig } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import { cleanupLegacyE2b } from "../../src/infra/cli/e2b-legacy.js";
import { createLogger } from "../../src/log.js";
import { E2bEndpoint } from "../../src/sandbox/provider-transports/e2b-endpoint.js";

const apiUrl = "https://api.example.org",
  apiKey = "secret-canary";
let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  db: ReturnType<typeof createDb>,
  config: KernelConfig;
const logger = createLogger("error");
const marker = "capybara-sandbox-name",
  deployment = "capybara-deployment";
const item = (id: string, state = "running", name = "cap-device-" + id) => ({
  sandboxID: id,
  state,
  metadata: { [marker]: name },
  envdAccessToken: "token-canary",
});
const listed = [
  item("a"),
  item("b", "paused"),
  item("c", "running", "other"),
  { ...item("d"), metadata: { [marker]: "cap-device-d", [deployment]: "" } },
  item("e", "stopped"),
  item("f", "running", "cap-device-"),
];
let sent: string[], gone: Set<string>, messages: string[];
const run = (confirm = false) =>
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
  config.db = { ...config.db, ...(await prepareRlsTestDb({ ...config.db, rls: "enforce" })) };
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db.destroy();
  await pg.stop();
});
beforeEach(async () => {
  await sql`DELETE FROM capybara.audit_events WHERE action LIKE 'device.cloud_legacy_%'`.execute(
    db,
  );
  sent = [];
  gone = new Set();
  messages = [];
  vi.restoreAllMocks();
  vi.spyOn(E2bEndpoint.prototype, "requestFor").mockImplementation(async function (
    this: E2bEndpoint,
    pin,
    build,
    signal,
  ) {
    const req = JSON.parse(build(await this.resolve(pin)));
    expect(req.origin).toBe(apiUrl);
    expect(req.headers).toEqual({ "X-API-Key": apiKey });
    expect(signal.aborted).toBe(false);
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
    const id = req.path.split("/").pop();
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
  expect(messages.join(" ")).toContain("cap-device-a");
  expect(messages.join(" ")).toContain("cap-device-b");
  expect(messages.join(" ")).not.toMatch(/canary|cap-device-[de]/);
  expect(await events()).toEqual([]);
});
it("inspects before deletion, audits only confirmed deletions and is idempotent", async () => {
  await run(true);
  await run(true);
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
    const api = vi.mocked(E2bEndpoint.prototype.requestFor);
    api.mockResolvedValueOnce({ status: 200, body: [item("a")] }).mockResolvedValueOnce(
      kind === "bare404"
        ? { status: 404, body: {} }
        : kind === "failure"
          ? { status: 401, body: { message: apiKey } }
          : {
              status: 200,
              body:
                kind === "marked"
                  ? { ...item("a"), metadata: { [marker]: "cap-device-a", [deployment]: "new" } }
                  : kind === "other"
                    ? item("a", "paused", "cap-device-other")
                    : item("b"),
            },
    );
    await expect(run(true)).rejects.toThrow(/E2B/);
    expect(gone.size).toBe(0);
    expect(await events()).toEqual([]);
  },
);
it("does not claim deletion if the sandbox is already absent", async () => {
  vi.mocked(E2bEndpoint.prototype.requestFor)
    .mockResolvedValueOnce({ status: 200, body: [item("a")] })
    .mockResolvedValueOnce({ status: 404, body: { code: 404, message: "missing" } });
  await run(true);
  expect(await events()).toEqual([]);
  expect(gone.size).toBe(0);
});
it("refuses an incomplete inventory before sending any delete", async () => {
  const call = vi
    .mocked(E2bEndpoint.prototype.requestFor)
    .mockResolvedValueOnce({ status: 200, body: [item("a")], nextToken: "same" })
    .mockResolvedValueOnce({ status: 200, body: [], nextToken: "same" });
  await expect(run(true)).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(2);
  expect(gone.size).toBe(0);
});
it.each([401, 404, 500])("never reports a bare delete failure %s as success", async (status) => {
  vi.mocked(E2bEndpoint.prototype.requestFor)
    .mockResolvedValueOnce({ status: 200, body: [item("a")] })
    .mockResolvedValueOnce({ status: 200, body: item("a") })
    .mockResolvedValueOnce({ status, body: { message: apiKey } });
  await expect(run(true)).rejects.toThrow(/E2B/);
  expect(await events()).toEqual([]);
  expect(messages.join(" ")).not.toContain(apiKey);
});
it("records the deletion attempt but no success when a concurrent delete wins", async () => {
  vi.mocked(E2bEndpoint.prototype.requestFor)
    .mockResolvedValueOnce({ status: 200, body: [item("a")] })
    .mockResolvedValueOnce({ status: 200, body: item("a") })
    .mockResolvedValueOnce({ status: 404, body: { code: 404, message: "absent" } });
  await run(true);
  expect(
    (
      await sql`SELECT target FROM capybara.audit_events WHERE action='device.cloud_legacy_delete_requested'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ target: "a" }]);
  expect(await events()).toEqual([]);
});
