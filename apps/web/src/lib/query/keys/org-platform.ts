type OrgPrefix = readonly ["org", string];

/** Org extensions, catalog, settings, members, models, connectors, inbox, and UI keys. */
export function orgPlatformKeys(all: OrgPrefix) {
  return {
    /** The org's extensions (installed plugins with an extension, enabled or not). */
    orgExtensions: (): readonly unknown[] => [...all, "orgExtensions"],
    /** Provider availability reads for this scope. */
    capabilityProviders: (point?: string): readonly unknown[] =>
      point === undefined
        ? [...all, "capabilityProviders"]
        : [...all, "capabilityProviders", point],
    /** One extension's two-level config in the org: following or a copy, per-field levels. */
    orgExtensionOverrides: (name: string): readonly unknown[] => [
      ...all,
      "orgExtensionOverrides",
      name,
    ],
    /** The org's directory sync state of one extension. */
    directoryState: (name?: string): readonly unknown[] =>
      name === undefined ? [...all, "directoryState"] : [...all, "directoryState", name],
    /** The org's `org-default` extension points: candidates, stored and effective default. */
    extensionPointDefaults: (): readonly unknown[] => [...all, "extensionPointDefaults"],
    /** Whether each `org-default` point has a provider for the org now (the web tools). */
    extensionPointsAvailable: (): readonly unknown[] => [...all, "extensionPointsAvailable"],
    /** The tools of the extensions enabled in the org (the agent form's extension tools). */
    extensionTools: (): readonly unknown[] => [...all, "extensionTools"],
    /** The catalog from the org's view (the items it may install). */
    catalog: (): readonly unknown[] => [...all, "catalog"],
    /** Every catalog item read (an invalidation prefix). */
    catalogItemsAll: (): readonly unknown[] => [...all, "catalogItem"],
    /** One catalog item from the org's view (its latest version's components). */
    catalogItem: (itemId: string): readonly unknown[] => [...all, "catalogItem", itemId],
    /** One of the org's staged plugin uploads (its review). */
    catalogUpload: (stagingId: string): readonly unknown[] => [...all, "catalogUpload", stagingId],
    /** The marketplace entries an org admin browses (source `""`: all; search `""`: none). */
    marketplaceEntries: (sourceId: string, q: string): readonly unknown[] => [
      ...all,
      "marketplaceEntries",
      sourceId,
      q,
    ],
    /** The plugins installed in the org. */
    pluginInstalls: (): readonly unknown[] => [...all, "pluginInstalls"],
    /** Every read of the platform components offered to the org (an invalidation prefix). */
    componentsAll: (): readonly unknown[] => [...all, "components"],
    /** The components offered to the org (`""`: every kind / every plugin). */
    components: (kind: string, itemId: string): readonly unknown[] => [
      ...all,
      "components",
      kind,
      itemId,
    ],
    /** My standing tool grants in the org. */
    toolGrants: (): readonly unknown[] => [...all, "toolGrants"],
    /** My inbox (its items). */
    inbox: (): readonly unknown[] => [...all, "inbox"],
    inboxCount: (): readonly unknown[] => [...all, "inboxCount"],
    /** One skill change with its files and the skill's current version (the inbox's detail). */
    skillChange: (changeId: string): readonly unknown[] => [...all, "skillChange", changeId],
    /** What creating an agent from a template carries over (the create-from-template dialog's preview). */
    templatePreview: (templateId: string): readonly unknown[] => [
      ...all,
      "templatePreview",
      templateId,
    ],
    /** An agent's latest connector setup request (its needs-setup notice). */
    setupRequest: (agentId: string): readonly unknown[] => [...all, "setupRequest", agentId],
    extensionPages: (): readonly unknown[] => [...all, "extensionPages"],
    /** The org's client extensions for the viewer (the shell read, client extensions §9.2). */
    clientExtensions: (): readonly unknown[] => [...all, "clientExtensions"],
    /** The org's member directory (a prefix of every page of the members table). */
    members: (): readonly unknown[] => [...all, "members"],
    /** A page of the members table: its number, size and search. */
    membersPage: (args: object): readonly unknown[] => [...all, "members", "page", args],
    /** The org's settings (with the deployment's defaults and the sandbox limits). */
    orgSecurity: (): readonly unknown[] => [...all, "orgSecurity"],
    /** The security settings with one page of the tool policies. */
    orgSecurityPage: (args: object): readonly unknown[] => [...all, "orgSecurity", "page", args],
    /** Under orgSettings so a policy or pricing change also refreshes every member budget. */
    memberBudget: (accountId: string): readonly unknown[] => [
      ...all,
      "orgSettings",
      "memberBudget",
      accountId,
    ],
    deletionPreview: (): readonly unknown[] => [...all, "deletionPreview"],
    orgSettings: (): readonly unknown[] => [...all, "orgSettings"],
    /** The internal endpoints a super admin allowed the org's extension requests (org admins read). */
    networkAllowances: (): readonly unknown[] => [...all, "networkAllowances"],
    /** The themes on in the org, the viewer's resolved theme and the org's theme setting. */
    themes: (): readonly unknown[] => [...all, "themes"],
    /** The org's invitations (admins). */
    invitations: (): readonly unknown[] => [...all, "invitations"],
    /** A page of the invitations table. */
    invitationsPage: (args: object): readonly unknown[] => [...all, "invitations", "page", args],
    /** The org's model purposes and what each maps to. */
    orgPurposes: (): readonly unknown[] => [...all, "orgPurposes"],
    /** Whether each model purpose has a usable model (readable by every member). */
    purposeAvailability: (): readonly unknown[] => [...all, "purposeAvailability"],
    /** The org's file previewers (which extension previews which files). */
    orgFilePreviewers: (): readonly unknown[] => [...all, "orgFilePreviewers"],
    /** The org's service tokens. */
    serviceTokens: (): readonly unknown[] => [...all, "serviceTokens"],
    /** Every read of the org's audit log, its pages and its actors (an invalidation prefix). */
    orgAuditAll: (): readonly unknown[] => [...all, "orgAudit"],
    /** A page of the org's audit log: its number, size, snapshot and filters. */
    orgAudit: (args: object): readonly unknown[] => [...all, "orgAudit", "page", args],
    /** Who acted in the org's audit log (the Actor filter's options). */
    orgAuditActors: (): readonly unknown[] => [...all, "orgAudit", "actors"],
    /** The org's enabled models (by provider), of one kind (`all`: every kind). */
    models: (kind?: string): readonly unknown[] =>
      kind === undefined ? [...all, "models"] : [...all, "models", kind],
    /** The org's model catalog: every provider with its models and the org's own switches. */
    modelsCatalog: (): readonly unknown[] => [...all, "modelsCatalog"],
    /** The org's connectors. */
    connectors: (): readonly unknown[] => [...all, "connectors"],
    /** The connector kinds whose extension is enabled in the org (the install wizard). */
    connectorKinds: (): readonly unknown[] => [...all, "connectorKinds"],
    /** One connector's detail. */
    connector: (connectorId: string): readonly unknown[] => [...all, "connector", connectorId],
    /** The viewer's own tool policies for their connection of one connector (its Permissions tab). */
    connectorMyPolicies: (connectorId: string): readonly unknown[] => [
      ...all,
      "connectorMyPolicies",
      connectorId,
    ],
    /** The connectors' prompts (the `/` menu). */
    connectorPrompts: (): readonly unknown[] => [...all, "connectorItems", "prompts"],
    /**
     * One connector's resources (the `@` menu's second level), one entry per search text, all
     * under the connector's prefix.
     */
    connectorResources: (connectorId: string, query?: string): readonly unknown[] =>
      query === undefined
        ? [...all, "connectorItems", "resources", connectorId]
        : [...all, "connectorItems", "resources", connectorId, query],
    /** Connector changes refresh all menus. Omit the agent to invalidate only menu choices. */
    mentionableConnectors: (agentId?: string): readonly unknown[] =>
      agentId === undefined
        ? [...all, "connectors", "mentionableConnectors"]
        : [...all, "connectors", "mentionableConnectors", agentId],
    /** The extensions' UI contributions (enabled and loaded). */
    contributions: (): readonly unknown[] => [...all, "contributions"],
    /** The org's UI arrangement listing (every arrangeable slot, with the hidden ones). */
    uiArrangement: (): readonly unknown[] => [...all, "uiArrangement"],
    /** The attachment limits. */
    attachmentLimits: (): readonly unknown[] => [...all, "attachmentLimits"],
    /** An agent's invocable skills, with a conversation's trial drafts when one is named. */
    invocableSkills: (
      agentId: string,
      conversationId: string | null,
      /** A new conversation's picked device project (none with a conversation). */
      project: { deviceId: string; name: string; binding: string } | null = null,
    ): readonly unknown[] => [
      ...all,
      "invocableSkills",
      agentId,
      conversationId,
      ...(project === null ? [] : [project.deviceId, project.name, project.binding]),
    ],
    /** One approval (who may decide, the scopes). */
    approval: (approvalId: string): readonly unknown[] => [...all, "approval", approvalId],
    /** One question (a sub-agent's, read by id). */
    question: (questionId: string): readonly unknown[] => [...all, "question", questionId],
    /**
     * Extension views: every view of a scope (a conversation id, `"org"` for org pages), or of
     * one contribution in it (prefixes), or one view (`rest`: locale, item, card).
     */
    uiViews: (scope: string, plugin?: string, contribution?: string): readonly unknown[] => [
      ...all,
      "uiView",
      scope,
      ...(plugin === undefined ? [] : [plugin]),
      ...(contribution === undefined ? [] : [contribution]),
    ],
    uiView: (
      scope: string,
      plugin: string,
      contribution: string,
      rest: string,
    ): readonly unknown[] => [...all, "uiView", scope, plugin, contribution, rest],
    /**
     * Component queries (`usePluginQuery`, plugin full pages spec §4.1): every query of one
     * contribution, or of one query name of it (prefixes), or one read (`params` and `rest`:
     * the JSON of the params, and of the locale and scope ids).
     */
    pluginQueries: (plugin: string, contribution: string, query?: string): readonly unknown[] => [
      ...all,
      "plugin-query",
      plugin,
      contribution,
      ...(query === undefined ? [] : [query]),
    ],
    pluginQuery: (
      plugin: string,
      contribution: string,
      query: string,
      params: string,
      rest: string,
    ): readonly unknown[] => [...all, "plugin-query", plugin, contribution, query, params, rest],
  };
}
