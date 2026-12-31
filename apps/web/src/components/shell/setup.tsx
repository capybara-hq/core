"use client";

import {
  Button,
  Card,
  type IconName,
  LinkButton,
  ObjectList,
  ObjectRow,
  type SetupStep,
  Stack,
  type Step,
  StepList,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { createContext, type ReactNode, useContext } from "react";
import { type OptionalStepId, type OrgReadiness, setupReady } from "../../lib/agents";
import {
  type ModelConfigViewer,
  modelConfigHref,
  modelConfigViewer,
  noModelsHref,
  noModelsWaitsFor,
} from "../../lib/model-config";
import { canUpdateOrg } from "../../lib/org-settings";
import type { Me } from "../../lib/session";
import { setupRouteOf, under } from "../../lib/setup-routes";
import { useModelProblem } from "../useModelProblem";
import { navLevelOf } from "./nav";

export { setupReady };

/**
 * Whether the current org can run (web-order spec §3.8), from `GET /orgs/:id/readiness` as the
 * `(app)` layout read it: `setup` while the model provider or an agent is missing (with the answer),
 * else `ready`; `unknown` only outside the layout.
 */
export type Readiness =
  | { kind: "unknown" }
  | { kind: "ready" }
  | ({ kind: "setup" } & OrgReadiness);

export { setupRouteOf };

/**
 * The layout decision for pages: whether the setup frame is drawn, the org's readiness as the
 * layout read it, and a re-read (`router.refresh()`). Pages never read readiness themselves.
 */
export const SetupContext = createContext<{
  active: boolean;
  readiness: Readiness;
  recheck(): Promise<void>;
}>({ active: false, readiness: { kind: "unknown" }, recheck: async () => {} });

export const useSetup = () => useContext(SetupContext);

/** Who is looking at the checklist: what they may do decides each step's action. */
type SetupRole = "superAdmin" | "orgAdmin" | "member" | "guest";

function setupRoleOf(me: Me): SetupRole {
  if (me.account.isSuperAdmin) return "superAdmin";
  if (canUpdateOrg(me)) return "orgAdmin";
  return navLevelOf(me) === "member" ? "member" : "guest";
}

/** Why the model step waits (`setupLayout.model.*`). */
type ModelWait = "needsDeploymentAdmin" | "waitingForAdmin" | "waitingForOrgAdmin";

/** Who a viewer waits for, as the model step's reason says it. */
function waitOf(who: "orgAdmin" | "superAdmin", v: ModelConfigViewer): ModelWait {
  if (who === "orgAdmin") return "waitingForOrgAdmin";
  return v.orgAdmin ? "needsDeploymentAdmin" : "waitingForAdmin";
}

function modelOwnHref(v: ModelConfigViewer): string | undefined {
  if (v.orgAdmin) return "/capabilities/models";
  if (v.superAdmin) return "/admin/capabilities/models";
  return undefined;
}

function modelWaitingKey(fixable: boolean, v: ModelConfigViewer): `model.${ModelWait}` {
  if (fixable) return "model.waitingForOrgAdmin";
  return v.orgAdmin ? "model.needsDeploymentAdmin" : "model.waitingForAdmin";
}

/**
 * The model step and where it is fixed ({@link modelConfigHref}, the run row's rule too):
 * `/admin/capabilities/models` while only the platform can help (super admins), `/capabilities/models` while the org
 * can fix it itself (`org_fixable`: a provider the platform offers is off here or waits for the
 * org's config; org admins, a super admin who is not one of them waits like a member). A done step
 * links to the org's models page (`/capabilities/models`) for org admins—even when they are also super
 * admins, since this checklist belongs to the org workspace—else `/admin/capabilities/models` for a super admin
 * who is not an org admin, or no link for other members. `no_models` (providers on, none gives a
 * model) is not done: it leads where {@link noModelsHref} says, else waits with `problem` (which
 * provider and why) before who it waits for.
 */
function modelStep(
  r: OrgReadiness,
  v: ModelConfigViewer,
  t: (key: "steps.model" | `model.${ModelWait}`) => string,
  waitingWith: (problem: string, wait: string) => string,
  problem: string | null,
): SetupStep {
  const base = { id: "model", label: t("steps.model") };
  const own = modelOwnHref(v);
  if (r.modelProvider === "ready")
    return { ...base, state: "done", ...(own !== undefined ? { href: own } : {}) };
  if (r.modelProvider === "no_models") {
    const fix = noModelsHref(r, v);
    if (fix !== null) return { ...base, state: "todo", href: fix };
    const wait = t(`model.${waitOf(noModelsWaitsFor(r), v)}`);
    return {
      ...base,
      state: "waiting",
      reason: problem === null ? wait : waitingWith(problem, wait),
    };
  }
  const fixable = r.modelProvider === "org_fixable";
  const href = modelConfigHref(fixable ? "org_fixable" : "platform", v);
  if (href !== null) return { ...base, state: "todo", href };
  return {
    ...base,
    state: "waiting",
    reason: t(modelWaitingKey(fixable, v)),
  };
}

const OPTIONAL_STEPS = {
  members: { href: "/settings/members", icon: "user" },
  sandbox: { href: "/settings/sandbox", icon: "terminal" },
  connectors: { href: "/connectors", icon: "connector" },
  channels: { href: "/channels/new", icon: "channel" },
  skills: { href: "/skills", icon: "skills" },
  connections: { href: "/account/connections", icon: "lock" },
  device: { href: "/devices", icon: "cpu" },
} as const satisfies Record<OptionalStepId, { href: string; icon: IconName }>;

type OptionalSetupStep = SetupStep & {
  id: OptionalStepId;
  href: string;
  icon: IconName;
  state: "todo" | "done";
  optional: true;
};

/** Step destinations and adjacent pages where their setup can finish. */
export function isOnboardingDestination(pathname: string): boolean {
  return (
    Object.values(OPTIONAL_STEPS).some((step) => under(pathname, step.href)) ||
    under(pathname, "/channels") ||
    under(pathname, "/plugins")
  );
}

function agentStepOf(
  r: OrgReadiness,
  canCreateAgent: boolean,
  hasModel: boolean,
  t: ReturnType<typeof useTranslations<"setupLayout">>,
): SetupStep {
  if (r.agents > 0) {
    return {
      id: "agent",
      label: t("steps.agent"),
      state: "done",
      ...(canCreateAgent ? { href: "/agents/new" } : {}),
    };
  }
  if (!canCreateAgent) {
    return {
      id: "agent",
      label: t("steps.agent"),
      state: "waiting",
      reason: t("agent.waitingForAdmin"),
    };
  }
  if (hasModel) {
    return { id: "agent", label: t("steps.agent"), state: "todo", href: "/agents/new" };
  }
  return {
    id: "agent",
    label: t("steps.agent"),
    state: "waiting",
    reason: t("agent.needsModel"),
  };
}

function optionalStepIdsFor(me: Me): OptionalStepId[] {
  if (canUpdateOrg(me)) return ["members", "sandbox", "connectors", "channels", "skills"];
  if (navLevelOf(me) === "member") return ["connections", "device"];
  return [];
}

/**
 * The setup sidebar's steps (web-SSR spec §4), by what the viewer may do (cosmetic; the kernel
 * decides). The model: when only the platform can help, a super admin deploys and configures a
 * provider on `/admin/capabilities/models` and everyone else waits (an org admin for a super admin); when the
 * platform offers one the org can switch on or configure (`org_fixable`), the org's admins do it
 * on `/capabilities/models` and the others wait for them. The agent: members and up create it once a
 * model exists, guests wait for an admin. Optional steps cover organization setup for its admins
 * and personal setup for members.
 */
export function useSetupSteps(me: Me, r: OrgReadiness) {
  const t = useTranslations("setupLayout");
  const problem = useModelProblem(r);
  const hasModel = r.modelProvider === "ready";
  const canCreateAgent = navLevelOf(me) !== "guest";
  const model = modelStep(
    r,
    modelConfigViewer(me),
    t,
    (p, wait) => t("model.noModelsWaiting", { problem: p, wait }),
    problem,
  );
  const agent = agentStepOf(r, canCreateAgent, hasModel, t);
  const later = (id: OptionalStepId): OptionalSetupStep => ({
    id,
    label: t(`steps.${id}`),
    state: r.optional?.[id] === true ? "done" : "todo",
    optional: true,
    ...OPTIONAL_STEPS[id],
    ...(id === "sandbox" && r.sandboxPaused && { reason: t("sandboxPaused") }),
  });
  return { required: [model, agent], optional: optionalStepIdsFor(me).map(later) };
}

/** The setup sidebar's current item for a route: `home`, the step whose page it is, or none. */
export function activeStepOf(pathname: string, steps: SetupStep[]): string {
  if (setupRouteOf(pathname) !== "step") return "home";
  return steps.find((s) => s.href !== undefined && under(pathname, s.href))?.id ?? "";
}

/**
 * The setup home's model description while providers are on but none gives a model: the problem,
 * then what this viewer does about it (fix it on the page {@link noModelsHref} names, or ask who
 * can).
 */
function noModelsDescription(
  r: OrgReadiness,
  v: ModelConfigViewer,
  problem: string,
  t: ReturnType<typeof useTranslations>,
): string {
  const href = noModelsHref(r, v);
  let key: string;
  if (href === "/capabilities/models") key = "noModelsOrgFix";
  else if (href === "/admin/capabilities/models") key = "noModelsAdminFix";
  else if (noModelsWaitsFor(r) === "orgAdmin") key = "noModelsAskOrgAdmin";
  else key = "noModelsAskAdmin";
  return t(`chat.setup.model.${key}`, { problem });
}

function modelStepDescription(
  me: Me,
  readiness: OrgReadiness,
  problem: string | null,
  t: ReturnType<typeof useTranslations>,
): string {
  if (readiness.modelProvider === "ready") return t("chat.setup.model.readyDescription");
  if (problem !== null) return noModelsDescription(readiness, modelConfigViewer(me), problem, t);
  // The platform offers a provider the org can switch on or configure: that is the org admins'
  // work (Settings → Models), never the super admins' deployment work.
  if (readiness.modelProvider === "org_fixable") {
    // "The platform provides models" only when it configured one the org just switches on; when
    // every provider waits for the org's own key, say so (#1226)
    const platformConfigured = readiness.orgFixableProviders.some((p) => !p.needsOrgConfig);
    if (canUpdateOrg(me)) {
      return t(
        platformConfigured
          ? "chat.setup.model.enableDescription"
          : "chat.setup.model.ownKeyDescription",
      );
    }
    return t(
      platformConfigured ? "chat.setup.model.askOrgAdmin" : "chat.setup.model.askOrgAdminOwnKey",
    );
  }
  return setupRoleOf(me) === "superAdmin"
    ? t("chat.setup.model.description")
    : t("chat.setup.model.askAdmin");
}

function modelActionLabel(
  problem: string | null,
  toSwitchOn: boolean,
  t: ReturnType<typeof useTranslations>,
): string {
  if (problem !== null) return t("chat.setup.model.fixAction");
  if (toSwitchOn) return t("chat.setup.model.enableAction");
  return t("chat.setup.model.action");
}

function blockedReasonOf(required: SetupStep[], me: Me): "deployment" | "admin" | null {
  if (required.some((s) => s.state === "todo")) return null;
  if (required.some((s) => s.id === "model" && s.state === "waiting") && canUpdateOrg(me)) {
    return "deployment";
  }
  return "admin";
}

/**
 * The setup home (`/`, the workspace's home, while not ready): the same steps as the setup
 * sidebar ({@link useSetupSteps}: ids, labels, order, states). The required ones in the checklist card
 * (no head: "已完成 n / 2" is the page head's count, drawn by the app frame), each with a
 * description and one thing at the right:
 * the action this viewer may take, or why it waits; then "可以稍后再做" with the optional ones as
 * object rows (icon, label, one sentence). A viewer with nothing to do now is told why
 * (role-specific), with a refresh that re-reads readiness.
 */
export function SetupHome({
  me,
  readiness,
  required,
  optional,
  onRefresh,
  refreshing = false,
}: {
  me: Me;
  readiness: OrgReadiness;
  required: SetupStep[];
  optional: OptionalSetupStep[];
  onRefresh(): void;
  /** The refresh is waiting for the server. */
  refreshing?: boolean;
}) {
  const t = useTranslations();
  const optionalDone = optional.filter((s) => s.state === "done").length;
  const toSwitchOn = readiness.orgFixableProviders.some((p) => p.reason === "not_enabled");
  const problem = useModelProblem(readiness);
  const description: Record<string, string> = {
    model: modelStepDescription(me, readiness, problem, t),
    agent: t("chat.setup.agent.description"),
  };
  const actionLabel: Record<string, string> = {
    model: modelActionLabel(problem, toSwitchOn, t),
    agent: t("chat.setup.agent.action"),
  };
  const actionOf = (s: SetupStep): ReactNode => {
    if (s.state === "done") return undefined;
    if (s.state === "todo" && s.href !== undefined) {
      const href = s.href;
      return (
        <LinkButton variant="primary" href={href}>
          {actionLabel[s.id]}
        </LinkButton>
      );
    }
    // Waiting: only the reason (who acts, or what comes first); the model's problem is already in
    // its description.
    const reason =
      s.id === "model" && problem !== null
        ? t(`setupLayout.model.${waitOf(noModelsWaitsFor(readiness), modelConfigViewer(me))}`)
        : s.reason;
    return (
      <Text variant="small" tone="muted">
        {reason}
      </Text>
    );
  };
  const steps: Step[] = required.map((s) => {
    const action = actionOf(s);
    return {
      label: s.label,
      description: description[s.id] ?? "",
      done: s.state === "done",
      ...(action === undefined ? {} : { action }),
    };
  });
  // Nothing this viewer can do now: an org admin waits for a super admin's model service, anyone
  // else for an org admin.
  const blocked = blockedReasonOf(required, me);
  return (
    <Stack gap={16}>
      <Card>
        <StepList steps={steps} inset="card" />
      </Card>
      {blocked === null ? null : (
        <Stack direction="row" gap={12} align="center">
          <Text tone="muted">
            {blocked === "deployment"
              ? t("setupLayout.waitingDeployment")
              : t("setupLayout.waiting")}
          </Text>
          <Button loading={refreshing} onClick={onRefresh}>
            {t("setupLayout.refresh")}
          </Button>
        </Stack>
      )}
      {optional.length > 0 ? (
        <Stack gap={8}>
          <Text variant="h2">
            {t("home.setup.laterProgress", { done: optionalDone, total: optional.length })}
          </Text>
          <Text variant="prose" tone="muted">
            {t("home.setup.laterFollowUp")}
          </Text>
          <ObjectList label={t("home.setup.later")}>
            {optional.map((s) => {
              const done = s.state === "done";
              return (
                <ObjectRow
                  key={s.id}
                  mark={done ? { icon: "check", tone: "ok" } : { icon: s.icon }}
                  name={s.label}
                  href={s.href}
                  description={s.reason ?? t(`home.setup.laterHint.${s.id}`)}
                  wrapDescription
                  state={{
                    label: t(done ? "home.setup.laterDone" : "home.setup.laterAction"),
                    tone: done ? "ok" : "muted",
                  }}
                />
              );
            })}
          </ObjectList>
        </Stack>
      ) : null}
    </Stack>
  );
}
