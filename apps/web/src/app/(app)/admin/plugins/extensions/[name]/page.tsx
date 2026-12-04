import AdminDeploymentExtensionView from "./view";

/**
 * `/admin/plugins/extensions/[name]` (super admins): an extension without a single canonical
 * plugin (declared in the deployment's config, or shipped by several plugins) in the Plugins
 * family, with only its Extension tab; an extension with a canonical plugin goes on to that
 * plugin's Extension tab (the retired `/admin/extensions/<name>` redirects here). It reads nothing:
 * the layout prefetches the deployment's extensions and the extension's configuration on a first
 * load (`lib/query/routes.ts`); an unknown name is the not-found state in the shell.
 */
export default async function AdminDeploymentExtensionPage({
  params,
}: {
  params: Promise<{ name: string }>;
}) {
  const name = decodeURIComponent((await params).name);
  return <AdminDeploymentExtensionView name={name} />;
}
