import { parseModelsTab } from "../../../../lib/models";
import { firstPlatformParam } from "../../../../lib/platform-capability-sections";
import PlatformHubView from "./models/view";

export default async function CapabilityHubPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const tab = firstPlatformParam(await searchParams, "tab");
  return <PlatformHubView tab={parseModelsTab(tab)} />;
}
