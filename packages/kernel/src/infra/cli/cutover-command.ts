import { sql } from "kysely";
import { DirectoryCutover } from "../../devices/directory-cutover.js";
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
    const app = await openDirectoryMaintenance(config, createLogger("error", { write: () => {} }));
    try {
      const db = app.get(KernelDb).db;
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
        .run(input, (stage, pages, revoked) => Object.assign(result, { stage, pages, revoked }));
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
