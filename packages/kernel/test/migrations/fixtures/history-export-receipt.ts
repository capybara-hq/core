import type pg from "pg";

/**
 * Write the receipt migration 0210 checks before it deletes histories: the exact conversation IDs
 * an operator exported and the manifest path. Tests use it to reach and pass 0210.
 */
export async function recordHistoryExport(
  client: pg.Client,
  ids: readonly string[],
  manifestPath: string,
): Promise<void> {
  await client.query("BEGIN READ WRITE");
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS capybara._history_export_0210 (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      conversation_ids text[] NOT NULL,
      manifest_path text NOT NULL CHECK (manifest_path <> '')
    )`);
    await client.query(
      `INSERT INTO capybara._history_export_0210 (conversation_ids, manifest_path)
       VALUES ($1, $2) ON CONFLICT (singleton) DO UPDATE SET
       conversation_ids = EXCLUDED.conversation_ids, manifest_path = EXCLUDED.manifest_path`,
      [ids, manifestPath],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
