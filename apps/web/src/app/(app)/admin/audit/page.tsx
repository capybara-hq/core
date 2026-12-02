import { PLATFORM_AUDIT_BLANK } from "../../../../lib/audit-filters";
import { pagedUrlOf } from "../../../../lib/paged-url";
import AdminAudit from "./view";

/**
 * `/admin/audit` (super admins): the platform's audit log (or an org's) at the address's page and
 * filters (`?page=&size=&asOf=&range=&from=&to=&actor=&action=&q=&orgId=`). It reads nothing: the
 * layout prefetches that page on a first load (`lib/query/routes.ts`).
 */
export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <AdminAudit initial={pagedUrlOf(await searchParams, PLATFORM_AUDIT_BLANK)} />;
}
