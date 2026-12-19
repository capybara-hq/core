import {
  type CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { describe, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { admittedApprovalCovers } from "../../src/extensions/approved-permissions.js";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import { ReadPlans } from "../../src/infra/database/scoped-dialect.js";

// Which scoped reads a connection prepares (#2308: the cold isolated grant read was planned anew
// on every admission because ReadPlans refused it).

/** A select of about `length` characters with one parameter. */
const sized = (length: number, tag: string) =>
  `select "id" from "t" where "id" = $1 and "tag" <> '${tag} ${"x".repeat(Math.max(0, length - 60))}'`;

const sightings = (plans: ReadPlans, sql: string) => [
  plans.nameFor(sql, [1]),
  plans.nameFor(sql, [1]),
];

describe("ReadPlans", () => {
  it("prepares a recurring read with count(*) on its second sighting", () => {
    const [first, second] = sightings(
      new ReadPlans(),
      `select count(*) as "n" from "t" where "org_id" = $1`,
    );
    expect(first).toBeUndefined();
    expect(second).toMatch(/^capybara_read_\d+$/);
  });

  it("never prepares a wildcard projection, whose result type a migration could change", () => {
    const plans = new ReadPlans();
    expect(sightings(plans, `select * from "t" where "id" = $1`)).toEqual([undefined, undefined]);
    expect(sightings(plans, `select "t".* from "t" where "id" = $1`)).toEqual([
      undefined,
      undefined,
    ]);
    expect(sightings(plans, `select count(*), "t".* from "t" where "id" = $1`)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("prepares long reads within their own per-connection quota", () => {
    const plans = new ReadPlans();
    const long = [1, 2, 3, 4, 5].map((n) => sized(12_600, `long-${n}`));
    const names = long.map((sql) => sightings(plans, sql)[1]);
    expect(names.slice(0, 4).every((name) => name !== undefined)).toBe(true);
    // the fifth long statement exceeds the quota; a prepared one keeps its name
    expect(names[4]).toBeUndefined();
    expect(plans.nameFor(long[0] as string, [1])).toBe(names[0]);
    // short reads still prepare
    expect(sightings(plans, sized(200, "short"))[1]).toBeDefined();
  });

  it("never prepares a read longer than the hard cap", () => {
    expect(sightings(new ReadPlans(), sized(40_000, "huge"))).toEqual([undefined, undefined]);
  });
});

/** The SQL admittedApprovalCovers sends, without a database. */
async function grantSql(
  hooks: ("usage.report" | "model.request" | "tool.preExecute")[],
  orgId: string | undefined,
): Promise<CompiledQuery> {
  const captured: CompiledQuery[] = [];
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => ({
          executeQuery: async (query: CompiledQuery) => {
            captured.push(query);
            return { rows: [] };
          },
          streamQuery: () => {
            throw new Error("not streamed");
          },
        }),
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }).withSchema("capybara") as unknown as KernelSchemaDb;
  const required = buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: { hooks },
  });
  await admittedApprovalCovers(db, { plugin: "p", installedSha: "a".repeat(64), orgId }, required);
  const [query] = captured;
  if (!query) throw new Error("no query");
  return query;
}

describe("the isolated grant read", () => {
  it("has one shape for any number of required keys, and a connection prepares it", async () => {
    for (const orgId of [undefined, "00000000-0000-0000-0000-000000000001"]) {
      const one = await grantSql(["usage.report"], orgId);
      const three = await grantSql(["usage.report", "model.request", "tool.preExecute"], orgId);
      expect(three.sql).toBe(one.sql);
      const [first, second] = sightings(new ReadPlans(), one.sql);
      expect(first).toBeUndefined();
      expect(second).toBeDefined();
    }
  });
});
