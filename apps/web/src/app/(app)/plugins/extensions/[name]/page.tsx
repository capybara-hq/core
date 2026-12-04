import DeploymentExtensionView from "./view";

/**
 * `/plugins/extensions/[name]` (org admins; a setup step, web-order spec §3.8): an extension
 * without a single canonical plugin (declared in the startup configuration, or shipped by several
 * plugins) on the org's Plugins surface, with only its Extension tab. It reads nothing: the layout
 * prefetches the org's extensions on a first load (`lib/query/routes.ts`); an extension the org
 * does not see is the not-found state in the shell.
 */
export default async function DeploymentExtensionPage({
  params,
}: {
  params: Promise<{ name: string }>;
}) {
  const name = decodeURIComponent((await params).name);
  return <DeploymentExtensionView name={name} />;
}
