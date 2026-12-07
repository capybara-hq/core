import { parseModelsTab } from "../../../../lib/models";
import PlatformHubView from "./view";

export default async function CapabilityHubPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const { tab } = await searchParams;
  return <PlatformHubView tab={parseModelsTab(Array.isArray(tab) ? tab[0] : tab)} />;
}
