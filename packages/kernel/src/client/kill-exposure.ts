import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";

const id = z.string().min(1);
const Minted = z.object({ id, accountId: id }).strict();

export const ExposureReport = z
  .object({
    affectedOrgIds: z.array(id),
    people: z.array(z.object({ accountId: id, evidence: z.enum(["loaded", "active"]) }).strict()),
    tokens: z.array(Minted),
    appSessions: z.array(Minted),
    shares: z.array(Minted.extend({ orgId: id })),
    auditEvents: z.array(Minted.extend({ orgId: id.nullable() })),
  })
  .strict();

export type BrowserKillExposure = z.infer<typeof ExposureReport>;

export function outsideExposureReport(): ApiError {
  return new ApiError(
    "extension.containment_outside_report",
    "The requested containment does not match the exposure report for this kill",
  );
}

/** Reads and locks the selected report in the transaction that will act on it. */
export async function readContainmentExposure(
  db: KernelSchemaDb,
  plugin: string,
  killId: string,
  reportId: string,
) {
  if (killId !== reportId) throw outsideExposureReport();
  const row = await db
    .selectFrom("extension_kill_exposures")
    .selectAll()
    .where("id", "=", reportId)
    .where("plugin", "=", plugin)
    .forShare()
    .executeTakeFirst();
  if (!row) throw outsideExposureReport();
  const report = ExposureReport.safeParse(row.report);
  if (!report.success) throw outsideExposureReport();
  return { ...row, report: report.data };
}
