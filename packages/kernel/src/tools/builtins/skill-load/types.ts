import type { ObjectStore } from "@capybara-hq/plugin-sdk";
import type { EventLog } from "../../../conversations/event-log.js";
import type { KernelSchemaDb, SkillManifest } from "../../../db/kernel-schema.js";
import type { CatalogSkill } from "../../../runtime/context/skills.js";
import type { SandboxToolDeps } from "../sandbox/common.js";

/** Dependencies: sandbox tool deps plus the database for skill rows and the event log for snapshots. */
export interface SkillLoadDeps extends SandboxToolDeps {
  db: KernelSchemaDb;
  eventLog: Pick<EventLog, "append" | "latestOfType" | "latestFileState" | "readDeliveryScope">;
}

/** A skill version's record in its marker file. */
export interface MarkerEntry {
  digest: string;
  files: string[];
}

/** The loaded skill version for this invocation. */
export interface LoadedVersion {
  entry: CatalogSkill;
  manifest: SkillManifest;
  /** `skillDigest` of the manifest's files: names the version's directory and marker. */
  digest: string;
  /** The version's source (the marker's `prefix`); `platform:<prefix>` for a platform version. */
  prefix: string;
  /** The key prefix of the files in {@link LoadedVersion.store}. */
  keyPrefix: string;
  store: ObjectStore;
  /** Already-verified SKILL.md bytes (avoid reading them twice when copying). */
  entryBytes: Uint8Array;
}
