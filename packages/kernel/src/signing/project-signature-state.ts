import {
  parseSignedApproval,
  SandboxScopeDeniedError,
  type SignedApproval,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

export type ProjectSignatureState = "missing" | "pending" | "applied" | "failed";

export async function projectSignatureState(
  db: KernelSchemaDb,
  input: {
    orgId: string;
    deviceId: string;
    path: string;
    signature: unknown;
    epoch?: string | undefined;
  },
  now = Date.now(),
): Promise<ProjectSignatureState> {
  if (input.signature == null) return "missing";
  let approval: SignedApproval;
  try {
    approval = parseSignedApproval(input.signature);
  } catch {
    return "failed";
  }
  const s = approval.statement;
  if (
    s.kind !== "directory" ||
    s.lifetime !== "device" ||
    s.subject !== input.path ||
    s.keysEpoch !== input.epoch ||
    s.orgId !== input.orgId ||
    s.deviceId !== input.deviceId
  )
    return "failed";
  const row = await db
    .selectFrom("device_signed_ops")
    .select(["acked_at", "failed_reason"])
    .where("org_id", "=", input.orgId)
    .where("device_id", "=", input.deviceId)
    .where("kind", "=", "record")
    .where(sql<boolean>`payload->'approval' = ${JSON.stringify(approval)}::jsonb`)
    .orderBy("seq", "desc")
    .executeTakeFirst();
  if (row?.acked_at != null) return "applied";
  if (!row || row.failed_reason !== null || s.expiresAt <= now) return "failed";
  return "pending";
}

export const PROJECT_SIGNATURE_TEXT = "This project needs your signature; allow it from Capybara";
export const PROJECT_SIGNATURE_PENDING_TEXT =
  "This project is waiting for the computer to apply its signed approval. Retry the write after the computer acknowledges it.";

export interface ProjectWriteAuthority {
  name: string;
  path: string;
  state: ProjectSignatureState;
}

export class ProjectWriteRefusal extends SandboxScopeDeniedError {
  constructor(readonly project: ProjectWriteAuthority) {
    super(project.state === "pending" ? PROJECT_SIGNATURE_PENDING_TEXT : PROJECT_SIGNATURE_TEXT);
  }
  asToolError(): ToolError {
    return new ToolError(this.message);
  }
}
