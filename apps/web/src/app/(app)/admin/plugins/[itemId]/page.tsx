import { parseAdminPluginTab } from "../../../../../lib/plugin-surface";
import PluginDetailView from "./view";

/**
 * `/admin/plugins/[itemId]` (super admins): the plugin, its tabs Components, Extension
 * (`?tab=extension`, when it is its extension's one canonical plugin), Organizations and Versions.
 * It reads nothing: the layout prefetches the plugin, the marketplaces that name its sources, the
 * catalog its dependencies are looked up in, the orgs of its scope and the deployment's extensions
 * (with the extension's configuration for `?tab=extension`) on a first load (`lib/query/routes.ts`).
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
  return (
    <PluginDetailView
      itemId={itemId}
      tab={parseAdminPluginTab(Array.isArray(raw) ? raw[0] : raw)}
    />
  );
}
