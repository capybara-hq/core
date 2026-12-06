import { parseAdminPluginTab, RETIRED_EXTENSION_TAB } from "../../../../../lib/plugin-surface";
import PluginDetailView from "./view";

/**
 * `/admin/plugins/[itemId]` (super admins): the plugin package, its tabs Components, Permissions,
 * Versions and Scope (`?tab=orgs` reads as Scope). An old `?tab=extension` link goes on to the
 * extension's own page. It reads nothing: the layout prefetches the plugin, the marketplaces that
 * name its sources, the catalog its dependencies are looked up in, the orgs of its scope and the
 * deployment's extensions on a first load (`lib/query/routes.ts`).
 */
export default async function AdminPluginPage({
  params,
  searchParams,
}: {
  params: Promise<{ itemId: string }>;
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const itemId = decodeURIComponent((await params).itemId);
  const raw = (await searchParams)?.tab;
  const tab = Array.isArray(raw) ? raw[0] : raw;
  return (
    <PluginDetailView
      itemId={itemId}
      tab={parseAdminPluginTab(tab)}
      retiredTab={tab === RETIRED_EXTENSION_TAB}
    />
  );
}
