import { NO_FILTERS, pagedUrlOf } from "../../../../lib/paged-url";
import AutomationSettingsView from "./view";

/**
 * `/settings/automations` (org admins): the automation settings and the address's page of every
 * task of the org (`?page=&size=`). It reads nothing: the layout prefetches them on a first load
 * (`lib/query/routes.ts`).
 */
export default async function AutomationSettingsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <AutomationSettingsView initial={pagedUrlOf((await searchParams) ?? {}, NO_FILTERS)} />;
}
