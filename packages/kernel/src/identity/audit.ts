import { writeAuditEvent } from "../audit/full-access.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

/**
 * Writes one audit event (`action` is dotted lower-case English, e.g. `org.member.role_changed`)
 * through `db`: a service passes `this.db.db` (`KernelDb`: the context's transaction or the pool),
 * so the event commits or rolls back with the write it records. A full-access event is also copied
 * into every org it affects (`audit/full-access.ts`, plan task 1.4c).
 */
export async function audit(
  db: KernelSchemaDb,
  e: {
    /** The acting account; absent or null for the kernel itself (a job such as the scope sync). */
    actorAccountId?: string | null;
    actorTokenId?: string;
    orgId?: string;
    action: string;
    target?: string;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await writeAuditEvent(db, e);
}
