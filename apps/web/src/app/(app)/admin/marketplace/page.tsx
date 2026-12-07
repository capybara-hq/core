import { platformMarketplaceFilters } from "../../../../lib/platform-capability-sections";
import Catalog from "./view";

export default async function PlatformMarketplacePage({
  searchParams,
}: {
  searchParams: Promise<{ sourceId?: string | string[]; q?: string | string[] }>;
}) {
  return <Catalog {...platformMarketplaceFilters(await searchParams)} />;
}
