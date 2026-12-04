import { ADMIN_ORG_BLANK } from "../../../../lib/admin";
import { pagedUrlOf } from "../../../../lib/paged-url";
import AdminOrgs from "./view";

/**
 * `/admin/orgs` (super admins): the orgs at the address's page under its search
 * (`?page=&size=&q=`) and the deployment settings. It reads nothing: the layout prefetches them on
 * a first load (`lib/query/routes.ts`).
 */
export default async function AdminOrgsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <AdminOrgs initial={pagedUrlOf(await searchParams, ADMIN_ORG_BLANK)} />;
}
