import { platformMarketplaceFilters } from "../../../../../lib/platform-capability-sections";
import Catalog from "./view";

/**
 * `/admin/plugins/market` (super admins): the entries for the initial `?sourceId=&q=` and
 * the marketplaces that become the source tabs. It reads nothing: the layout prefetches both on a
 * first load (`lib/query/routes.ts`). Typing in the search and switching the source read in the
 * browser, each source and search its own cache entry.
 */
export default async function MarketplaceEntriesPage({
  searchParams,
}: {
  searchParams: Promise<{ sourceId?: string | string[]; q?: string | string[] }>;
}) {
  return <Catalog {...platformMarketplaceFilters(await searchParams)} />;
}
