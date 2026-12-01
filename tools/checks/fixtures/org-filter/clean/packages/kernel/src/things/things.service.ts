// A clean tree: every query on an org-scoped table filters by org_id or says why it need not.
declare const db: any;
declare const sql: any;
declare function Injectable(): ClassDecorator;
declare function asPlatform<T>(reason: string, fn: () => T): T;

export async function byOrg(orgId: string, id: string) {
  await db.selectFrom("things").selectAll().where("org_id", "=", orgId).where("id", "=", id);
  await db.updateTable("things as t").set({ id }).where("t.org_id", "=", orgId);
  await db.deleteFrom("notes").where((eb: any) => eb.and([eb("org_id", "=", orgId)]));
  // a table without org_id is not checked
  await db.selectFrom("orgs").selectAll().where("id", "=", id);
  // a subquery on an org-scoped table that filters covers the outer query (join through it)
  await db
    .selectFrom("notes")
    .selectAll()
    .where("thing_id", "in", db.selectFrom("things").select("id").where("org_id", "=", orgId));
  // a join whose condition carries org_id
  await db
    .selectFrom("notes as n")
    .innerJoin("things as t", (j: any) => j.onRef("t.org_id", "=", "n.org_id"))
    .selectAll();
  // built in a variable and filtered later in the same function
  let q = db.selectFrom("things").selectAll();
  q = q.where("org_id", "=", orgId);
  await q.execute();
  await sql`SELECT id FROM capybara.things WHERE org_id = ${orgId}`.execute(db);
  // inserts write the row's own org and are not checked
  await db.insertInto("things").values({ id, org_id: orgId });
}

export async function sweep() {
  // a deployment-wide query runs in the platform scope (RLS spec §10)
  await asPlatform("sweep", async () => {
    // org-filter: deployment-wide sweep across every org, each row handled in its own org
    await db.selectFrom("things").select(["id", "org_id"]).execute();
  });
}

// org-filter: deployment-wide cleanup across every org; its caller runs it in asPlatform
export const cleanup = () =>
  asPlatform("cleanup", () => db.deleteFrom("notes").where("id", "=", "x").execute());

@Injectable()
// org-filter: super-admin service (platform guard on every route), reads every org on purpose
export class PlatformThings {
  async all() {
    return db.selectFrom("things").selectAll().execute();
  }
}

// org-filter: kernel job service; every id comes from a job payload the kernel wrote
@Injectable()
export class ThingJobs {
  async one(id: string) {
    return db.selectFrom("notes").selectAll().where("id", "=", id).execute();
  }
}

export const readReservedScope = () => {
  // org-filter: deployment-wide read of records in the reserved deployment scope
  return asPlatform("Read deployment records", () =>
    db.selectFrom("things").where("org_id", "=", "_deployment").execute(),
  );
};

export const insertPersonalRecord = () => {
  // org-filter: deployment-wide write of an account-owned record with a null org_id
  return asPlatform("Write account-owned record", () =>
    db.insertInto("things").values({ org_id: null }).execute(),
  );
};
