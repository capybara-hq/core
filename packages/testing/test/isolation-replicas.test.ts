import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sharedPgAdminUrl, startPostgresContainer, type TestContainer } from "../src/containers.js";
import { packFixture } from "../src/fixtures.js";
import { startIsolatedDualReplica } from "../src/isolation/index.js";

// The isolated dual-replica harness fails closed without the second dockerd, in both child
// replicas: a plugin that needs full access gets no grant and the kernel refuses it; a plugin the
// kernel admits but cannot run isolated (the supervisor's probe fails against an Engine that is
// not there) fails the child's own `expectIsolated`; and the admission seam reaches the children
// over their start IPC message (with `browserFullAccess` a plugin with a client is admitted, then
// fails only on the probe). Needs Docker for PostgreSQL and Valkey only.

const ENGINE_NOWHERE = "http://127.0.0.1:9";

let work: string;
const owned: TestContainer[] = [];
const outcomes: Record<string, PromiseSettledResult<unknown>> = {};

const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
  p.then(
    (value) => ({ status: "fulfilled", value }) as const,
    (reason: unknown) => ({ status: "rejected", reason }) as const,
  );

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), "isolation-replicas-")));
  let adminUrl = sharedPgAdminUrl();
  if (adminUrl === undefined) {
    const pg = await startPostgresContainer();
    owned.push(pg);
    adminUrl = pg.url;
  }
  const stack = {
    isolation: { engineUrl: ENGINE_NOWHERE, image: `sha256:${"0".repeat(64)}`, socketDir: work },
  };
  const postgres = { adminUrl, socket: join(work, ".s.PGSQL.5432") };
  const channel = (await packFixture("fake-im", work)).file;
  const client = (await packFixture("fake-client", work)).file;
  const trigger = (await packFixture("isolation-trigger-source", work)).file;
  const start = async (extensions: string[], admission?: Record<string, object>) => {
    const harness = await startIsolatedDualReplica({
      stack,
      postgres,
      extensions,
      ...(admission !== undefined && { admission }),
      roles: [["api"], ["api"]],
    });
    // not expected: stop what started so the file does not leak replicas
    await harness.stop();
    return harness;
  };
  outcomes.fullAccess = await settle(start([channel]));
  outcomes.probe = await settle(start([trigger]));
  outcomes.admitted = await settle(start([client], { "fake-client": { browserFullAccess: true } }));
});

afterAll(async () => {
  await Promise.all(owned.map((c) => c.stop()));
  if (work) await rm(work, { recursive: true, force: true });
});

const messageOf = (r: PromiseSettledResult<unknown> | undefined) =>
  r?.status === "rejected" ? String((r.reason as Error).message) : "it started";

describe("startIsolatedDualReplica fails closed", () => {
  it("refuses a plugin that needs full access: no grant, and the kernels refuse to start it", () => {
    expect(messageOf(outcomes.fullAccess)).toMatch(
      /^isolated test kernel refused: fake-im needs full access \(server\), so it was not approved/,
    );
  });

  it("fails in the child when an admitted plugin does not run isolated", () => {
    expect(messageOf(outcomes.probe)).toMatch(
      /replica failed to start \(index \d\): expected isolation-trigger-source to run isolated, but the isolation supervisor fails its \w+ check/,
    );
  });

  it("hands the admission seam to the children over IPC", () => {
    // without the seam the kernel refuses the client's browser realm; with it, only the probe fails
    const message = messageOf(outcomes.admitted);
    expect(message).not.toContain("needs full access");
    expect(message).toMatch(
      /replica failed to start \(index \d\): expected fake-client to run isolated, but the isolation supervisor fails/,
    );
  });
});
