import { ADMIN_AGENT_BLANK } from "../../../../lib/admin-items";
import { pagedUrlOf } from "../../../../lib/paged-url";
import AdminAgentsView from "./view";

/**
 * `/admin/agents` (super admins): every org's agents at the address's page under its filters
 * (`?page=&size=&orgId=&q=`). It reads nothing: the layout prefetches that page and the orgs on a
 * first load (`lib/query/routes.ts`); each filter is its own cache entry.
 */
export default async function AdminAgentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <AdminAgentsView initial={pagedUrlOf(await searchParams, ADMIN_AGENT_BLANK)} />;
}
