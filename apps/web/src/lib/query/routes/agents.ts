import type { Agent, AgentTemplateView } from "../../agents";
import { maybeOwnTemplate, type OrgComponent, usableRows } from "../../components";
import { canManageConnectors } from "../../connectors";
import { EVAL_RUNS_PREFIX, type EvalSetDetail } from "../../evals";
import { canEditAgent } from "../../org-settings";
import { NO_FILTERS, pagedArgsOf, pagedUrlOf } from "../../paged-url";
import {
  parseSkillAddress,
  SKILL_MAIN_FILE,
  type SkillFileList,
  skillFileSourceOnly,
} from "../../skills";
import { TRAJECTORY_BLANK } from "../../trajectories";
import {
  agentConnectorQueries,
  agentFormQueries,
  agentQuery,
  agentsQuery,
  agentTemplateQuery,
  agentTemplatesQuery,
  agentVersionsQuery,
  availableExtensionPointsQuery,
  extensionToolsQuery,
} from "../agents";
import { orgCatalogQuery } from "../catalog";
import { channelsQuery } from "../channels";
import { orgComponentsQuery } from "../components";
import { attachmentLimitsQuery, contributionsQuery, modelsQuery } from "../conversation";
import {
  type EvalRunState,
  evalCaseQuery,
  evalResultsQuery,
  evalRunQuery,
  evalRunsQuery,
  evalSetQuery,
  evalSetsQuery,
} from "../evals";
import { setupRequestQuery } from "../from-template";
import { membersQuery } from "../members";
import { orgPurposesQuery, orgSettingsQuery } from "../settings";
import { skillFilePreviewersQuery, skillFilesQuery, skillQuery, skillsQuery } from "../skills";
import { orgThemesQuery } from "../themes";
import { trajectoriesQuery, trajectoryQuery } from "../trajectories";
import { atLeast, q, type RouteHandlers } from "./types";

