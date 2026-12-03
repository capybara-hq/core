import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Kysely, sql } from "kysely";
import { migrate } from "../../../src/db/migrator.js";
import { KERNEL_MIGRATIONS_DIR } from "../../../src/kernel.js";

/** Reproduce the previous release's completed backfill before booting the current kernel. */
export async function backfillHistoricalEventOwners(
  url: string,
  dir: string,
  db: Kysely<unknown>,
): Promise<void> {
  for (const file of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file.slice(0, 4) <= "0215") {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
    }
  }
  await migrate(url, { schema: "capybara", dir });
  await sql`
    UPDATE capybara.conversation_events e SET org_id = c.org_id
    FROM capybara.conversations c
    WHERE e.conversation_id = c.id AND e.org_id IS NULL
  `.execute(db);
}
