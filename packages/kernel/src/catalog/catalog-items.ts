// The catalog's item and version helpers (no providers), shared by CatalogService and PluginImport:
// kept out of catalog.service.ts so plugin-import.ts never imports a module whose provider injects
// PluginImport (an ESM import cycle would run that class's decorators before PluginImport exists).
export {
  type CatalogListing,
  catalogObjectPrefix,
  inAuthorOrder,
  permissionsMismatch,
  putCatalogFiles,
  templateProblems,
} from "./catalog-items/storage.js";
export {
  assertMarketplaceSource,
  assertPluginNameOwner,
  type CatalogVersionWrite,
  gitIdentity,
  type ImportIdentity,
  markVersionApplied,
  precheckCatalogImport,
  recordedVersion,
  unappliedOwnVersion,
  versionUsable,
  writeCatalogVersion,
} from "./catalog-items/versions.js";
export {
  assertOrgsExist,
  componentCountsOf,
  countInstalls,
  type ItemConfirmations,
  type ItemScopeFacts,
  itemConfirmations,
  itemScopeFacts,
  itemView,
  type MarketplaceStatus,
  marketplaceLatest,
  ownerOnlyFacts,
} from "./catalog-items/views.js";
