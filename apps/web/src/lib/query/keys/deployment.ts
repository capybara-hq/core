/** Deployment-scoped (platform and public) query keys. */
export function deploymentKeys() {
  const all = ["deployment"] as const;
  const extensionUsageWindow = (orgId: string, to: string): readonly unknown[] => [
    ...all,
    "extensionUsage",
    orgId,
    to,
  ];
  return {
    all: all as readonly unknown[],
    /** The platform's public description (`GET /api/v1/meta`: its name and icons). */
    platformMeta: (): readonly unknown[] => [...all, "platformMeta"],
    /** The uploaded platform icons (the app icon section of `/admin/settings`, super admins). */
    platformIcons: (): readonly unknown[] => [...all, "platformIcons"],
    /** The sign-in sources the login page offers. */
    authSources: (): readonly unknown[] => [...all, "authSources"],
    /** The platform's login methods with their settings (super admins, `/admin/*`). */
    loginSources: (): readonly unknown[] => [...all, "loginSources"],
    /** Whether the deployment still needs its first admin (`GET /setup`). */
    setupStatus: (): readonly unknown[] => [...all, "setupStatus"],
    /** An invitation's public preview, by its token (no session needed). */
    invitation: (token: string): readonly unknown[] => [...all, "invitation", token],
    /**
     * An IM identity binding waiting for confirmation, by its token. The visitor must be signed in
     * to read it, but its answer is the IM identity, the same whoever asks; a sign-in or sign-out
     * drops the whole cache anyway.
     */
    pendingBinding: (token: string): readonly unknown[] => [...all, "pendingBinding", token],
    /**
     * A pending link of a third-party sign-in (`/login/link`), by its ticket: read only in the
     * browser (it needs the `cap_sso` cookie, whose path is the kernel's SSO routes).
     */
    ssoLink: (ticket: string): readonly unknown[] => [...all, "ssoLink", ticket],
    /**
     * The machine waiting behind a device user code (`/devices/link`). Like a binding it needs a
     * session to read but answers the same whoever asks; a sign-in or sign-out drops the cache.
     */
    pendingDevice: (userCode: string): readonly unknown[] => [...all, "pendingDevice", userCode],
    /**
     * The dial-in providers a pending device code may choose in an org, each with the person's
     * own devices of that provider (`/devices/link`).
     */
    deviceProviders: (orgId: string, userCode: string): readonly unknown[] => [
      ...all,
      "deviceProviders",
      orgId,
      userCode,
    ],
    /** Every plugin's platform client set (an invalidation prefix: the kill switch). */
    clientExtensionsAll: (): readonly unknown[] => [...all, "clientExtensions"],
    /** One plugin's platform client set (its `/admin/p/<plugin>/<id>` page, §9.6). */
    clientExtensions: (plugin: string): readonly unknown[] => [...all, "clientExtensions", plugin],
    /**
     * A template's setup guide as the super admin sees it (no org, no target), per template
     * shown and language.
     */
    adminSetupGuide: (
      itemId: string,
      guideId: string,
      version: string,
      templateId: string,
      locale: string,
    ): readonly unknown[] => [
      ...all,
      "adminSetupGuide",
      itemId,
      guideId,
      version,
      templateId,
      locale,
    ],
    /** An extension's platform setup guides (`extension-deployment`), per language. */
    deploymentGuides: (plugin: string, locale: string): readonly unknown[] => [
      ...all,
      "deploymentGuides",
      plugin,
      locale,
    ],
    /** Every platform guide's check states of an extension (an invalidation prefix). */
    deploymentChecksOf: (plugin: string): readonly unknown[] => [
      ...all,
      "deploymentChecks",
      plugin,
    ],
    /** The cached check states of an extension's platform setup guide. */
    deploymentChecks: (plugin: string, guideId: string): readonly unknown[] => [
      ...all,
      "deploymentChecks",
      plugin,
      guideId,
    ],
    /** The admin overview's numbers (also the prefix of its attention lists). */
    adminOverview: (): readonly unknown[] => [...all, "adminOverview"],
    /**
     * The admin overview's attention lists: under `adminOverview`, so whatever invalidates the
     * numbers (an extension or plugin change) reads the lists again too.
     */
    adminAttention: (): readonly unknown[] => [...all, "adminOverview", "attention"],
    /** A page of the dead outbox rows (under `adminOverview`, read again with the numbers). */
    adminOutboxDead: (after?: string): readonly unknown[] => [
      ...all,
      "adminOverview",
      "outboxDead",
      after,
    ],
    e2bTemplate: (): readonly unknown[] => [...all, "extension", "device-e2b", "template"],
    browserKills: (plugin: string): readonly unknown[] => [...all, "browserKills", plugin],
    browserKill: (plugin: string, id: string): readonly unknown[] => [
      ...all,
      "browserKills",
      plugin,
      id,
    ],
    permissionInventory: (): readonly unknown[] => [...all, "permissionInventory"],
    /** The admin overview's health status (polled while the page shows). */
    adminIsolation: (): readonly unknown[] => [...all, "adminIsolation"],
    adminHealth: (): readonly unknown[] => [...all, "adminHealth"],
    extensionUsageWindow,
    extensionUsage: (orgId: string, to: string, page: number, size: number): readonly unknown[] => [
      ...extensionUsageWindow(orgId, to),
      page,
      size,
    ],
    /** The admin overview's usage in the reader's zone (the days are calendar days in it). */
    adminUsage: (tz: string): readonly unknown[] => [...all, "adminUsage", tz],
    adminUsageCounters: (orgId: string, tz: string): readonly unknown[] => [
      ...all,
      "adminUsageCounters",
      orgId,
      tz,
    ],
    /** Every page of the platform audit log (an invalidation prefix). */
    orphanCandidates: (page: number): readonly unknown[] => [...all, "orphanCandidates", page],
    platformAuditAll: (): readonly unknown[] => [...all, "platformAudit"],
    /** A page of the platform audit log: its number, size, snapshot and filters (`orgId` too). */
    platformAudit: (args: object): readonly unknown[] => [...all, "platformAudit", "page", args],
    /** Who acted in the platform's log (`orgId` "") or an org's (the Actor filter's options). */
    platformAuditActors: (orgId: string): readonly unknown[] => [
      ...all,
      "platformAudit",
      "actors",
      orgId,
    ],
    /** The super admin's inbox (its items). */
    adminInbox: (): readonly unknown[] => [...all, "adminInbox"],
    /** How many items wait in the super admin's inbox (the admin sidebar's count). */
    adminInboxCount: (): readonly unknown[] => [...all, "adminInboxCount"],
    /** Every page of the accounts list (an invalidation prefix). */
    accountErasure: (id: string): readonly unknown[] => [...all, "accountErasure", id],
    erasureRequest: (id: string): readonly unknown[] => [...all, "erasureRequest", id],
    adminAccountsAll: (): readonly unknown[] => [...all, "adminAccounts"],
    /** A page of the accounts list: its number and size. */
    adminAccounts: (args: object): readonly unknown[] => [...all, "adminAccounts", "page", args],
    /** The org directory (a prefix of every page of the orgs table). */
    adminOrgs: (): readonly unknown[] => [...all, "adminOrgs"],
    /** A page of the orgs table: its number, size and search. */
    adminOrgsPage: (args: object): readonly unknown[] => [...all, "adminOrgs", "page", args],
    /** One org's internal endpoints, as the super admin manages them. */
    adminOrgNetworkAllowances: (orgId: string): readonly unknown[] => [
      ...all,
      "adminOrgNetworkAllowances",
      orgId,
    ],
    /** The members of one org (the admin agent owner transfer). */
    adminOrgMembers: (orgId: string): readonly unknown[] => [...all, "adminOrgMembers", orgId],
    /** Every page of every org's agents under every filter (an invalidation prefix). */
    adminAgentsAll: (): readonly unknown[] => [...all, "adminAgents"],
    /** A page of every org's agents: its number, size and filters. */
    adminAgents: (args: object): readonly unknown[] => [...all, "adminAgents", "page", args],
    /** One agent of any org (the super admin's read-only detail). */
    adminAgent: (agentId: string): readonly unknown[] => [...all, "adminAgent", agentId],
    /** Every page of every org's connectors under every filter (an invalidation prefix). */
    adminConnectorsAll: (): readonly unknown[] => [...all, "adminConnectors"],
    /** A page of every org's connectors: its number, size and filters. */
    adminConnectors: (args: object): readonly unknown[] => [
      ...all,
      "adminConnectors",
      "page",
      args,
    ],
    /** One connector of any org (the super admin's read-only detail). */
    adminConnector: (connectorId: string): readonly unknown[] => [
      ...all,
      "adminConnector",
      connectorId,
    ],
    /** The deployment settings. */
    settings: (): readonly unknown[] => [...all, "settings"],
    /** The platform default theme (public: the pages before sign-in). */
    platformTheme: (): readonly unknown[] => [...all, "platformTheme"],
    /** The providers with their models and the price table. */
    adminModels: (): readonly unknown[] => [...all, "adminModels"],
    /** Stored and effective default providers for platform-selected extension points. */
    platformPointDefaults: (): readonly unknown[] => [...all, "capabilityProviders", "defaults"],
    /** Registration of the selected object store on the answering replica. */
    storageStatus: (): readonly unknown[] => [...all, "capabilityProviders", "storageStatus"],
    /** The purposes' deployment defaults. */
    adminPurposes: (): readonly unknown[] => [...all, "adminPurposes"],
    /** The deployment's extensions (with the drain time limit). */
    extensions: (): readonly unknown[] => [...all, "extensions"],
    /** Provider availability reads for this scope. */
    capabilityProviders: (point?: string): readonly unknown[] =>
      point === undefined
        ? [...all, "capabilityProviders"]
        : [...all, "capabilityProviders", point],
    /** What blocks "uninstall and delete data" of one extension (under the extensions prefix). */
    extensionDeleteData: (name: string): readonly unknown[] => [
      ...all,
      "extensions",
      "delete-data",
      name,
    ],
    extensionOrgCounts: (names: string[]): readonly unknown[] => [
      ...all,
      "extensions",
      "org-counts",
      names,
    ],
    /** The platform's UI contributions (`platform.page`; the admin console's extension pages). */
    uiContributions: (): readonly unknown[] => [...all, "uiContributions"],
    /** The platform default UI arrangement listing. */
    uiArrangement: (): readonly unknown[] => [...all, "uiArrangement"],
    /** Platform page views: all of them, or one contribution's (prefixes). */
    uiViews: (plugin?: string, contribution?: string): readonly unknown[] => [
      ...all,
      "uiView",
      ...(plugin === undefined ? [] : [plugin]),
      ...(contribution === undefined ? [] : [contribution]),
    ],
    /** One platform page view (`rest`: locale, item, card). */
    uiView: (plugin: string, contribution: string, rest: string): readonly unknown[] => [
      ...all,
      "uiView",
      plugin,
      contribution,
      rest,
    ],
    /** Platform page component queries: all of one contribution, or one query name (prefixes). */
    pluginQueries: (plugin: string, contribution: string, query?: string): readonly unknown[] => [
      ...all,
      "plugin-query",
      plugin,
      contribution,
      ...(query === undefined ? [] : [query]),
    ],
    /** One platform page component query read (`params` and `rest`: JSON of params and locale). */
    pluginQuery: (
      plugin: string,
      contribution: string,
      query: string,
      params: string,
      rest: string,
    ): readonly unknown[] => [...all, "plugin-query", plugin, contribution, query, params, rest],
    /** One extension (the detail page's poll while it converges). */
    extension: (name: string): readonly unknown[] => [...all, "extension", name],
    extensionPermissionReview: (name: string, scopeKey = ""): readonly unknown[] => [
      ...all,
      "extension",
      name,
      "permissionReview",
      ...(scopeKey ? [scopeKey] : []),
    ],
    /** Every extension's deployment config (an invalidation prefix). */
    extensionConfigsAll: (): readonly unknown[] => [...all, "extensionConfig"],
    /** One extension's deployment config. */
    extensionConfig: (name: string): readonly unknown[] => [...all, "extensionConfig", name],
    /** The orgs holding a copy of one extension's overridable config. */
    extensionOrgOverrides: (name: string): readonly unknown[] => [
      ...all,
      "extensionOrgOverrides",
      name,
    ],
    /** One extension's channel connections across orgs. */
    channelSummary: (name: string): readonly unknown[] => [...all, "channelSummary", name],
    /** Every org's directory sync state of one extension. */
    directoryOrgs: (name: string): readonly unknown[] => [...all, "directoryOrgs", name],
    /** The catalog's items. */
    catalog: (): readonly unknown[] => [...all, "catalog"],
    /** Every catalog item read (an invalidation prefix). */
    catalogItemsAll: (): readonly unknown[] => [...all, "catalogItem"],
    /** One catalog item with its versions. */
    catalogItem: (itemId: string): readonly unknown[] => [...all, "catalogItem", itemId],
    /** A staged plugin import's review. */
    catalogPermissionReview: (itemId: string): readonly unknown[] => [
      ...all,
      "catalogItem",
      itemId,
      "permissionReview",
    ],
    stagedImport: (stagingId: string, target?: object): readonly unknown[] => [
      ...all,
      "stagedImport",
      stagingId,
      ...(target === undefined ? [] : [target]),
    ],
    /** The platform update a staged new version of an installed plugin applies. */
    stagedUpdatePreview: (stagingId: string): readonly unknown[] => [
      ...all,
      "stagedUpdatePreview",
      stagingId,
    ],
    /** The plugins waiting for a permission confirmation (pending). */
    catalogPending: (): readonly unknown[] => [...all, "catalogPending"],
    /** The pending catalog requests at the deployment stage. */
    catalogRequests: (): readonly unknown[] => [...all, "catalogRequests"],
    /** The marketplaces (with the offline flag). */
    marketplaces: (): readonly unknown[] => [...all, "marketplaces"],
    /** Every platform component read (lists and versions; an invalidation prefix). */
    componentsAll: (): readonly unknown[] => [...all, "components"],
    /** The platform components of one kind (`skill` / `connector_template` / `agent_template`). */
    components: (kind: string): readonly unknown[] => [...all, "components", kind],
    /** One platform component's versions. */
    componentVersions: (kind: string, id: string): readonly unknown[] => [
      ...all,
      "components",
      kind,
      id,
      "versions",
    ],
    /** Every entries read (an invalidation prefix). */
    marketplaceEntriesAll: (): readonly unknown[] => [...all, "marketplaceEntries"],
    /** The marketplace entries of one source (`""`: all) and search (`""`: none). */
    marketplaceEntries: (sourceId: string, q: string): readonly unknown[] => [
      ...all,
      "marketplaceEntries",
      sourceId,
      q,
    ],
  };
}
