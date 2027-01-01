import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Every column the listing binding's checks read is covered by a change trigger of migrations 0290 and 0328
 * (isolated device access routes design, "Change history in PG"): a column read by
 * `DeviceAccess.usable` (devices/access.ts), `DeviceProviderSelection.isOnInOrg` (its org rows)
 * or `DeviceAccessService.scopedDevice` (device-access/device-access.service.ts, with the
 * ancestry read of `rootConversationOf`) is either a key column of the trigger's key or a watched
 * column whose update advances it. Adding a read without a trigger fails here, and so does a new
 * awaited helper in one of those reads: each one is listed with what covers it.
 */

const source = (path: string) =>
  readFileSync(new URL(`../../src/${path}`, import.meta.url), "utf8");
const migration =
  source("migrations/0290_device_listing_changes.sql") +
  source("migrations/0328_conversation_device_policy.sql");

interface TableReads {
  /** Columns that identify the key (the trigger derives the key from them; never updated). */
  key: string[];
  /** Columns whose change must advance the key. */
  watched: string[];
  /** The trigger must fire on these row events too. */
  events: ("INSERT" | "DELETE")[];
}

/**
 * The read columns, by table. `devices` / `device_instances`: `DeviceAccess.usable`;
 * `conversations`: `scopedDevice` and `ancestryOf` (runtime/subagents/child.ts);
 * `component_org_switches`: `extensionSwitch` (extensions/enabled.ts) under `isOnInOrg`;
 * `extension_org_overrides`: `EffectiveConfigs.copyOf` under `isOnInOrg` (a secret-only save
 * also writes the row and rotates `cache_revision`). The deployment-level rest of `isOnInOrg`
 * advances the grant epoch (0234), the listing's permission counter.
 */
const READS = {
  conversations: {
    key: ["id", "org_id"],
    watched: [
      "account_id",
      "device_id",
      "parent_conversation_id",
      "deleted_at",
      "automation_id",
      "device_policy",
      "kind",
      "agent_id",
    ],
    events: ["DELETE"],
  },
  devices: {
    key: ["id", "org_id"],
    watched: ["owner_kind", "owner_account_id", "provider", "deleted_at"],
    events: ["DELETE"],
  },
  device_instances: {
    key: ["device_id", "org_id"],
    watched: ["provider"],
    events: ["INSERT", "DELETE"],
  },
  component_org_switches: {
    key: ["kind", "component_id", "org_id"],
    watched: ["enabled"],
    events: ["INSERT", "DELETE"],
  },
  extension_org_overrides: {
    key: ["plugin", "org_id"],
    watched: ["config", "cache_revision"],
    events: ["INSERT", "DELETE"],
  },
  device_loopback_grants: {
    key: ["conversation_id", "device_id", "service_id", "org_id"],
    watched: ["port", "expires_at", "revoked_at", "revoke_reason"],
    events: ["INSERT", "DELETE"],
  },
} satisfies Record<string, TableReads>;

interface Trigger {
  events: string;
  /** null: every column (a plain `UPDATE`). */
  updateOf: string[] | null;
  /** The watched-column arguments; empty: the whole row is compared. */
  args: string[];
}

function triggers(): Map<string, Trigger> {
  const out = new Map<string, Trigger>();
  const re =
    /CREATE TRIGGER device_listing_change\s+AFTER ([\s\S]+?) ON (\w+)\s+FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change\(([^)]*)\)/g;
  for (const m of migration.matchAll(re)) {
    const [, events = "", table = "", rawArgs = ""] = m;
    const of = /UPDATE OF ([\w\s,]+?)(?: OR |$)/.exec(events);
    const args = rawArgs
      .split(",")
      .map((a) => a.trim().replace(/^'|'$/g, ""))
      .slice(1);
    out.set(table, {
      events,
      updateOf: of
        ? (of[1] ?? "").split(",").map((c) => c.trim())
        : /\bUPDATE\b/.test(events)
          ? null
          : [],
      args,
    });
  }
  return out;
}

/** The columns the function derives `table`'s key from (its CASE branch). */
function keyColumns(table: string): string[] {
  const branch = new RegExp(`WHEN '${table}' THEN([\\s\\S]+?)(?=\\n\\s*WHEN '|\\n\\s*END;)`).exec(
    migration,
  );
  return [...(branch?.[1] ?? "").matchAll(/r ->> '(\w+)'/g)].map((m) => m[1] as string);
}

/** Tokens like `"e.provider"` or `"provider"` in a function body of `file`. */
function body(file: string, signature: string): string {
  const text = source(file);
  const start = text.indexOf(signature);
  expect(start, `${signature} in ${file}`).toBeGreaterThan(-1);
  const end = text.indexOf("\n  }\n", start);
  return text.slice(start, end);
}

