import { parseOrgMarketplaceTab } from "../../../lib/org-capability-tabs";
import MarketplaceView from "./view";

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
}) {
  return <MarketplaceView initial={parseOrgMarketplaceTab((await searchParams)?.tab)} />;
}
