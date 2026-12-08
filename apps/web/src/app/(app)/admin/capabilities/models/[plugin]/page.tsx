import AdminModelProviderView from "./view";

export default async function PlatformModelProviderPage({
  params,
}: {
  params: Promise<{ plugin: string }>;
}) {
  const { plugin } = await params;
  return <AdminModelProviderView plugin={plugin} />;
}
