import { readUsage, type UsageFilters } from "../extension-usage";
import type { PagedArgs } from "../paged-url";
import { defineQuery } from "./define";
import { keys } from "./keys";

export const extensionUsageQuery = (args: PagedArgs<UsageFilters>) =>
  defineQuery({
    key: keys
      .deployment()
      .extensionUsage(args.filters.orgId, args.filters.to, args.page, args.size),
    fn: ({ signal }) => readUsage(args, signal),
    freshness: "live",
  });
