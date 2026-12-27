/**
 * The only place query keys are built. Every key starts with its scope (`org` + id, `account` + id,
 * or `deployment`), so an org switch or sign-out can drop a whole scope. Area builders are added
 * next to `all` as `[...all, "<area>", ...rest]`.
 *
 * A share link's public reads live under `share` + its code: the page needs no session (an
 * internal link does), and a sign-in or sign-out drops the whole cache anyway.
 *
 * One literal id is allowed: `keys.account("self")`, for `me()` and `maybeMe()`. `/me` is what
 * tells the account id, so it is read before the id is known; nothing else lives under `"self"`.
 */
export const keys = {
  account(accountId: string) {
    const all = ["account", accountId] as const;
    return {
      all: all as readonly unknown[],
      /** The signed-in account (`/me`); only under `keys.account("self")`. */
      me: (): readonly unknown[] => [...all, "me"],
      /** `/me` on a public page: `null` when signed out; only under `keys.account("self")`. */
      maybeMe: (): readonly unknown[] => [...all, "maybeMe"],
      /** The account's linked external identities. */
      identities: (): readonly unknown[] => [...all, "identities"],
      /** The account's preferences (its time zone). */
      preferences: (): readonly unknown[] => [...all, "preferences"],
      /** The account's push registrations (devices that receive notifications). */
      pushRegistrations: (): readonly unknown[] => [...all, "pushRegistrations"],
      /** The account's four push switches. */
      pushPreferences: (): readonly unknown[] => [...all, "pushPreferences"],
    };
  },
  org(orgId: string) {
    const all = ["org", orgId] as const;
    return {
      all: all as readonly unknown[],
      readiness: (): readonly unknown[] => [...all, "readiness"],
      /** The org's agents list. */
      agents: (): readonly unknown[] => [...all, "agents"],
      /** One agent. */
      agent: (agentId: string): readonly unknown[] => [...all, "agent", agentId],
      /** An agent's saved versions (under the agent: invalidating the agent refreshes them). */
      agentVersions: (agentId: string): readonly unknown[] => [
        ...all,
        "agent",
        agentId,
        "versions",
      ],
      /** The skills an agent wrote itself. */
      agentSkills: (agentId: string): readonly unknown[] => [...all, "agentSkills", agentId],
      /** The org's agent templates (from plugins). */
      agentTemplates: (): readonly unknown[] => [...all, "agentTemplates"],
      /** One agent template usable in the org (its definition, owner and 可共享). */
      agentTemplate: (id: string): readonly unknown[] => [...all, "agentTemplate", id],
      /** Every agent template detail read (an invalidation prefix). */
      agentTemplateAll: (): readonly unknown[] => [...all, "agentTemplate"],
      /** What deleting the org's own agent template does. */
      agentTemplateDeletePreview: (id: string): readonly unknown[] => [
        ...all,
        "agentTemplateDeletePreview",
        id,
      ],
      draftLocation: (key: string, id: string) => [...all, "draftLocation", key, id] as const,
      /** The local agents (conversation targets) the person can start a conversation with. */
      conversationTargets: (): readonly unknown[] => [...all, "conversationTargets"],
      /** The person's devices in the org. */
      devices: (): readonly unknown[] => [...all, "devices"],
      /** One of the person's devices. */
      device: (id: string): readonly unknown[] => [...all, "device", id],
      deviceOwner: (id: string, part: string): readonly unknown[] => [...all, "device", id, part],
      deviceHostDecisions: (
        id: string,
        binding: { machineId: string; epoch: string; ceilingRevision: number } | undefined,
      ): readonly unknown[] => [...all, "device", id, "host-decisions", binding ?? null],
      /** All permission previews for one device (including every selected project). */
      permissionPreviewAll: (id: string): readonly unknown[] => [
        ...all,
        "device",
        id,
        "permissionPreview",
      ],
      /** A selected device/project's permission metadata, under the device invalidation prefix. */
      permissionPreview: (id: string, project?: string): readonly unknown[] => [
        ...all,
        "device",
        id,
        "permissionPreview",
        project ?? null,
      ],
      /** Every device detail read (an invalidation prefix). */
      deviceAll: (): readonly unknown[] => [...all, "device"],
      /**
       * The projects of one of the person's devices: under the device's key, so a change of the
       * device (its mode) reads them again.
       */
      deviceProjects: (id: string): readonly unknown[] => [...all, "device", id, "projects"],
      /**
       * The private hosts a device with an owner remembers: under the device's key, so a change of
       * the device reads them again.
       */
      devicePrivateHosts: (id: string): readonly unknown[] => [
        ...all,
        "device",
        id,
        "private-hosts",
      ],
      /** A listing belongs to its project root even if a replacement has the same name. */
      deviceProjectFiles: (
        id: string,
        name: string,
        binding: string,
        path: string,
        q: string,
      ): readonly unknown[] => [...all, "device", id, "projects", "files", name, binding, path, q],
      /**
       * The project suggestions of a device: outside the device's key, so no device change reads
       * them again (asking the device starts or resumes it).
       */
      deviceProjectCandidates: (id: string): readonly unknown[] => [
        ...all,
        "device-project-candidates",
        id,
      ],
      /** Automation lists (an invalidation prefix: mine and the org's). */
      automationsAll: (): readonly unknown[] => [...all, "automations"],
      /** My automations' next runs (`all`: every task of the org, org admins). */
      automations: (scope: "mine" | "all"): readonly unknown[] => [...all, "automations", scope],
      /** A page of the task table (under `automations(scope)`: a task change refreshes it). */
      automationsPage: (scope: "mine" | "all", args: object): readonly unknown[] => [
        ...all,
        "automations",
        scope,
        "page",
        args,
      ],
      /**
       * A calendar range (under `automationsAll`: every task mutation refreshes it); `taskId`: one
       * task's day in the run panel.
       */
      automationCalendar: (
        scope: "mine" | "all",
        from: string,
        to: string,
        timeZone: string,
        taskId?: string,
      ): readonly unknown[] => [
        ...all,
        "automations",
        "calendar",
        scope,
        from,
        to,
        timeZone,
        taskId ?? null,
      ],
      /** One automation, its runs and grants (under it: invalidating the task refreshes them). */
      automation: (id: string): readonly unknown[] => [...all, "automation", id],
      automationRuns: (id: string): readonly unknown[] => [...all, "automation", id, "runs"],
      automationGrants: (id: string): readonly unknown[] => [...all, "automation", id, "grants"],
      /** A plugin automation's pending template update (under the task: applying refreshes it). */
      automationTemplateUpdate: (id: string): readonly unknown[] => [
        ...all,
        "automation",
        id,
        "template-update",
      ],
      /** The plugins' automation templates offered to me (under `automationsAll`). */
      automationTemplates: (): readonly unknown[] => [...all, "automations", "templates"],
      /** One template's activation preview with the chosen agent. */
      automationTemplatePreview: (ref: object, agent: object): readonly unknown[] => [
        ...all,
        "automations",
        "templates",
        "preview",
        ref,
        agent,
      ],
      /** The chats a `chat` task of mine can post into. */
      automationChatTargets: (): readonly unknown[] => [...all, "automations", "chatTargets"],
      automationEventSourceSettings: (): readonly unknown[] => [
        ...all,
        "automations",
        "eventSourceSettings",
      ],
      automationEventSources: (): readonly unknown[] => [...all, "automations", "eventSources"],
      /** My acceptance rules (the sources that assign me work). */
      acceptanceRules: (): readonly unknown[] => [...all, "automations", "acceptance"],
      /** An agent's tools as a task's grant picker offers them. */
      automationGrantable: (agentId: string): readonly unknown[] => [
        ...all,
        "automations",
        "grantable",
        agentId,
      ],
      /** My tasks that post into a conversation (its side panel). */
      conversationAutomations: (conversationId: string): readonly unknown[] => [
        ...all,
        "automations",
        "conversation",
        conversationId,
      ],
      /** My conversations with an agent that a task can post into. */
      automationTargets: (agentId: string): readonly unknown[] => [
        ...all,
        "automations",
        "targets",
        agentId,
      ],
      /** The org skill library. */
      skills: (): readonly unknown[] => [...all, "skills"],
      /** One org skill (its body, files and versions). */
      skill: (skillId: string): readonly unknown[] => [...all, "skill", skillId],
      /**
       * A version's file list (`null`: the current version), under the skill's key so a change of
       * the skill reads it again.
       */
      skillFiles: (skillId: string, version: number | null): readonly unknown[] => [
        ...all,
        "skill",
        skillId,
        "files",
        version ?? "current",
      ],
      /** A read of one skill file: `previewers`, `builtin` (its text) or a view previewer's render. */
      skillFile: (
        skillId: string,
        version: number,
        path: string,
        read: string,
        locale = "",
      ): readonly unknown[] => [...all, "skill", skillId, "file", version, path, read, locale],
      /** Every skill detail read (an invalidation prefix: a linked copy's detail too). */
      skillAll: (): readonly unknown[] => [...all, "skill"],
      /** What deleting the org's skill does (transferred to the platform or removed). */
      skillDeletePreview: (skillId: string): readonly unknown[] => [
        ...all,
        "skillDeletePreview",
        skillId,
      ],
      /** The org's channel connections. */
      channels: (): readonly unknown[] => [...all, "channels"],
      /** One channel connection. */
      channel: (channelId: string): readonly unknown[] => [...all, "channel", channelId],
      /** A channel plugin's connection schema. */
      channelSchema: (plugin: string): readonly unknown[] => [...all, "channelSchema", plugin],
      /** Where a channel plugin's setup guide is. */
      channelGuideRef: (plugin: string): readonly unknown[] => [...all, "channelGuideRef", plugin],
      channelInbound: (plugin: string): readonly unknown[] => [...all, "channelInbound", plugin],
      /** Every rendered setup guide (an invalidation prefix). */
      setupGuidesAll: (): readonly unknown[] => [...all, "setupGuide"],
      /**
       * A plugin's setup guide rendered for a target (connection, name typed so far, connector),
       * mode, audience and language, at the item's version (an upgrade reads the new guide; ""
       * where the version is unknown, as on 新建渠道).
       */
      setupGuide: (
        itemId: string,
        guideId: string,
        version: string,
        q: {
          connectionId: string;
          name: string;
          connectorId: string;
          templateId: string;
          mode: string;
          audience: string;
          locale: string;
        },
      ): readonly unknown[] => [
        ...all,
        "setupGuide",
        itemId,
        guideId,
        version,
        q.connectionId,
        q.name,
        q.connectorId,
        q.templateId,
        q.mode,
        q.audience,
        q.locale,
      ],
      /** Every setup guide's check states (an invalidation prefix: a target's input changed). */
      setupChecksAll: (): readonly unknown[] => [...all, "setupChecks"],
      /**
       * The cached states of a rendered guide's live checks: the guide at the item's version, the
       * target, the mode and the audience (the language only picks the text, so it is not part).
       */
      setupChecks: (
        itemId: string,
        guideId: string,
        version: string,
        q: { connectionId: string; connectorId: string; mode: string; audience: string },
      ): readonly unknown[] => [
        ...all,
        "setupChecks",
        itemId,
        guideId,
        version,
        q.connectionId,
        q.connectorId,
        q.mode,
        q.audience,
      ],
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
      catalogUpload: (stagingId: string): readonly unknown[] => [
        ...all,
        "catalogUpload",
        stagingId,
      ],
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
      /** Every view of the sidebar's conversation groups (an invalidation prefix). */
      conversationGroupsAll: (): readonly unknown[] => [...all, "conversationGroups"],
      /** The sidebar's conversation groups of one view (`"default"`: what the layout reads). */
      conversationGroups: (view: string): readonly unknown[] => [
        ...all,
        "conversationGroups",
        view,
      ],
      /** A page of a sidebar group or of groups past the first (More / More groups). */
      conversationGroupsMore: (kind: "rows" | "groups", params: string): readonly unknown[] => [
        ...all,
        "conversationGroups",
        "more",
        kind,
        params,
      ],
      /**
       * A page of my conversations by time (the drawer's recent list, the conversations page):
       * under the groups prefix, so every write that invalidates the sidebar refreshes it too.
       */
      conversationList: (params: string): readonly unknown[] => [
        ...all,
        "conversationGroups",
        "list",
        params,
      ],
      /** My inbox (its items). */
      inbox: (): readonly unknown[] => [...all, "inbox"],
      inboxCount: (): readonly unknown[] => [...all, "inboxCount"],
      /** One skill change with its files and the skill's current version (the inbox's detail). */
      skillChange: (changeId: string): readonly unknown[] => [...all, "skillChange", changeId],
      /** What creating an agent from a template carries over (the 用它创建 dialog's preview). */
      templatePreview: (templateId: string): readonly unknown[] => [
        ...all,
        "templatePreview",
        templateId,
      ],
      /** An agent's latest connector setup request (its 待配置 notice). */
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
      /** The org's eval sets. */
      evalSets: (): readonly unknown[] => [...all, "evalSets"],
      /** One eval set (with its cases). */
      evalSet: (setId: string): readonly unknown[] => [...all, "evalSet", setId],
      /** An eval set's runs. */
      evalRuns: (setId: string): readonly unknown[] => [...all, "evalRuns", setId],
      /** A page of an eval set's runs: its number, size and snapshot. */
      evalRunsPage: (setId: string, args: object): readonly unknown[] => [
        ...all,
        "evalRuns",
        setId,
        "page",
        args,
      ],
      /** One eval case's snapshot trajectory. */
      evalCase: (setId: string, caseId: string): readonly unknown[] => [
        ...all,
        "evalCase",
        setId,
        caseId,
      ],
      /** The cost estimate of an eval run's input (`body`: the input as JSON). */
      evalEstimate: (setId: string, body: string): readonly unknown[] => [
        ...all,
        "evalEstimate",
        setId,
        body,
      ],
      /** One eval run (the polling's state); a prefix of its result pages. */
      evalRun: (runId: string): readonly unknown[] => [...all, "evalRun", runId],
      /** Every page of an eval run's results (an invalidation prefix). */
      evalResultsAll: (runId: string): readonly unknown[] => [...all, "evalRun", runId, "results"],
      /** A page of an eval run's light result rows: its number and size. */
      evalResults: (runId: string, args: object): readonly unknown[] => [
        ...all,
        "evalRun",
        runId,
        "results",
        args,
      ],
      /** One eval result's full row, as of a row's `updatedAt`. */
      evalResult: (runId: string, resultId: string, updatedAt: string): readonly unknown[] => [
        ...all,
        "evalResult",
        runId,
        resultId,
        updatedAt,
      ],
      /** A page of the trajectory list: its number, size, snapshot and filters. */
      trajectories: (args: object): readonly unknown[] => [...all, "trajectories", "page", args],
      /** A conversation's trajectory: its latest runs (`before: ""`) or the runs before a cursor. */
      trajectory: (conversationId: string, before = ""): readonly unknown[] => [
        ...all,
        "trajectory",
        conversationId,
        before,
      ],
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
      /** The connectors an agent can be pointed at with `@` (the `@` menu's first level). */
      mentionableConnectors: (agentId: string): readonly unknown[] => [
        ...all,
        "mentionableConnectors",
        agentId,
      ],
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
      /**
       * The person's file library (file library spec §6): one list per filter set, normalized as
       * the request is (`libraryFilterQuery`: `q` trimmed, an empty `q` or `agentId` left out), so
       * equal requests share one entry.
       */
      files: (filter: {
        origin?: string;
        agentId?: string;
        type?: string;
        q?: string;
        limit?: number;
        cursor?: string;
      }): readonly unknown[] => [
        ...all,
        "files",
        {
          origin: filter.origin ?? null,
          agentId: filter.agentId === undefined || filter.agentId === "" ? null : filter.agentId,
          type: filter.type ?? null,
          q: filter.q === undefined || filter.q.trim() === "" ? null : filter.q.trim(),
          limit: filter.limit ?? null,
          cursor: filter.cursor ?? null,
        },
      ],
      /** Every library list (an invalidation prefix). */
      filesAll: (): readonly unknown[] => [...all, "files"],
      /** One library file's details (also the prefix of its previews). */
      file: (fileId: string): readonly unknown[] => [...all, "file", fileId],
      /** The person's library usage. */
      fileUsage: (): readonly unknown[] => [...all, "fileUsage"],
      /** A library file's extension previewers. */
      libraryPreviewers: (fileId: string): readonly unknown[] => [
        ...all,
        "file",
        fileId,
        "previewers",
      ],
      /** A library file's preview by one previewer (`builtin` or `plugin/id`) and locale. */
      libraryPreview: (fileId: string, previewer: string, locale: string): readonly unknown[] => [
        ...all,
        "file",
        fileId,
        "preview",
        previewer,
        locale,
      ],
      /** Every share list of the org (an invalidation prefix; a library file's shares too). */
      sharesAll: (): readonly unknown[] => [...all, "shares"],
      /** A library file's shares (any version of it) and the share policy. */
      libraryFileShares: (fileId: string): readonly unknown[] => [...all, "shares", "file", fileId],
      /** The org's shares: the person's own (`mine`) or every one (`all`, org admins). */
      shares: (scope: "mine" | "all"): readonly unknown[] => [...all, "shares", scope],
      /** Every conversation's pieces of the org (a prefix: e.g. the owner views naming a root). */
      conversationsAll: (): readonly unknown[] => [...all, "conversation"],
      /** One conversation's pieces (its row, events and what lives outside the log). */
      conversation(id: string) {
        const c = [...all, "conversation", id] as const;
        return {
          all: c as readonly unknown[],
          row: (): readonly unknown[] => [...c, "row"],
          events: (): readonly unknown[] => [...c, "events"],
          queue: (): readonly unknown[] => [...c, "queue"],
          files: (): readonly unknown[] => [...c, "files"],
          device: (): readonly unknown[] => [...c, "device"],
          /** The owner's authoritative effective permission profile (inherited for children). */
          permissions: (): readonly unknown[] => [...c, "permissions"],
          subagents: (): readonly unknown[] => [...c, "subagents"],
          /** The agent tree of a root conversation (the agent map). */
          agentTree: (): readonly unknown[] => [...c, "agentTree"],
          usage: (): readonly unknown[] => [...c, "usage"],
          /** The background tasks (also the prefix of their outputs: a change reads both). */
          background: (): readonly unknown[] => [...c, "background"],
          /** One background task's output tail. */
          backgroundOutput: (taskId: string): readonly unknown[] => [
            ...c,
            "background",
            taskId,
            "output",
          ],
          /** Every tool-info read of the conversation (an invalidation prefix). */
          toolInfoAll: (): readonly unknown[] => [...c, "toolInfo"],
          /** Tool info for `toolKeys`, sorted (the same set is one key whatever the order). */
          toolInfo: (toolKeys: readonly string[]): readonly unknown[] => [
            ...c,
            "toolInfo",
            [...toolKeys].sort(),
          ],
          /** A call's archived output: its size (`"size"`) or its text (`"text"`). */
          output: (outputId: string, part: "size" | "text"): readonly unknown[] => [
            ...c,
            "output",
            outputId,
            part,
          ],
          /** The shares of a file (every version of its source path) and the share policy. */
          fileShares: (fileId: string): readonly unknown[] => [...c, "fileShares", fileId],
          /** Every file's shares in the conversation (an invalidation prefix). */
          fileSharesAll: (): readonly unknown[] => [...c, "fileShares"],
          /** A file's extension previewers. */
          filePreviewers: (fileId: string): readonly unknown[] => [...c, "filePreviewers", fileId],
          /** A file's preview body by one previewer (`builtin` or `plugin/id`) and locale. */
          filePreview: (fileId: string, previewer: string, locale: string): readonly unknown[] => [
            ...c,
            "filePreview",
            fileId,
            previewer,
            locale,
          ],
        };
      },
    };
  },
  share(code: string) {
    const all = ["share", code] as const;
    return {
      all: all as readonly unknown[],
      /** The share's metadata (name, type, who shared it, how it renders). */
      meta: (): readonly unknown[] => [...all, "meta"],
      /** The snapshot's text for the built-in previews. */
      text: (): readonly unknown[] => [...all, "text"],
      /** A view previewer's render of the snapshot (`plugin/id`) by locale. */
      view: (previewer: string, locale: string): readonly unknown[] => [
        ...all,
        "view",
        previewer,
        locale,
      ],
    };
  },
  deployment() {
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
      clientExtensions: (plugin: string): readonly unknown[] => [
        ...all,
        "clientExtensions",
        plugin,
      ],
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
      /** The admin overview's numbers (also the prefix of its 待处理 lists). */
      adminOverview: (): readonly unknown[] => [...all, "adminOverview"],
      /**
       * The admin overview's 待处理 lists: under `adminOverview`, so whatever invalidates the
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
      /** The admin overview's 运行状况 (polled while the page shows). */
      adminIsolation: (): readonly unknown[] => [...all, "adminIsolation"],
      adminHealth: (): readonly unknown[] => [...all, "adminHealth"],
      extensionUsageWindow,
      extensionUsage: (
        orgId: string,
        to: string,
        page: number,
        size: number,
      ): readonly unknown[] => [...extensionUsageWindow(orgId, to), page, size],
      /** The admin overview's 用量 in the reader's zone (the days are calendar days in it). */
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
      /** The platform's UI contributions (`platform.page`; the admin console's 扩展 pages). */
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
      /** The plugins waiting for a permission confirmation (待确认). */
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
  },
};

