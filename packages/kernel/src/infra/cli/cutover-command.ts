import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { cutoverDigest, DirectoryCutover } from "../../devices/directory-cutover.js";
import { createLogger } from "../../log.js";
import { KernelDb } from "../database/kernel-db.js";
import { rlsEnforceProblem } from "../database/rls-role.js";
import { deploymentInputs } from "./cutover-inputs.js";
import { openDirectoryMaintenance } from "./directory-cutover.js";

type Stage =
  | "configuration"
  | "reservation"
  | "database"
  | "preflight"
  | "page"
  | "final"
  | "shutdown"
  | "complete";
type Result = { stage: Stage; pages: number; revoked: number };

// The controller owns exclusion. Independently require the original singleton
// backend throughout the run, including inside the page transaction. Clear PG's
// cached statistics snapshot before sampling again in the same transaction.
function exclusiveSession(name: string) {
  let backend: string | undefined;
  return async (db: KernelSchemaDb) => {
    await sql`SELECT pg_stat_clear_snapshot()`.execute(db);
    const {
      rows: [self],
    } = await sql<{
      identity: string;
    }>`SELECT json_build_array(pid,extract(epoch from backend_start))::text AS identity
 FROM pg_stat_activity WHERE pid=pg_backend_pid() AND application_name=${name}
 AND backend_start IS NOT NULL
 AND current_setting('statement_timeout')='10s' AND current_setting('lock_timeout')='1s'
 AND NOT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid())
 AND NOT EXISTS(SELECT FROM pg_prepared_xacts WHERE database=current_database())`.execute(db);
    if (!self || (backend !== undefined && backend !== self.identity))
      throw new Error("Database session changed");
    backend = self.identity;
  };
}

// The CLI owns this bounded watchdog. It cannot grant access or take over an
// expired attempt. The external controller independently fences the DB sessions.
export async function runDirectoryCutover(
  env: NodeJS.ProcessEnv,
  abort: (result: Result) => never,
): Promise<Result> {
  const result: Result = { stage: "configuration", pages: 0, revoked: 0 };
  let monitor: ReturnType<typeof setInterval> | undefined;
  try {
    const { config, claim } = await deploymentInputs(env);
    result.stage = "reservation";
    const input = claim();
    const held = input.reservation.assertHeld;
    monitor = setInterval(() => {
      try {
        held();
      } catch {
        abort({ ...result, stage: "reservation" });
      }
    }, 500);
    result.stage = "database";
    const { deployment, generation, attempt } = input.reservation;
    const name = `cap-cutover-${cutoverDigest([deployment, generation, attempt]).slice(0, 48)}`;
    const url = new URL(config.db.url);
    url.searchParams.set("application_name", name);
    url.searchParams.set("options", "-c statement_timeout=10000 -c lock_timeout=1000");
    const scoped = { ...config, db: { ...config.db, url: url.toString(), poolMax: 1 } };
    const verifySession = exclusiveSession(name);
    const app = await openDirectoryMaintenance(scoped, createLogger("error", { write: () => {} }));
    try {
      const db = app.get(KernelDb).db;
      await verifySession(db);
      const {
        rows: [role],
      } = await sql<{ valid: boolean }>`SELECT
 current_database()=${input.reservation.database} AND session_user=current_user AND current_user='capybara_runtime'
 AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT EXISTS
 (SELECT FROM pg_auth_members WHERE member=r.oid) AS valid
 FROM pg_roles r WHERE rolname=current_user`.execute(db);
      if (!role?.valid || (await rlsEnforceProblem(db, config.db.rlsOwnerRole)))
        throw new Error("Runtime role");
      held();
      result.stage = "preflight";
      await app
        .get(DirectoryCutover)
        .run(
          input,
          (stage, pages, revoked) => Object.assign(result, { stage, pages, revoked }),
          verifySession,
        );
      result.stage = "shutdown";
    } finally {
      await app.close();
    }
    held();
    result.stage = "complete";
  } catch {
    // In particular, never serialize PG errors, Nest errors, mounted paths or config diagnostics.
  } finally {
    if (monitor) clearInterval(monitor);
  }
  return result;
}
