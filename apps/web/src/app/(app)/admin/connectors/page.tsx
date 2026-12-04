import { ADMIN_CONNECTOR_BLANK } from "../../../../lib/admin-items";
import { pagedUrlOf } from "../../../../lib/paged-url";
import AdminConnectorsView from "./view";

/**
 * `/admin/connectors` (super admins): every org's connectors at the address's page under its
 * filters (`?page=&size=&orgId=&status=&q=`). It reads nothing: the layout prefetches that page and
 * the orgs on a first load (`lib/query/routes.ts`); each filter is its own cache entry.
 */
export default async function AdminConnectorsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <AdminConnectorsView initial={pagedUrlOf(await searchParams, ADMIN_CONNECTOR_BLANK)} />;
}
