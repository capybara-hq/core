import DeploymentExtensionView from "./view";

/**
 * `/plugins/extensions/[name]` (org admins manage it, members read it; a setup step, web-order
 * spec §3.8): the page of an extension on the org's Plugins surface, whatever plugin ships it (or
 * none: declared in the startup configuration, or shipped by several plugins). It reads nothing:
 * the layout prefetches the org's extensions on a first load (`lib/query/routes.ts`); an extension
 * the org does not see is the not-found state in the shell.
 */
export default async function DeploymentExtensionPage({
  params,
}: {
  params: Promise<{ name: string }>;
}) {
  const name = decodeURIComponent((await params).name);
  return <DeploymentExtensionView name={name} />;
}
