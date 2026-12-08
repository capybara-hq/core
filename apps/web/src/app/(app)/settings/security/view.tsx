"use client";

import {
  Button,
  Callout,
  CheckList,
  type Column,
  DataTable,
  Dialog,
  Field,
  FormSection,
  LinkButton,
  Select,
  SettingsPage,
  Stack,
  Text,
  Textarea,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { PROFILE_KEY } from "../../../../components/conversation/PermissionPicker";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { ApiClientError } from "../../../../lib/api";
import {
  type OrgSecurityPatch,
  type OrgToolPolicy,
  type ProjectReach,
  type SecurityTool,
  updateOrgSecurity,
} from "../../../../lib/org-security";
import type { NoFilters, PagedArgs, PagedUrl } from "../../../../lib/paged-url";
import type { PermissionProfile } from "../../../../lib/permissions";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePagedQuery } from "../../../../lib/query/paged";
import { orgSecurityQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

const POLICIES = ["allow", "ask", "deny"] as const;
const REACH = ["workspace", "paths", "machine"] as const;

/**
 * `/settings/security` (org admins): the org's security ceilings and its tool policies, the tools
 * read page by page by tool key (table pagination spec §2.3, no snapshot; `?page=&size=`, the
 * layout prefetched that page on a first load). Edits on several pages stay in one draft.
 */
export default function SecuritySettingsView({ initial }: { initial: PagedUrl<NoFilters> }) {
  const workspace = useWorkspace({ min: "admin" });
  if (workspace.kind === "noAccess") return <NoAccess need={workspace.need} />;
  if (workspace.kind !== "ok") return null;
  return <SecuritySettings key={workspace.orgId} orgId={workspace.orgId} initial={initial} />;
}

type Confirmation = {
  confirmation: string;
  affected: { toolKey: string; agents: { id: string; name: string }[] }[];
};

function SecuritySettings({ orgId, initial }: { orgId: string; initial: PagedUrl<NoFilters> }) {
  const t = useTranslations("orgSecurity");
  const scope = usePagePath("org");
  const word = usePathWord("org");
  const path = [...scope, word("settings", "/settings/organization"), { label: t("title") }];
  const nav = useOrgSettingsNav();
  const profiles = useTranslations("chat.permission.profile");
  const toast = useToast();
  const queryClient = useQueryClient();
  const read = usePagedQuery(
    (args: PagedArgs<NoFilters>) => orgSecurityQuery(orgId, args),
    initial,
  );
  const [draft, setDraft] = useState<OrgSecurityPatch>();
  const [gitText, setGitText] = useState<string>();
  const [review, setReview] = useState<Confirmation>();
  const update = useAppMutation({
    fn: (patch: OrgSecurityPatch) => updateOrgSecurity(orgId, patch),
    invalidates: () => [keys.org(orgId).all],
  });

  const discard = () => {
    setDraft(undefined);
    setGitText(undefined);
    setReview(undefined);
  };
  if (read.state === "notFound") return <NotFound />;
  if (read.state === "error") return <ErrorFrame reset={read.retry} />;
  if (read.state !== "ready" || read.answer === undefined)
    return (
      <SettingsPage
        header={{ path, title: t("title") }}
        nav={nav}
        activeNav="security"
        loading={{
          sections: [
            { title: t("tools"), description: t("toolHelp"), items: [{ lines: 1 }, { lines: 1 }] },
            { title: t("profiles"), description: t("profileHelp"), fields: 1 },
            { title: t("reach"), description: t("reachHelp"), fields: 1 },
          ],
        }}
      />
    );

  const data = read.answer;
  const change = (fn: (previous: OrgSecurityPatch) => OrgSecurityPatch) =>
    setDraft((previous) => fn(previous ?? { expectedRevision: data.revision }));
  const stale = draft !== undefined && draft.expectedRevision !== data.revision;
  const activeProfiles =
    draft?.allowedProfiles === undefined ? data.allowedProfiles.configured : draft.allowedProfiles;
  const currentReach =
    draft?.projectReach === undefined ? data.projectReach.configured : draft.projectReach;
  const desiredTargets = new Set(
    (gitText ?? data.gitPushDenials.join("\n"))
      .split("\n")
      .map((entry) =>
        entry
          .trim()
          .replace(/\.git$/i, "")
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  const gitPush = [
    ...[...desiredTargets]
      .filter((target) => !data.gitPushDenials.includes(target))
      .map((target) => ({ target, denied: true })),
    ...data.gitPushDenials
      .filter((target) => !desiredTargets.has(target))
      .map((target) => ({ target, denied: false })),
  ];
  const invalidTargets = [...desiredTargets].some(
    (target) =>
      target !== "*" &&
      (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(target) ||
        target.split("/").some((segment) => segment === "." || segment === "..")),
  );
  const edits =
    (draft?.tools?.length ?? 0) +
    gitPush.length +
    Number(draft?.allowedProfiles !== undefined) +
    Number(draft?.projectReach !== undefined);
  const busy = update.isPending;
  const loadCurrent = async () => {
    discard();
    await queryClient.invalidateQueries({ queryKey: keys.org(orgId).orgSecurity() });
  };

  async function save(confirmation?: string) {
    if (!draft || stale || invalidTargets) return;
    try {
      await update.mutateAsync({
        ...draft,
        ...(confirmation && { confirmation }),
        ...(gitPush.length && { gitPush }),
      });
      discard();
      toast.success(t("saved"));
    } catch (error) {
      if (error instanceof ApiClientError && error.code === "org.security_confirmation_required") {
        setReview(error.rawDetails[0] as Confirmation);
      } else if (
        error instanceof ApiClientError &&
        error.code === "org.security_revision_conflict"
      ) {
        toast.error(t("stale"));
        await queryClient.invalidateQueries({ queryKey: keys.org(orgId).orgSecurity() });
      } else {
        toast.error(t("saveError"));
      }
    }
  }

  function policyCell(row: SecurityTool, field: "policy" | "unattendedPolicy") {
    const value =
      draft?.tools?.find(({ toolKey }) => toolKey === row.toolKey)?.[field] ?? row[field];
    return (
      <Select
        aria-label={t("toolPolicy", { tool: row.toolKey, policy: t(field) })}
        value={value}
        disabled={busy || stale}
        options={POLICIES.map((policy) => ({ value: policy, label: t(policy) }))}
        onChange={(event) =>
          change((previous) => {
            const existing = previous.tools?.find(({ toolKey }) => toolKey === row.toolKey);
            const next = {
              toolKey: row.toolKey,
              policy: existing?.policy ?? row.policy,
              unattendedPolicy: existing?.unattendedPolicy ?? row.unattendedPolicy,
              [field]: event.target.value as OrgToolPolicy,
            };
            const others = (previous.tools ?? []).filter(({ toolKey }) => toolKey !== row.toolKey);
            return {
              ...previous,
              tools:
                next.policy === row.policy && next.unattendedPolicy === row.unattendedPolicy
                  ? others
                  : [...others, next],
            };
          })
        }
      />
    );
  }

  const columns: Column<SecurityTool>[] = [
    {
      key: "tool",
      header: t("tools"),
      compact: "title",
      wrap: true,
      cell: (row) =>
        row.defaultPolicy === undefined ? (
          <Text pre>{row.toolKey}</Text>
        ) : (
          <Stack gap={4}>
            <Text pre>{row.toolKey}</Text>
            <Text variant="small" tone="muted">
              {t(row.defaultPolicy === "allow" ? "toolDefaultAllow" : "toolDefaultAsk")}
            </Text>
          </Stack>
        ),
    },
    {
      key: "source",
      header: t("source"),
      fit: true,
      compact: "meta",
      cell: (row) => t(row.source),
    },
    {
      key: "policy",
      header: t("policy"),
      width: 152,
      compact: "meta",
      cell: (row) => policyCell(row, "policy"),
    },
    {
      key: "unattendedPolicy",
      header: t("unattendedPolicy"),
      width: 152,
      compact: "meta",
      cell: (row) => policyCell(row, "unattendedPolicy"),
    },
  ];
  const profileChoices = (activeProfiles ?? data.allowedProfiles.platform).filter((profile) =>
    data.allowedProfiles.platform.includes(profile),
  );

  return (
    <SettingsPage
      header={{ path, title: t("title") }}
      nav={nav}
      activeNav="security"
      actionRow={{
        unsaved: edits,
        cancel: { label: t("discard"), onSelect: discard, disabled: busy },
        primary: {
          label: t("save"),
          onSelect: () => void save(),
          loading: busy,
          disabled: stale || invalidTargets || edits === 0,
        },
      }}
    >
      {stale && (
        <Callout tone="warn" action={{ label: t("reload"), onSelect: () => void loadCurrent() }}>
          {t("stale")}
        </Callout>
      )}
      <FormSection id="org-security-tools" title={t("tools")} description={t("toolHelp")} flush>
        <DataTable
          columns={columns}
          rows={read.rows}
          rowKey={(row) => row.toolKey}
          label={t("tools")}
          empty={{ title: t("empty") }}
          paging={read.paging}
        />
      </FormSection>
      <FormSection id="org-security-profiles" title={t("profiles")} description={t("profileHelp")}>
        <Stack gap={8}>
          <CheckList
            label={t("profiles")}
            title={t("profiles")}
            rows={data.allowedProfiles.platform.map((profile) => ({
              id: profile,
              title: profiles(PROFILE_KEY[profile]),
              checked: profileChoices.includes(profile),
              disabled: profile === "request-approval" || busy || stale,
            }))}
            onCheck={(id, checked) =>
              change((previous) => ({
                ...previous,
                allowedProfiles: checked
                  ? [...profileChoices, id as PermissionProfile]
                  : profileChoices.filter((profile) => profile !== id),
              }))
            }
          />
          <Button
            disabled={activeProfiles === null || busy || stale}
            onClick={() => change((previous) => ({ ...previous, allowedProfiles: null }))}
          >
            {t("inherit")}
          </Button>
        </Stack>
      </FormSection>
      <FormSection id="org-security-reach" title={t("reach")} description={t("reachHelp")}>
        <Stack gap={8}>
          <Field
            label={t("reach")}
            help={t("effectiveReach", {
              reach: t(data.projectReach.effective),
              platform: t(data.projectReach.platform),
            })}
          >
            <Select
              disabled={busy || stale}
              value={currentReach ?? "inherit"}
              options={[
                { value: "inherit", label: t("inherit") },
                ...REACH.filter(
                  (reach) => REACH.indexOf(reach) <= REACH.indexOf(data.projectReach.platform),
                ).map((reach) => ({ value: reach, label: t(reach) })),
              ]}
              onChange={({ target: { value } }) =>
                change((previous) => ({
                  ...previous,
                  projectReach: value === "inherit" ? null : (value as ProjectReach),
                }))
              }
            />
          </Field>
          <LinkButton href="/settings/sandbox">{t("network")}</LinkButton>
        </Stack>
      </FormSection>
      <FormSection id="org-security-git" title={t("git")} description={t("gitHelp")}>
        <Field label={t("git")} {...(invalidTargets && { error: t("gitInvalid") })}>
          <Textarea
            rows={4}
            disabled={busy || stale}
            value={gitText ?? data.gitPushDenials.join("\n")}
            onChange={(event) => {
              setGitText(event.target.value);
              change((previous) => previous);
            }}
          />
        </Field>
      </FormSection>
      {review && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setReview(undefined);
          }}
          title={t("affected")}
          footer={
            <Button disabled={busy || stale} onClick={() => void save(review.confirmation)}>
              {t("confirm")}
            </Button>
          }
        >
          <Stack gap={8}>
            {review.affected.map(({ toolKey, agents }) => (
              <Text key={toolKey}>
                {t("affectedList", {
                  tool: toolKey,
                  names: agents.map((agent) => agent.name).join(", "),
                })}
              </Text>
            ))}
          </Stack>
        </Dialog>
      )}
    </SettingsPage>
  );
}
