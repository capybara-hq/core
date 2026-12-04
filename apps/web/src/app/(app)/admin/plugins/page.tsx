import { parseExtensionTab } from "../../../../lib/extension-capabilities";
import AdminPluginsView from "./view";

/**
 * `/admin/plugins` (super admins, the Installed tab): the plugins, the deployment's extensions, the head's
 * counts, and the marketplaces and orgs that name their sources and scopes; `?tab=<capability>`
 * narrows the list to one capability (the retired `/admin/extensions?tab=` lands here filtered). It
 * reads nothing: the layout prefetches them on a first load (`lib/query/routes.ts`).
 */
export default async function AdminPluginsPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const raw = (await searchParams)?.tab;
  return <AdminPluginsView capability={parseExtensionTab(Array.isArray(raw) ? raw[0] : raw)} />;
}
