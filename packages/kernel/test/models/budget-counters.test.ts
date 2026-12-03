import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import {
  readSettledModelUsage,
  recordSettledModelUsage,
} from "../../src/models/budget-counters.js";
import type { PriceSnapshot } from "../../src/models/price-snapshot.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 4);
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("settles exact currency buckets and all tokens in the usage transaction and UTC period", async () => {
  await sql`insert into capybara.orgs (id,slug,name) values ('o','o','Org')`.execute(db);
  await sql`insert into capybara.accounts (id,display_name) values ('a','Account')`.execute(db);
  const join = () =>
    sql`insert into capybara.memberships (org_id,account_id,role) values ('o','a','member')`.execute(
      db,
    );
  await join();
  const at = new Date("2031-05-31T23:59:59Z");
  const usage = {
    inputTokens: 2,
    outputTokens: 3,
    cacheReadTokens: 4,
    cacheWriteTokens: 5,
    cacheWriteByTtl: [{ ttl: 300, tokens: 5 }],
  };
  const price = {
    version: 1,
    status: "priced",
    currency: "USD",
    inputPerMTok: "0.001",
    outputPerMTok: "0.002",
    cacheReadPerMTok: null,
    cacheWritePerMTok: null,
    cacheWritePerMTokByTtl: { "300": "0.003" },
  } as const;
  const add = (snapshot: PriceSnapshot | null, accountId: string | null = "a", rollback = false) =>
    kernelDb(db)
      .transaction()
      .execute(async (trx) => {
        await recordSettledModelUsage(trx, {
          orgId: "o",
          usageSourceId: "usage-1",
          accountId,
          usage,
          at,
          snapshot,
        });
        if (rollback) throw new Error("rollback");
      });
  await expect(add(price, "a", true)).rejects.toThrow("rollback");
  await Promise.all([add(price), add(price)]);
  await add({
    ...price,
    currency: "EUR",
    inputPerMTok: "0",
    outputPerMTok: "0",
    cacheWritePerMTokByTtl: {},
  });
  await add({ version: 1, status: "unpriced", currency: "USD" });
  await add(null, null);
  await sql`delete from capybara.memberships where org_id='o' and account_id='a'`.execute(db);
  await join();
  const read = (when = at) => readSettledModelUsage(kernelDb(db), "o", "a", when);
  const expected = {
    tokens: "56",
    amounts: { USD: "0.000000054", EUR: "0" },
    unpricedTokens: "14",
    historicalUnknownTokens: "0",
  };
  expect(await read()).toEqual({
    priceCurrency: "USD",
    periodStart: "2031-05-01T00:00:00.000Z",
    resetAt: "2031-06-01T00:00:00.000Z",
    coverageStart: "2031-05-01T00:00:00.000Z",
    org: { ...expected, tokens: "70", historicalUnknownTokens: "14" },
    member: expected,
  });
  const empty = { tokens: "0", amounts: {}, unpricedTokens: "0", historicalUnknownTokens: "0" };
  expect((await read(new Date("2031-06-01T00:00:00Z"))).org).toEqual(empty);
  await sql`delete from capybara.accounts where id='a'`.execute(db);
  expect((await read()).member).toEqual(empty);
  expect((await read()).org.tokens).toBe("70");
  expect((await readSettledModelUsage(kernelDb(db), "o", null, at)).member).toBeNull();
});

it("keeps integer and fractional precision beyond JavaScript's safe integer range", async () => {
  await sql`insert into capybara.orgs (id, slug, name) values ('precise','precise','Org')`.execute(
    db,
  );
  const at = new Date("2031-07-01T00:00:00Z");
  const snapshot = {
    version: 1,
    currency: "USD",
    status: "priced",
    inputPerMTok: "1.000000001",
    outputPerMTok: "0",
    cacheReadPerMTok: null,
    cacheWritePerMTok: null,
  } as const;
  for (const inputTokens of [Number.MAX_SAFE_INTEGER, 2]) {
    await kernelDb(db)
      .transaction()
      .execute((trx) =>
        recordSettledModelUsage(trx, {
          orgId: "precise",
          usageSourceId: `usage-${inputTokens}`,
          accountId: null,
          at,
          snapshot,
          usage: { inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      );
  }
  const { org } = await readSettledModelUsage(kernelDb(db), "precise", null, at);
  expect(org.tokens).toBe("9007199254740993");
  expect(org.amounts).toEqual({ USD: "9007199263.748192254740993" });
});
