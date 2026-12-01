import OrgModelProviderView from "./view";

export default async function OrgModelProviderPage({
  params,
}: {
  params: Promise<{ plugin: string }>;
}) {
  const { plugin } = await params;
  return <OrgModelProviderView plugin={plugin} />;
}
