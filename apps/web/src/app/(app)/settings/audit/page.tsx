import { AUDIT_BLANK } from "../../../../lib/audit-filters";
import { pagedUrlOf } from "../../../../lib/paged-url";
import OrgAudit from "./view";

/**
 * `/settings/audit` (org admins): the org's audit log at the address's page and filters
 * (`?page=&size=&asOf=&range=&from=&to=&actor=&action=&q=`). It reads nothing: the layout
 * prefetches that page on a first load (`lib/query/routes.ts`).
 */
export default async function OrgAuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <OrgAudit initial={pagedUrlOf(await searchParams, AUDIT_BLANK)} />;
}
