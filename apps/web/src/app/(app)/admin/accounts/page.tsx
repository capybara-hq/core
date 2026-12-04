import { NO_FILTERS, pagedUrlOf } from "../../../../lib/paged-url";
import AdminAccounts from "./view";

/**
 * `/admin/accounts` (super admins): the accounts at the address's page (`?page=&size=`). It reads
 * nothing: the layout prefetches that page on a first load (`lib/query/routes.ts`).
 */
export default async function AdminAccountsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  return (
    <AdminAccounts
      initial={pagedUrlOf(params, NO_FILTERS)}
      eraseAccount={typeof params.eraseAccount === "string" ? params.eraseAccount : ""}
      receipt={typeof params.erasure === "string" ? params.erasure : ""}
    />
  );
}
