import AdminDeploymentExtensionView from "./view";

/**
 * `/admin/plugins/extensions/[name]` (super admins): the page of an extension in the Plugins
 * family, whatever plugin ships it (or none: declared in the startup config, or shipped by
 * several plugins); the retired `/admin/extensions/<name>` redirects here. It reads nothing:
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
