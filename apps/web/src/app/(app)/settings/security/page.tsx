import { NO_FILTERS, pagedUrlOf } from "../../../../lib/paged-url";
import SecuritySettingsView from "./view";

/** `/settings/security` (org admins): the address's page of the tool policies (`?page=&size=`). */
export default async function SecuritySettingsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <SecuritySettingsView initial={pagedUrlOf((await searchParams) ?? {}, NO_FILTERS)} />;
}
