import { RETIRED_EXTENSION_TAB } from "../../../../lib/plugin-surface";
import PluginItemView from "./view";

/**
 * `/plugins/[itemId]` (org admins; a setup step, web-order spec §3.8): a plugin package of the
 * org's Plugins surface. An old `?tab=extension` link goes on to the extension's own page. It reads
 * nothing: the layout prefetches the item, its components, the installs and the extensions on a
 * first load (`lib/query/routes.ts`); a missing one is the not-found state in the shell.
 */
export default async function PluginItemPage({
  params,
  searchParams,
}: {
  params: Promise<{ itemId: string }>;
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  const { itemId } = await params;
  const raw = (await searchParams)?.tab;
  const tab = Array.isArray(raw) ? raw[0] : raw;
  return <PluginItemView itemId={itemId} retiredTab={tab === RETIRED_EXTENSION_TAB} />;
}
