import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

export const HISTORY_READER_COMMIT = "7f9219a073776ac42cf142fb6e11200065a2c7ad";
export const HISTORY_EVENT_TYPES = [
  "device_paths",
  "permission_context",
  "permission_reviewed",
  "approval_requested",
];
type EventInput = { type: string; payload: unknown };
export type HistoryEventRow = EventInput & { conversation_id: string; seq: string };
type Result = { success: boolean };
export interface OriginalReader {
  ManagedDevicePathsV1Schema: { safeParse(value: unknown): Result };
  ConversationEventSchema: { safeParse(value: EventInput): Result };
  upconvertPermissionContext(value: unknown): unknown;
}
interface Transcript {
  conversation: { id: string; org_id: string };
  runs: unknown[];
  events: unknown[];
}
interface Candidate {
  id: string;
  event_count: string;
  device_ids: string[];
  reasons: string[];
}
interface Entry {
  id: string;
  deviceIds: string[];
  file: string;
  sha256: string;
  eventCount: number;
  reasons: string[];
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
const has = (value: unknown, key: string) => Object.hasOwn(record(value) ?? {}, key);
function cleanExpansion(value: unknown): unknown {
  const object = record(value);
  if (!object || !has(object, "readDirectories")) return value;
  const { readDirectories: _reads, ...rest } = object;
  return rest;
}

// This is the reviewed #1180 inventory, using the original parser and refinements at the pinned reader commit.
// Keep the SQL translation in 0210 and this read-only evaluator in agreement.
export function reasonsFor({ type, payload }: EventInput, reader: OriginalReader): string[] {
  const value = record(payload);
  if (type === "device_paths") {
    if (has(payload, "permissionContextVersion")) {
      return reader.ManagedDevicePathsV1Schema.safeParse(payload).success
        ? []
        : ["invalid_after_rewrite"];
    }
    const reason =
      has(payload, "mode") || has(payload, "allowedMode")
        ? "device_paths_auto_sandbox"
        : has(payload, "tier") || has(payload, "isolation")
          ? "device_paths_tier_isolation"
          : has(payload, "roots")
            ? "device_paths_roots_only"
            : "device_paths_other_unmarked";
    return value?.network === "none" ? [reason, "device_paths_string_network_none"] : [reason];
  }
  let normalized = payload;
  if (type === "permission_context") normalized = reader.upconvertPermissionContext(payload);
  if (type === "permission_reviewed" && value && has(value.permissionScope, "readDirectories"))
    normalized = { ...value, permissionScope: cleanExpansion(value.permissionScope) };
  const command = record(value?.command);
  if (type === "approval_requested" && command && has(command.permissionScope, "readDirectories"))
    normalized = {
      ...value,
      command: { ...command, permissionScope: cleanExpansion(command.permissionScope) },
    };
  return reader.ConversationEventSchema.safeParse({ type, payload: normalized }).success
    ? []
    : ["invalid_after_rewrite"];
}

const digest = (data: string) => createHash("sha256").update(data).digest("hex");

export async function selectHistoryCandidates(
  client: pg.Client,
  classify: (event: HistoryEventRow) => string[],
): Promise<Candidate[]> {
  const direct = new Map<string, Set<string>>();
  const select = (id: string, reasons: readonly string[]) => {
    if (reasons.length === 0) return;
    const set = direct.get(id) ?? new Set<string>();
    for (const reason of reasons) set.add(reason);
    direct.set(id, set);
  };
  // Bound each read batch without changing the inventory predicate or snapshot.
  let cursor: { conversation_id: string; seq: string } | undefined;
  for (;;) {
    const rows = await client.query<HistoryEventRow>(
      `SELECT conversation_id, seq, type, payload FROM capybara.conversation_events
       WHERE type = ANY($1::text[])
         AND ($2::text IS NULL OR (conversation_id, seq) > ($2, $3::bigint))
       ORDER BY conversation_id, seq LIMIT 1000`,
      [HISTORY_EVENT_TYPES, cursor?.conversation_id ?? null, cursor?.seq ?? null],
    );
    for (const row of rows.rows) select(row.conversation_id, classify(row));
    if (rows.rows.length < 1000) break;
    cursor = rows.rows.at(-1);
  }
  const depths = await client.query<{ id: string }>(
    `SELECT c.id FROM capybara.conversations c
     LEFT JOIN capybara.conversations p ON p.id = c.parent_conversation_id AND p.org_id = c.org_id
     WHERE c.kind = 'subagent' AND c.subagent_depth = 0
       AND NOT coalesce(p.kind IS DISTINCT FROM 'subagent' AND p.id IS NOT NULL
         AND p.parent_conversation_id IS NULL AND p.subagent_depth = 0, false)`,
  );
  for (const { id } of depths.rows) select(id, ["child_depth_unresolved_or_changes_baseline"]);

  const tree = await client.query<Omit<Candidate, "reasons">>(
    `WITH RECURSIVE candidates(id) AS (
       SELECT unnest($1::text[])
       UNION
       SELECT c.id FROM capybara.conversations c JOIN candidates p ON c.parent_conversation_id = p.id
     ), ancestors(candidate_id, ancestor_id) AS (
       SELECT id, id FROM candidates
       UNION
       SELECT a.candidate_id, p.id
       FROM ancestors a
       JOIN capybara.conversations c ON c.id = a.ancestor_id
       JOIN capybara.conversations p ON p.id = c.parent_conversation_id AND p.org_id = c.org_id
     ), devices(candidate_id, device_id) AS (
       SELECT a.candidate_id, c.device_id FROM ancestors a
       JOIN capybara.conversations c ON c.id = a.ancestor_id WHERE c.device_id IS NOT NULL
       UNION
       SELECT c.id, i.device_id FROM candidates c JOIN capybara.sandbox_operation_intents i
         ON i.conversation_id = c.id OR i.root_conversation_id = c.id
     )
     SELECT c.id, (SELECT count(*) FROM capybara.conversation_events e
       WHERE e.conversation_id = c.id) AS event_count,
       ARRAY(SELECT d.device_id FROM devices d WHERE d.candidate_id = c.id ORDER BY d.device_id)
         AS device_ids
     FROM candidates c ORDER BY id`,
    [[...direct.keys()]],
  );
  return tree.rows.map((row) => ({ ...row, reasons: [...(direct.get(row.id) ?? [])].sort() }));
}

async function writeTranscripts(
  client: pg.Client,
  reader: OriginalReader,
  dir: string,
): Promise<Entry[]> {
  const candidates = await selectHistoryCandidates(client, (event) => reasonsFor(event, reader));
  const entries: Entry[] = [];
  for (const { id, event_count, device_ids, reasons } of candidates) {
    // PostgreSQL emits JSON text directly to preserve the original numeric precision in exports.
    const result = await client.query<{ data: string }>(
      `SELECT jsonb_build_object(
         'conversation', to_jsonb(c),
         'runs', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at, r.id)
            FROM capybara.runs r WHERE r.conversation_id = c.id), '[]'::jsonb),
         'events', coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.seq)
            FROM capybara.conversation_events e WHERE e.conversation_id = c.id), '[]'::jsonb)
       )::text AS data FROM capybara.conversations c WHERE c.id = $1`,
      [id],
    );
    const data = result.rows[0]?.data;
    if (!data) throw new Error("Missing conversation within the export snapshot");
    const file = `${digest(id)}.json`;
    await writeFile(join(dir, file), data, { mode: 0o600, flag: "wx" });
    entries.push({
      id,
      deviceIds: device_ids,
      file,
      sha256: digest(data),
      eventCount: Number(event_count),
      reasons,
    });
  }
  return entries;
}

async function verify(dir: string, entries: readonly Entry[]) {
  for (const { id, file, sha256, eventCount } of entries) {
    const path = join(dir, file);
    const data = await readFile(path, "utf8");
    const transcript = JSON.parse(data) as Transcript;
    if (
      ((await stat(path)).mode & 0o077) !== 0 ||
      transcript.conversation.id !== id ||
      transcript.events.length !== eventCount ||
      digest(data) !== sha256
    )
      throw new Error("Transcript verification failed");
  }
}

/** Writes only the verified export receipt, in a separate transaction from the read-only export. */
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

export async function loadHistoryReader(baselineWorktree: string): Promise<OriginalReader> {
  const head = execFileSync("git", ["-C", baselineWorktree, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  if (head !== HISTORY_READER_COMMIT)
    throw new Error("The baseline worktree must be at the approved reader commit");
  execFileSync("git", ["-C", baselineWorktree, "diff", "HEAD", "--quiet", "--", "packages"]);
  const moduleUrl = pathToFileURL(
    resolve(baselineWorktree, "packages/kernel/src/conversations/events.ts"),
  );
  return (await import(moduleUrl.href)) as OriginalReader;
}

async function main() {
  const [baselineWorktree, output, mode, extra] = process.argv.slice(2);
  const url = process.env.CAPYBARA_DB__URL;
  if (
    !baselineWorktree ||
    !output ||
    extra ||
    (mode && mode !== "--preview") ||
    !isAbsolute(output) ||
    !url
  )
    throw new Error(
      "Usage: CAPYBARA_DB__URL=<connection> <baseline-worktree> <absolute-output> [--preview]",
    );
  const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  if (!relative(repo, output).startsWith("../"))
    throw new Error("Export transcripts to a new directory outside the repository");

  const reader = await loadHistoryReader(baselineWorktree);
  await mkdir(output, { mode: 0o700 });
  const client = new pg.Client({ connectionString: url, application_name: "capybara-0210-export" });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL row_security = off");
    const entries = await writeTranscripts(client, reader, output);
    await client.query("COMMIT");

    await verify(output, entries);
    const direct = entries.filter(({ reasons }) => reasons.length > 0).length;
    const reasonCounts: Record<string, number> = {};
    for (const { reasons } of entries)
      for (const reason of reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    const counts = { direct, descendantsOnly: entries.length - direct, reasonCounts };
    const manifestPath = join(output, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify(
        { migration: "0210", baselineCommit: HISTORY_READER_COMMIT, counts, transcripts: entries },
        null,
        2,
      ),
      { mode: 0o600, flag: "wx" },
    );
    if (mode !== "--preview")
      await recordHistoryExport(
        client,
        entries.map(({ id }) => id),
        manifestPath,
      );
    console.log(JSON.stringify(counts));
  } finally {
    await client.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    // Database and parser errors can include transcript data or connection parameters.
    const code = record(error)?.code;
    console.error(
      "History export failed.",
      typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "",
    );
    process.exitCode = 1;
  });
}