/** Stands for "any conversation id" in a pattern built from the key builders. */
const ANY_CONVERSATION = "\u0000any-conversation";

type ConversationKeys = ReturnType<ReturnType<(typeof keys)["org"]>["conversation"]>;

/**
 * Whether a key is a conversation's read of the given part in the org, whatever the conversation
 * (`exact`: the part's key itself; otherwise the part as a prefix). The pattern comes from the key
 * builders, so it follows them. A library write (a delete, a share) changes what every
 * conversation's file panel shows, and those reads have no common prefix that leaves the
 * conversations' other reads alone.
 */
export function isConversationKey(
  orgId: string,
  key: readonly unknown[],
  part: (c: ConversationKeys) => readonly unknown[],
  exact = false,
): boolean {
  const pattern = part(keys.org(orgId).conversation(ANY_CONVERSATION));
  if (exact ? key.length !== pattern.length : key.length < pattern.length) return false;
  return pattern.every((p, i) => p === ANY_CONVERSATION || key[i] === p);
}

/** Whether a key is one conversation's file list (`conversation(id).files()`) in the org. */
export const isConversationFilesKey = (orgId: string, key: readonly unknown[]): boolean =>
  isConversationKey(orgId, key, (c) => c.files(), true);

/** Whether a key is one of a conversation's per-file share lists (`conversation(id).fileShares`). */
export const isConversationFileSharesKey = (orgId: string, key: readonly unknown[]): boolean =>
  isConversationKey(orgId, key, (c) => c.fileSharesAll());
