import { createHash } from "node:crypto";

/**
 * The dedicated PostgreSQL login of an extension, derived from the database and the extension
 * name (`cap_ext_<sha256(database, name)[0:40]>`). It is never read from a row, so a forged row
 * cannot redirect provisioning or unsealing to another role.
 */
export function extensionLoginName(database: string, name: string): string {
  const hash = createHash("sha256").update(database).update("\0").update(name).digest("hex");
  return `cap_ext_${hash.slice(0, 40)}`;
}
