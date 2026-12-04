import PluginsView from "./view";

/**
 * `/plugins` (org admins; a setup step, web-order spec §3.8): the org's one Plugins surface. It
 * reads nothing: the layout prefetches the catalog, the extensions and the marketplace entries on
 * a first load (`lib/query/routes.ts`), and the view reads them from the cache. The retired
 * `/extensions` redirects here permanently (`next.config.mjs`).
 */
export default async function PluginsPage({
  searchParams,
}: {
  searchParams?: Promise<{ staging?: string | string[] }>;
} = {}) {
  const staging = (await searchParams)?.staging;
  // `?staging=<id>`: an upload staged by the Platform tool; its review opens
  const id = typeof staging === "string" && staging !== "" ? staging : null;
  // keyed by the staged upload: client navigation to another `?staging=` reopens the dialog
  return <PluginsView key={id ?? ""} staging={id} />;
}
