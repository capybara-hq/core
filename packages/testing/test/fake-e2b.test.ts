import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeE2BServer, startFakeE2B } from "../src/index.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function fake(opts: Parameters<typeof startFakeE2B>[0] = {}): Promise<FakeE2BServer> {
  const f = await startFakeE2B(opts);
  cleanups.push(() => f.close());
  return f;
}

function api(f: FakeE2BServer, method: string, path: string, body?: unknown) {
  return fetch(`${f.url}${path}`, {
    method,
    headers: { "x-api-key": f.apiKey, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function buildFromImage(f: FakeE2BServer, name: string, image: string) {
  // the calls of Template.build(Template().fromImage(image), { alias }) in e2b@2.58.0
  const req = await api(f, "POST", "/v3/templates", { name });
  expect(req.status).toBe(202);
  const { templateID, buildID } = (await req.json()) as { templateID: string; buildID: string };
  const trigger = await api(f, "POST", `/v2/templates/${templateID}/builds/${buildID}`, {
    fromImage: image,
    steps: [],
    force: false,
  });
  expect(trigger.status).toBe(202);
  return { templateID, buildID };
}

async function status(f: FakeE2BServer, t: { templateID: string; buildID: string }) {
  const res = await api(f, "GET", `/templates/${t.templateID}/builds/${t.buildID}/status`);
  return ((await res.json()) as { status: string }).status;
}

async function createSandbox(f: FakeE2BServer, templateID: string) {
  const res = await api(f, "POST", "/v2/sandboxes", { templateID });
  return { res, body: (await res.json()) as { sandboxID: string; envdAccessToken: string } };
}

/** Starts a long-running process and drops the connection (the process outlives the request). */
async function startLong(f: FakeE2BServer, id: string, token: string, script: string) {
  const msg = Buffer.from(JSON.stringify({ process: { cmd: "/bin/sh", args: ["-c", script] } }));
  const head = Buffer.alloc(5);
  head.writeUInt32BE(msg.byteLength, 1);
  const ac = new AbortController();
  void fetch(`${f.url}/process.Process/Start`, {
    method: "POST",
    signal: ac.signal,
    headers: {
      "content-type": "application/connect+json",
      "e2b-sandbox-id": id,
      "x-access-token": token,
      authorization: `Basic ${Buffer.from("user:").toString("base64")}`,
    },
    body: Buffer.concat([head, msg]),
  }).catch(() => undefined);
  await expect.poll(() => f.running(id).length).toBeGreaterThan(0);
  ac.abort();
}

describe("fake E2B template build", () => {
  it("template build from image becomes usable by alias", async () => {
    const f = await fake({ templateBuildMs: 150 });
    expect((await api(f, "GET", "/templates/aliases/capybara-sandbox-1")).status).toBe(404);
    const t = await buildFromImage(f, "capybara-sandbox-1", "ghcr.io/x/sandbox:1");
    expect((await api(f, "GET", "/templates/aliases/capybara-sandbox-1")).status).toBe(200);
    expect(await status(f, t)).toBe("building");
    // a template still building cannot create sandboxes
    expect((await createSandbox(f, "capybara-sandbox-1")).res.status).toBe(404);
    await expect.poll(() => status(f, t), { timeout: 3000 }).toBe("ready");
    expect(f.templates.get("capybara-sandbox-1")?.image).toBe("ghcr.io/x/sandbox:1");
    const made = await createSandbox(f, "capybara-sandbox-1");
    expect(made.res.status).toBe(201);
    expect(f.sandboxes.get(made.body.sandboxID)?.templateID).toBe(t.templateID);
  });

  it("seeds existing aliases as ready templates", async () => {
    const f = await fake({ templates: ["seeded"] });
    expect((await api(f, "GET", "/templates/aliases/seeded")).status).toBe(200);
    expect((await createSandbox(f, "seeded")).res.status).toBe(201);
  });
});

describe("fake E2B pause", () => {
  it("memory-less pause keeps files and drops processes", async () => {
    const f = await fake();
    const { body } = await createSandbox(f, "base");
    const id = body.sandboxID;
    await startLong(f, id, body.envdAccessToken, "echo kept > /workspace/a.txt; sleep 60");
    await expect.poll(() => existsSync(f.hostPath(id, "/workspace/a.txt"))).toBe(true);

    expect((await api(f, "POST", `/sandboxes/${id}/pause`, { memory: false })).status).toBe(204);
    expect(f.running(id)).toEqual([]);
    expect((await api(f, "POST", `/v2/sandboxes/${id}/connect`, { timeout: 60 })).status).toBe(201);
    expect(f.running(id)).toEqual([]);
    expect(readFileSync(f.hostPath(id, "/workspace/a.txt"), "utf8")).toBe("kept\n");
  });

  it("pause with memory keeps processes", async () => {
    const f = await fake();
    const { body } = await createSandbox(f, "base");
    const id = body.sandboxID;
    await startLong(f, id, body.envdAccessToken, "sleep 60");
    expect((await api(f, "POST", `/sandboxes/${id}/pause`, {})).status).toBe(204);
    expect(f.running(id).length).toBe(1);
    expect(f.sandboxes.get(id)?.pausedWithMemory).toBe(true);
  });

  it("removed sandbox returns 404 on connect", async () => {
    const f = await fake();
    const { body } = await createSandbox(f, "base");
    const id = body.sandboxID;
    expect((await api(f, "POST", `/sandboxes/${id}/pause`, { memory: false })).status).toBe(204);
    await f.removeSandbox(id);
    expect((await api(f, "POST", `/v2/sandboxes/${id}/connect`, { timeout: 60 })).status).toBe(404);
  });
});

describe("fake E2B create and inspect", () => {
  it("reads network settings from sandbox details and returns 404 on GET network", async () => {
    const f = await fake();
    const { body } = await createSandbox(f, "base");
    const path = "/sandboxes/" + body.sandboxID;
    const put = await api(f, "PUT", path + "/network", { allow_internet_access: false });
    expect(put.status).toBe(204);
    expect((await api(f, "GET", path + "/network")).status).toBe(404);
    const inspect = async () => (await api(f, "GET", path)).json();
    expect(await inspect()).toMatchObject({ allowInternetAccess: false, network: {} });
    const policy = { allowOut: ["example.com"], denyOut: ["0.0.0.0/0"] };
    expect((await api(f, "PUT", path + "/network", policy)).status).toBe(204);
    expect(await inspect()).toMatchObject({ allowInternetAccess: false, network: policy });
    expect((await api(f, "POST", path + "/pause", { memory: false })).status).toBe(204);
    expect((await api(f, "PUT", path + "/network", { allow_internet_access: false })).status).toBe(
      404,
    );
    expect(await inspect()).toMatchObject({ state: "paused", network: policy });
    expect((await api(f, "DELETE", path)).status).toBe(204);
    expect((await api(f, "PUT", path + "/network", { allow_internet_access: false })).status).toBe(
      404,
    );
  });

  it("drops the reply of a create but keeps its sandbox, once", async () => {
    const f = await fake({ templates: ["base"] });
    const templateID = f.templates.get("base")?.templateID as string;
    f.dropReplyNext({ method: "POST", path: /^\/v2\/sandboxes$/ });
    await expect(createSandbox(f, templateID)).rejects.toThrow();
    expect(f.sandboxes.size).toBe(1);
    const { res } = await createSandbox(f, templateID);
    expect(res.status).toBe(201);
    expect(f.sandboxes.size).toBe(2);
  });

  it("omits domain and includes the envd token for create, inspect and connect", async () => {
    const f = await fake({ templates: ["base"] });
    const templateID = f.templates.get("base")?.templateID as string;
    const res = await api(f, "POST", "/v2/sandboxes", { templateID, metadata: { k: "v" } });
    const created = (await res.json()) as { sandboxID: string };
    const { sandboxID } = created;
    const got = await api(f, "GET", `/sandboxes/${sandboxID}`);
    expect(got.status).toBe(200);
    const inspected = await got.json();
    const connected = await api(f, "POST", `/v2/sandboxes/${sandboxID}/connect`, { timeout: 120 });
    for (const body of [created, inspected, await connected.json()]) {
      if (!body || typeof body !== "object" || !("envdAccessToken" in body))
        throw Error("Missing envd access token");
      expect(Object.hasOwn(body, "domain")).toBe(false);
      expect(typeof body.envdAccessToken === "string" && body.envdAccessToken.length > 0).toBe(
        true,
      );
    }
    expect(inspected).toMatchObject({
      sandboxID,
      templateID,
      metadata: { k: "v" },
      state: "running",
    });
    expect((await api(f, "GET", "/sandboxes/missing")).status).toBe(404);
  });
});

it("replays a lost template registration and paginates the resulting inventory", async () => {
  const f = await fake({ templates: ["seed"] });
  const path = "/v3/templates";
  const create = () =>
    fetch(f.url + path, {
      method: "POST",
      headers: {
        "X-API-Key": f.apiKey,
        "Idempotency-Key": "build-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "new" }),
    });
  f.dropReplyNext({ path: /^\/v3\/templates$/ });
  await expect(create()).rejects.toThrow();
  const first = f.templates.get("new");
  const buildID = first?.buildID;
  expect(buildID).toBeDefined();
  expect(await (await create()).json()).toMatchObject({ templateID: first?.templateID, buildID });
  expect(f.calls.map((c) => c.idempotencyKey)).toEqual(["build-key", "build-key"]);
  const page = await api(f, "GET", "/v2/templates?limit=1");
  expect(page.headers.get("x-next-token")).toBe("1");
  expect(await (await api(f, "GET", "/v2/templates?limit=1&nextToken=1")).json()).toEqual([
    { templateID: first?.templateID },
  ]);
  const builds = `/templates/${first?.templateID}/builds`;
  expect(await (await api(f, "GET", builds)).json()).toEqual([{ buildID }]);
  f.replyNext({ path: /\/builds$/ }, 200, []);
  expect(await (await api(f, "GET", builds)).json()).toEqual([]);
  expect(await (await api(f, "GET", builds)).json()).toEqual([{ buildID }]);
});
