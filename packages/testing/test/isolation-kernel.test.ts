import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  sharedPgAdminUrl,
  startPostgresContainer,
  startTestRedis,
  type TestContainer,
} from "../src/containers.js";
import { packFixture } from "../src/fixtures.js";
import { startIsolatedTestKernel } from "../src/isolation/index.js";

// `startIsolatedTestKernel` fails closed without the second dockerd: a plugin that needs full access
// gets no grant and the kernel refuses to start it, and a plugin the kernel admits but cannot
// run isolated (the supervisor's probe fails against an Engine that is not there) fails the
// post-start `expectIsolated`. Needs Docker for PostgreSQL and Valkey only.

const ENGINE_NOWHERE = "http://127.0.0.1:9";

let work: string;
let owned: TestContainer[] = [];
let fullAccess: PromiseSettledResult<unknown>;
let probeFails: PromiseSettledResult<unknown>;
let pushAdmitted: PromiseSettledResult<unknown>;

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), "isolation-kernel-")));
  let adminUrl = sharedPgAdminUrl();
  if (adminUrl === undefined) {
    const pg = await startPostgresContainer();
    owned.push(pg);
    adminUrl = pg.url;
  }
  const redis = await startTestRedis();
  owned.push(redis);
  const stack = {
    isolation: {
      engineUrl: ENGINE_NOWHERE,
      image: `sha256:${"0".repeat(64)}`,
      socketDir: work,
    },
  };
  const postgres = { adminUrl, socket: join(work, ".s.PGSQL.5432") };
  const start = async (
    fixture: "fake-push" | "isolation-trigger-source" | "isolation-push",
    admission?: Record<string, { pushProviderFixture: true }>,
  ) => {
    const archive = await packFixture(fixture, work);
    const kernel = await startIsolatedTestKernel({
      stack,
      postgres,
      redisUrl: redis.url,
      extensions: [archive.file],
      ...(admission !== undefined && { admission }),
      config: { roles: ["api"] },
    });
    // not expected: close what started so the file does not leak a kernel
    await kernel.close();
    return kernel;
  };
  // sequential: both kernels share the Redis
  fullAccess = await start("fake-push").then(
    (value) => ({ status: "fulfilled", value }) as const,
    (reason: unknown) => ({ status: "rejected", reason }) as const,
  );
  probeFails = await start("isolation-trigger-source").then(
    (value) => ({ status: "fulfilled", value }) as const,
    (reason: unknown) => ({ status: "rejected", reason }) as const,
  );
  pushAdmitted = await start("isolation-push", {
    "isolation-push": { pushProviderFixture: true },
  }).then(
    (value) => ({ status: "fulfilled", value }) as const,
    (reason: unknown) => ({ status: "rejected", reason }) as const,
  );
});

afterAll(async () => {
  await Promise.all(owned.map((c) => c.stop()));
  owned = [];
  if (work) await rm(work, { recursive: true, force: true });
});

const messageOf = (r: PromiseSettledResult<unknown>) =>
  r.status === "rejected" ? String((r.reason as Error).message) : "it started";

describe("startIsolatedTestKernel fails closed", () => {
  it("refuses a plugin that needs full access: no grant, and the kernel refuses to start it", () => {
    expect(fullAccess.status).toBe("rejected");
    expect(messageOf(fullAccess)).toMatch(
      /^isolated test kernel refused: fake-push needs full access \(server\), so it was not approved/,
    );
  });

  it("fails when an admitted plugin does not run isolated", () => {
    expect(probeFails.status).toBe("rejected");
    expect(messageOf(probeFails)).toMatch(
      /expected isolation-trigger-source to run isolated, but the isolation supervisor fails its \w+ check/,
    );
  });

  it("admits the brokered push fixture with pushProviderFixture: it fails only on the probe", () => {
    expect(messageOf(pushAdmitted)).not.toContain("needs full access");
    expect(messageOf(pushAdmitted)).toMatch(
      /expected isolation-push to run isolated, but the isolation supervisor fails its \w+ check/,
    );
  });
});
