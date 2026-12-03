import AdminAccounts from "./view";

/**
 * `/admin/accounts` (super admins): the accounts. It reads nothing: the layout prefetches the
 * first page on a first load (`lib/query/routes.ts`).
 */
export default async function AdminAccountsPage({
  searchParams,
}: {
  searchParams: Promise<{ eraseAccount?: string | string[]; erasure?: string | string[] }>;
}) {
  const params = await searchParams;
  return (
    <AdminAccounts
      eraseAccount={typeof params.eraseAccount === "string" ? params.eraseAccount : ""}
      receipt={typeof params.erasure === "string" ? params.erasure : ""}
    />
  );
}
