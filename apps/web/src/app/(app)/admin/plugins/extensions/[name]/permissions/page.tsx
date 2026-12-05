import ExtensionPermissionConfirmView from "./view";

export default async function ExtensionPermissionConfirmPage({
  params,
}: {
  params: Promise<{ name: string }>;
}) {
  return <ExtensionPermissionConfirmView name={decodeURIComponent((await params).name)} />;
}
