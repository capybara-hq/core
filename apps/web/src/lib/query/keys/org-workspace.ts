type OrgPrefix = readonly ["org", string];

/** Agents, devices, skills, channels, setup guides, evals, trajectories, files, and shares keys. */
export function orgWorkspaceKeys(all: OrgPrefix) {
  return {
    directChat: () => [...all, "directChat"] as const,
    directPreview: () => [...all, "directPreview"] as const,
    readiness: (): readonly unknown[] => [...all, "readiness"],
    /** The org's agents list. */
    agents: (): readonly unknown[] => [...all, "agents"],
    /** One agent. */
    agent: (agentId: string): readonly unknown[] => [...all, "agent", agentId],
    /** An agent's saved versions (under the agent: invalidating the agent refreshes them). */
    agentVersions: (agentId: string): readonly unknown[] => [...all, "agent", agentId, "versions"],
    /** The skills an agent wrote itself. */
    agentSkills: (agentId: string): readonly unknown[] => [...all, "agentSkills", agentId],
    /** The org's agent templates (from plugins). */
    agentTemplates: (): readonly unknown[] => [...all, "agentTemplates"],
    /** One agent template usable in the org (its definition, owner and shareable flag). */
    agentTemplate: (id: string): readonly unknown[] => [...all, "agentTemplate", id],
    /** Every agent template detail read (an invalidation prefix). */
    agentTemplateAll: (): readonly unknown[] => [...all, "agentTemplate"],
    /** What deleting the org's own agent template does. */
    agentTemplateDeletePreview: (id: string): readonly unknown[] => [
      ...all,
      "agentTemplateDeletePreview",
      id,
    ],
    /** The person's devices in the org. */
    devices: (): readonly unknown[] => [...all, "devices"],
    /** One of the person's devices. */
    device: (id: string): readonly unknown[] => [...all, "device", id],
    deviceOwner: (id: string, part: string): readonly unknown[] => [...all, "device", id, part],
    deviceRestart: (id: string, accountId: string, binding: string): readonly unknown[] => [
      ...all,
      "device",
      id,
      "local-restart",
      accountId,
      binding,
    ],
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
    devicePrivateHosts: (id: string): readonly unknown[] => [...all, "device", id, "private-hosts"],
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
     * where the version is unknown, as on new channel creation).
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
  };
}