export const agentRoutes = {
  list: {
    // Both tabs paint at once (ruling P4-14; the head counts both): the agents, and for members up
    // the members (the cards' owner names), the usable templates and the platform ones offered to
    // the org (a section). Guests get the agents only (no tabs).
    queries: ({ orgId, me }) => {
      if (orgId === null) return [];
      const out = [q(agentsQuery(orgId))];
      if (atLeast(me, "member")) {
        out.push(
          q(membersQuery(orgId)),
          q(agentTemplatesQuery(orgId)),
          q(orgComponentsQuery(orgId, { kind: "agent_template" })),
        );
      }
      return out;
    },
    // Org admins: the detail of each template that may be the org's own (its Edit / Shareable /
    // Delete actions depend on `owned` and `shareable`), so the cards' menus paint complete.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me }, qc) => {
      if (orgId === null || !atLeast(me, "admin")) return;
      const templates = qc.getQueryData<{ templates: AgentTemplateView[] }>(
        agentTemplatesQuery(orgId).queryKey,
      );
      if (templates === undefined) return;
      const offered = qc.getQueryData<{ components: OrgComponent[] }>(
        orgComponentsQuery(orgId, { kind: "agent_template" }).queryKey,
      );
      const ids = usableRows(templates.templates, offered?.components)
        .filter((r) => maybeOwnTemplate(r, orgId))
        .flatMap((r) => (r.item !== undefined ? [r.item.id] : []));
      await Promise.all(ids.map((id) => qc.prefetchQuery(agentTemplateQuery(orgId, id))));
    },
  },
  detail: {
    queries: ({ orgId, params }) =>
      orgId === null || params.id === undefined
        ? []
        : [q(agentQuery(orgId, params.id)), q(contributionsQuery(orgId))],
    // A viewer who may change the agent also gets every section's reads (whichever `?s=` opens,
    // so a section switch paints at once): the form's reads, the tools of the connectors it uses,
    // the channel connections and the attachment limits (Basics: whether uploads are on); anyone
    // else the read-only sections (the agent only).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, me }, qc) => {
      const id = params.id;
      if (orgId === null || id === undefined || me === null) return;
      const agent = qc.getQueryData<Agent>(agentQuery(orgId, id).queryKey);
      if (agent === undefined || !canEditAgent(me, agent)) return;
      // the owner who may not configure connectors sees the setup request's state (ruling P4-7)
      const asksAdmins =
        (agent.definition.pendingConnectors ?? []).length > 0 && !canManageConnectors(me);
      await Promise.all(
        [
          ...agentFormQueries(orgId, id),
          ...agentConnectorQueries(orgId, agent),
          q(channelsQuery(orgId)),
          // whether the agent's owner may connect it to a channel (the channels section)
          q(orgSettingsQuery(orgId)),
          q(attachmentLimitsQuery(orgId)),
          // the avatar choices (the shell's read too; Basics' picker)
          q(orgThemesQuery(orgId)),
          ...(asksAdmins ? [q(setupRequestQuery(orgId, id))] : []),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  new: {
    // Members up (a guest gets no access and nothing is read); the org's themes are the avatar
    // choices (the shell's read too).
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [...agentFormQueries(orgId), q(attachmentLimitsQuery(orgId)), q(orgThemesQuery(orgId))],
  },
  templateDetail: {
    // Members up (guests get no access): the template (a 404 when the org cannot use it) and the
    // components offered to the org (a platform template off here, the connector templates'
    // names; a section).
    queries: ({ orgId, me, params }) =>
      orgId === null || params.id === undefined || !atLeast(me, "member")
        ? []
        : [q(agentTemplateQuery(orgId, params.id)), q(orgComponentsQuery(orgId, {}))],
    // An owner-org admin edits it: every section's reads (the models, the org skills, the
    // enabled extensions' tools, which web tools the org can serve, the usable templates)
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, me }, qc) => {
      const id = params.id;
      if (orgId === null || id === undefined || !atLeast(me, "admin")) return;
      const t = qc.getQueryData<{ owned: boolean }>(agentTemplateQuery(orgId, id).queryKey);
      if (t?.owned !== true) return;
      await Promise.all(
        [
          q(modelsQuery(orgId)),
          q(skillsQuery(orgId)),
          q(extensionToolsQuery(orgId)),
          q(availableExtensionPointsQuery(orgId)),
          q(agentTemplatesQuery(orgId)),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  evals: {
    // Org admins: the sets, and the agents for their names (a section).
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [q(evalSetsQuery(orgId)), q(agentsQuery(orgId))],
  },
  evalSet: {
    // Org admins: the set and the address's page of its runs (a section;
    // `?runsPage=&runsSize=&runsAsOf=`), then the set's agent (a section).
    queries: ({ orgId, me, params, search }) =>
      orgId === null || params.setId === undefined || !atLeast(me, "admin")
        ? []
        : [
            q(evalSetQuery(orgId, params.setId)),
            q(
              evalRunsQuery(
                orgId,
                params.setId,
                pagedArgsOf(pagedUrlOf(search, NO_FILTERS, EVAL_RUNS_PREFIX)),
              ),
            ),
          ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      const setId = params.setId;
      if (orgId === null || setId === undefined || !atLeast(me, "admin")) return;
      const set = qc.getQueryData<EvalSetDetail>(evalSetQuery(orgId, setId).queryKey);
      if (set === undefined) return;
      await qc.prefetchQuery({ ...agentQuery(orgId, set.agentId), retry: false });
    },
  },
  evalCase: {
    // Org admins: the case, the set's name (a section) and the members (the starter's name).
    queries: ({ orgId, me, params }) =>
      orgId === null ||
      params.setId === undefined ||
      params.caseId === undefined ||
      !atLeast(me, "admin")
        ? []
        : [
            q(evalCaseQuery(orgId, params.setId, params.caseId)),
            q(evalSetQuery(orgId, params.setId)),
            q(membersQuery(orgId)),
          ],
  },
  evalSetRun: {
    // Org admins: the set, the models and the purposes (a section), then the set's agent and its
    // versions (a section: the version options' saved times).
    queries: ({ orgId, me, params }) =>
      orgId === null || params.setId === undefined || !atLeast(me, "admin")
        ? []
        : [q(evalSetQuery(orgId, params.setId)), q(modelsQuery(orgId)), q(orgPurposesQuery(orgId))],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      const setId = params.setId;
      if (orgId === null || setId === undefined || !atLeast(me, "admin")) return;
      const set = qc.getQueryData<EvalSetDetail>(evalSetQuery(orgId, setId).queryKey);
      if (set === undefined) return;
      await Promise.all([
        qc.prefetchQuery({ ...agentQuery(orgId, set.agentId), retry: false }),
        qc.prefetchQuery({ ...agentVersionsQuery(orgId, set.agentId), retry: false }),
      ]);
    },
  },
  evalNew: {
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin") ? [] : [q(agentsQuery(orgId))],
  },
  evalRun: {
    // Org admins: the run and the address's page of its results (`?page=&size=`), then its set
    // (a section: case titles).
    queries: ({ orgId, me, params, search }) =>
      orgId === null || params.runId === undefined || !atLeast(me, "admin")
        ? []
        : [
            q(evalRunQuery(orgId, params.runId)),
            q(evalResultsQuery(orgId, params.runId, pagedArgsOf(pagedUrlOf(search, NO_FILTERS)))),
          ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      const runId = params.runId;
      if (orgId === null || runId === undefined || !atLeast(me, "admin")) return;
      const state = qc.getQueryData<EvalRunState>(evalRunQuery(orgId, runId).queryKey);
      if (state === undefined) return;
      await qc.prefetchQuery({ ...evalSetQuery(orgId, state.run.setId), retry: false });
    },
  },
  skills: {
    // Members up: the library, offered skills and plugin names for the source filter.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(skillsQuery(orgId)),
            q(orgComponentsQuery(orgId, { kind: "skill" })),
            q(orgCatalogQuery(orgId)),
          ],
  },
  skillDetail: {
    // Members up: the skill; when the address opens the Files tab (`?tab=files`, `?file=`,
    // `?version=`), that version's files, then the previewers of the file shown (SKILL.md unless
    // `?file=` names another; none for an HTML or SVG file, shown as source only).
    queries: ({ orgId, me, params, search }) => {
      if (orgId === null || params.id === undefined || !atLeast(me, "member")) return [];
      const at = parseSkillAddress((n) => search.get(n));
      return [
        q(skillQuery(orgId, params.id)),
        ...(at.tab === "files" ? [q(skillFilesQuery(orgId, params.id, at.version))] : []),
      ];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params, search }, qc) => {
      if (orgId === null || params.id === undefined || !atLeast(me, "member")) return;
      const at = parseSkillAddress((n) => search.get(n));
      if (at.tab !== "files") return;
      const list = qc.getQueryData<SkillFileList>(
        skillFilesQuery(orgId, params.id, at.version).queryKey,
      );
      const path = at.file ?? SKILL_MAIN_FILE;
      const file = list?.files.find((f) => f.path === path);
      if (list === undefined || file === undefined || skillFileSourceOnly(file)) return;
      await qc.prefetchQuery({
        ...skillFilePreviewersQuery(orgId, params.id, list.version, path),
        retry: false,
      });
    },
  },
  trajectories: {
    // Members up: the agents (the filter; a section) and the address's page under its filters
    // (`?page=&size=&asOf=&agentId=&status=`).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(agentsQuery(orgId)),
            q(trajectoriesQuery(orgId, pagedArgsOf(pagedUrlOf(search, TRAJECTORY_BLANK)))),
          ],
  },
  trajectoryDetail: {
    // Members up (the kernel decides who may see it): the latest runs (audited); the response
    // names the people.
    queries: ({ orgId, me, params }) =>
      orgId === null || params.conversationId === undefined || !atLeast(me, "member")
        ? []
        : [q(trajectoryQuery(orgId, params.conversationId))],
  },
} satisfies Record<string, RouteHandlers>;
