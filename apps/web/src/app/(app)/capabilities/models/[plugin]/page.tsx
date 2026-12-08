import OrgModelProviderView from "./view";

export default async function Page({ params }: { params: Promise<{ plugin: string }> }) {
  const { plugin } = await params;
  return <OrgModelProviderView capability plugin={plugin} />;
}