describe("listing change triggers", () => {
  const found = triggers();

  it.each(Object.entries(READS))("cover every read column of %s", (table, reads) => {
    const t = found.get(table);
    expect(t, `a device_listing_change trigger on ${table}`).toBeDefined();
    if (!t) return;
    for (const event of reads.events) expect(t.events).toContain(event);
    for (const column of reads.watched) {
      if (t.updateOf !== null)
        expect(t.updateOf, `${table}.${column} in UPDATE OF`).toContain(column);
      if (t.args.length > 0) expect(t.args, `${table}.${column} watched`).toContain(column);
    }
    const derived = [...keyColumns(table), "org_id"];
    if (table === "component_org_switches") derived.push("kind");
    for (const column of reads.key)
      expect(derived, `${table}.${column} in the key`).toContain(column);
  });

  it("lists every column DeviceAccess.usable reads", () => {
    const text = body("devices/access.ts", "async usable(");
    const read = new Set([...text.matchAll(/"([ei])\.(\w+)/g)].map((m) => `${m[1]}.${m[2]}`));
    const covered = new Set([
      ...[...READS.devices.key, ...READS.devices.watched].map((c) => `e.${c}`),
      ...[...READS.device_instances.key, ...READS.device_instances.watched].map((c) => `i.${c}`),
      // the join's own key
      "i.device_id",
    ]);
    expect(read.size).toBeGreaterThan(0);
    for (const column of read) expect(covered, column).toContain(column);
  });

  it("lists every conversations column scopedDevice reads", () => {
    const text =
      body("device-access/device-access.service.ts", "private async scopedDevice(") +
      body("devices/conversation-policy.ts", "async function deviceRoot(");
    const read = new Set<string>();
    for (const m of text.matchAll(/\.select\(\[([^\]]*)\]\)|\.where\("(\w+)"/g)) {
      if (m[2]) read.add(m[2]);
      for (const c of (m[1] ?? "").matchAll(/"(\w+)"/g)) read.add(c[1] as string);
    }
    const ancestry = body("runtime/subagents/child.ts", "async function ancestryOf(");
    for (const m of ancestry.matchAll(/\.select\("(\w+)"\)|\.where\("(\w+)"/g))
      read.add((m[1] ?? m[2]) as string);
    const covered = [...READS.conversations.key, ...READS.conversations.watched];
    expect(read.size).toBeGreaterThan(0);
    for (const column of read) expect(covered, `conversations.${column}`).toContain(column);
  });

  it("lists the conversations column unattendedTree reads", () => {
    const text = body("device-access/device-access.service.ts", "private async unattendedTree(");
    const read = [...text.matchAll(/\.selectFrom\("conversations"\)\s*\.select\("(\w+)"\)/g)].map(
      (m) => m[1] as string,
    );
    expect(read).toEqual(["automation_id"]);
    for (const column of read)
      expect(READS.conversations.watched, `conversations.${column}`).toContain(column);
  });

  /**
   * Every awaited helper of the binding's reads, with what covers it. An unlisted helper may read
   * a table no trigger watches: it fails here until it is covered and listed.
   */
  const HELPERS: Record<string, [file: string, signature: string, calls: Record<string, string>]> =
    {
      usable: [
        "devices/access.ts",
        "async usable(",
        {
          "this.selection.isOnInOrg":
            "org rows: the provider kind; deployment config and catalog: the grant epoch; registry, replica status and extension state: rechecked in process before publishing",
        },
      ],
      scopedDevice: [
        "device-access/device-access.service.ts",
        "private async scopedDevice(",
        {
          isExtensionEnabled: "the grant epoch (0234)",
          deviceRoot: "the conversations trigger (tested above)",
          "this.access.usable": "the devices and device_instances triggers (tested above)",
        },
      ],
      deviceRoot: ["devices/conversation-policy.ts", "async function deviceRoot(", {}],
      ancestryOf: ["runtime/subagents/child.ts", "async function ancestryOf(", {}],
      loopbackListing: [
        "device-access/device-access.service.ts",
        "async loopbackListing(",
        {
          "this.loopbackKey": "scopedDevice (listed)",
          "this.unattendedTree": "listed",
          "this.loopback.liveForRoot": "the grant-rows kind",
        },
      ],
      loopbackKey: [
        "device-access/device-access.service.ts",
        "private async loopbackKey(",
        { "this.scopedDevice": "listed" },
      ],
      listingLive: [
        "device-access/device-access.service.ts",
        "async listingLive(",
        { "this.rootOf": "ancestryOf (listed)", "this.unattendedTree": "listed" },
      ],
      unattendedTree: [
        "device-access/device-access.service.ts",
        "private async unattendedTree(",
        {
          unattendedRunOf:
            "an automation run in the tree: rechecked live by every read, never in the history",
        },
      ],
    };

  it.each(Object.entries(HELPERS))("lists every awaited helper of %s", (_name, entry) => {
    const [file, signature, calls] = entry;
    const text = body(file, signature);
    const awaited = new Set(
      [...text.matchAll(/await\s+([\w.]+)\s*\(/g)].map((m) => m[1] as string),
    );
    expect([...awaited].sort()).toEqual(Object.keys(calls).sort());
  });
});
