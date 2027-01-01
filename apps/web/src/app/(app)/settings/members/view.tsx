"use client";

import {
  Badge,
  Button,
  type Column,
  CopyField,
  DataTable,
  DateTime,
  Dialog,
  Field,
  formatDateTime,
  type MenuItem,
  PersonName,
  Select,
  SettingsPage,
  Stack,
  StatusMark,
  Text,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagedCount, usePagedSearch } from "../../../../components/paged-table";
import { MemberBudgetDialog } from "../../../../components/settings/MemberBudgetDialog";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useSession } from "../../../../components/shell/session";
import {
  changeMemberRole,
  createInvitation,
  DEFAULT_INVITATION_HOURS,
  INVITABLE_ROLES,
  INVITATION_HOURS,
  INVITES_PREFIX,
  type InvitableRole,
  type Invitation,
  inviteUrl,
  MEMBER_BLANK,
  type Member,
  type MemberFilters,
  myRole,
  ORG_ROLES,
  type OrgRole,
  removeMember,
  revokeInvitation,
  roleAtLeast,
  transferOwnership,
} from "../../../../lib/members";
import { parseMembersTab } from "../../../../lib/org-capability-tabs";
import type { NoFilters, PagedArgs, PagedUrl } from "../../../../lib/paged-url";
import { keys } from "../../../../lib/query/keys";
import { membersPageQuery } from "../../../../lib/query/members";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePagedQuery } from "../../../../lib/query/paged";
import { invitationsQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useUrlTab } from "../../../../lib/url-tab";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";
import DirectoryView from "./directory-view";

type Pending = { member: Member; action: "remove" | "transfer" };

/**
 * `/settings/members`: the org's members (SettingsPage, group 组织, with the settings sub-nav).
 * Members and up can read it; admins change roles, remove members (confirmed) and invite (a
 * one-time link, revocable); owners also transfer ownership. Anonymous visitor rows (a channel
 * connection's anonymous policy) have a disabled role control, no remove or transfer, and the
 * 「匿名访客」 badge. The UI only hides actions; the kernel decides.
 * Both tables are read page by page (table pagination spec §2.3, no snapshot): the members under
 * the head's name or email search (`?page=&size=&q=`), the invitations newest first under their
 * own names (`?invitesPage=&invitesSize=`); the layout prefetched both pages on a first load (the
 * invitations are a section: a failure draws their table's error state, with a retry).
 * A change invalidates what it changes; a transfer also reads the session again (my role).
 */
export default function MembersView({
  initialTab = "members",
  ...props
}: MembersInitial & { initialTab?: ReturnType<typeof parseMembersTab> }) {
  const directory = useTranslations("orgCapability.directory");
  const [tab, setTab] = useUrlTab(initialTab, parseMembersTab, "members");
  const t = useTranslations("members");
  const ws = useWorkspace({ min: tab === "directory" ? "admin" : "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") {
    if (tab === "directory") return <NoAccess need={ws.need} resource={directory("title")} />;
    return <NoAccess need={ws.need} resource={t("title")} />;
  }
  if (tab === "directory") {
    return <DirectoryView orgId={ws.orgId} onMembers={() => setTab("members")} />;
  }
  return <Members orgId={ws.orgId} {...props} onDirectory={() => setTab("directory")} />;
}

/** The two tables' places in the address: the members' (`?page=&size=&q=`), the invitations'. */
type MembersInitial = { initial: PagedUrl<MemberFilters>; invitesInitial: PagedUrl<NoFilters> };

function Members({
  orgId,
  initial,
  invitesInitial,
  onDirectory,
}: MembersInitial & { orgId: string; onDirectory(): void }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const nav = useOrgSettingsNav();
  const t = useTranslations("members");
  const tr = useTranslations("roles");
  const td = useTranslations("orgCapability.directory");
  const tb = useTranslations("modelBudgets");
  const [budgetMember, setBudgetMember] = useState<Member | null>(null);
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const { me } = useSession();
  const sessionRole = myRole(me);
  // After a transfer this account is an admin, but the session may say owner until it is read
  // again: act as an admin meanwhile (no owner-only actions).
  const [transferredAs, setTransferredAs] = useState<OrgRole>();
  const role: OrgRole | undefined =
    transferredAs !== undefined && sessionRole === transferredAs ? "admin" : sessionRole;
  const manage = roleAtLeast(role, "admin");
  const owner = role === "owner";
  const read = usePagedQuery(
    (args: PagedArgs<MemberFilters>) => membersPageQuery(orgId, args),
    initial,
  );
  const search = usePagedSearch(read, MEMBER_BLANK, t("search"));
  // Replacing the rows can move a different role under the pointer in an open menu.
  const rolesPending = search.search.value.trim() !== read.filters.q.trim() || read.replacingRows;
  const countOf = usePagedCount();
  const [pending, setPending] = useState<Pending | null>(null);
  const [inviting, setInviting] = useState(false);
  const changeRole = useAppMutation({
    fn: (v: { accountId: string; role: OrgRole }) => changeMemberRole(orgId, v.accountId, v.role),
    invalidates: () => [keys.org(orgId).members()],
  });
  if (read.state === "notFound") return <NotFound />;
  if (read.state === "error") return <ErrorFrame reset={read.retry} />;
  const count = countOf(read.answer);
  const header = {
    path: [...scope, pw("settings", "/settings/organization"), pw("members")],
    title: t("title"),
    search: search.search,
    ...(manage
      ? {
          tabs: [
            { id: "members", label: t("title"), onSelect: () => {} },
            { id: "directory", label: td("title"), onSelect: onDirectory },
          ],
          activeTab: "members",
        }
      : {}),
    ...(count !== undefined ? { count } : {}),
    // Members read the list; managing it is for admins (R3: say why it is read-only)
    ...(manage || role === undefined
      ? {}
      : { description: tr("readOnly", { role: t(`roles.${role}`) }) }),
    actions: manage
      ? [{ label: t("invite"), variant: "primary" as const, onSelect: () => setInviting(true) }]
      : [],
  };

  async function change(m: Member, next: OrgRole) {
    if (next === m.role) return;
    try {
      await changeRole.mutateAsync({ accountId: m.account.id, role: next });
      toast.success(t("roleChanged", { name: m.account.displayName, role: t(`roles.${next}`) }));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  /** 能否改这一行的角色：管理员起；不能改匿名访客、自己，改动所有者须是所有者。 */
  const editable = (m: Member) =>
    manage && !m.anonymous && m.account.id !== me.account.id && (owner || m.role !== "owner");

  const identity = (m: Member, showEmail: boolean) => (
    <Stack direction="row" gap={8}>
      <PersonName
        name={m.account.displayName}
        details={{ email: m.account.email ?? null, showEmail }}
        avatarUrl={m.account.avatarUrl}
        size={24}
        {...(m.account.id === me.account.id ? { secondary: `(${t("you")})` } : {})}
      />
      {m.anonymous && <Badge>{t("anonymous")}</Badge>}
    </Stack>
  );
  const columns: Column<Member>[] = [
    {
      key: "name",
      header: t("columns.name"),
      compact: "hidden",
      cell: (m) => identity(m, false),
    },
    {
      key: "identity",
      header: t("columns.name"),
      compact: "title",
      compactOnly: true,
      cell: (m) => identity(m, true),
    },
    {
      key: "email",
      header: t("columns.email"),
      compact: "hidden",
      tone: "muted",
      cell: (m) => m.account.email ?? "—",
    },
    {
      key: "role",
      header: t("columns.role"),
      // The role select is a control: the grouped rows carry it as their trailing cell
      compact: "trailing",
      fit: true,
      interactive: manage,
      cell: (m) =>
        manage ? (
          <Select
            aria-label={t("roleOf", { name: m.account.displayName })}
            value={m.role}
            disabled={rolesPending || !editable(m)}
            onChange={(e) => void change(m, e.target.value as OrgRole)}
            // 授予 owner 只有所有者能做；所有者行总要能显示自己的角色
            options={ORG_ROLES.filter((r) => r !== "owner" || owner || m.role === "owner").map(
              (r) => ({ value: r, label: t(`roles.${r}`) }),
            )}
          />
        ) : (
          t(`roles.${m.role}`)
        ),
    },
    {
      key: "joined",
      fit: true,
      header: t("columns.joined"),
      compact: "hidden",
      tone: "muted",
      cell: (m) => <DateTime value={m.joinedAt} />,
    },
  ];

  const menu = (m: Member): MenuItem[] => {
    const budgetAction = { label: tb("member"), onSelect: () => setBudgetMember(m) };
    if (m.anonymous || m.account.id === me.account.id) return [budgetAction];
    return [
      budgetAction,
      ...(owner && m.role !== "owner"
        ? [
            {
              label: t("menu.transfer"),
              onSelect: () => setPending({ member: m, action: "transfer" }),
            },
          ]
        : []),
      ...(owner || m.role !== "owner"
        ? [
            {
              label: t("menu.remove"),
              danger: true,
              onSelect: () => setPending({ member: m, action: "remove" }),
            },
          ]
        : []),
    ];
  };

  return (
    <SettingsPage nav={nav} activeNav="members" header={header}>
      <Stack gap={24}>
        <DataTable
          label={t("title")}
          compactLabels="columns"
          columns={columns}
          rows={read.rows}
          {...(read.state === "ready" ? { paging: read.paging } : {})}
          rowKey={(m) => m.account.id}
          rowLabel={(m) => m.account.displayName}
          state={read.state === "ready" ? "ready" : "loading"}
          empty={{ title: t("empty") }}
          {...(read.filtered
            ? { noResults: { description: t("noMatch"), onClear: search.clear } }
            : {})}
          {...(manage ? { rowMenu: menu } : {})}
        />
        {manage && (
          <Invitations
            orgId={orgId}
            initial={invitesInitial}
            inviting={inviting}
            setInviting={setInviting}
          />
        )}
      </Stack>
      {manage && budgetMember && (
        <MemberBudgetDialog
          orgId={orgId}
          member={budgetMember}
          onClose={() => setBudgetMember(null)}
        />
      )}
      {pending !== null && (
        <ConfirmDialog
          orgId={orgId}
          pending={pending}
          onClose={() => setPending(null)}
          onDone={() => {
            // After a transfer this account is an admin: shown at once (the session is read again)
            if (pending.action === "transfer") setTransferredAs(sessionRole);
            setPending(null);
          }}
        />
      )}
    </SettingsPage>
  );
}

/** 移出 / 转让所有权的二次确认；内核错误（如最后一个所有者）显示在确认框里。 */
function ConfirmDialog({
  orgId,
  pending,
  onClose,
  onDone,
}: {
  orgId: string;
  pending: Pending;
  onClose(): void;
  onDone(): void;
}) {
  const t = useTranslations("members");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { member, action } = pending;
  const qc = useQueryClient();
  const remove = useAppMutation({
    fn: (accountId: string) => removeMember(orgId, accountId),
    invalidates: () => [keys.org(orgId).members()],
  });
  // A transfer changes my role too: the session (`/me`) is read again.
  const transfer = useAppMutation({
    fn: (accountId: string) => transferOwnership(orgId, accountId),
    invalidates: () => [keys.org(orgId).members()],
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.account("self").me() }),
  });
  const name = member.account.displayName;
  const danger = action === "remove";

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      if (action === "remove") {
        await remove.mutateAsync(member.account.id);
        toast.success(t("removed", { name }));
      } else {
        await transfer.mutateAsync(member.account.id);
        toast.success(t("transferred", { name }));
      }
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t(`confirm.${action}Title`, { name })}
      danger={danger}
      initialFocus="cancel"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button
            variant={danger ? "danger-solid" : "primary"}
            loading={busy}
            onClick={() => void confirm()}
          >
            {t(`confirm.${action}`)}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text variant="prose">{t(`confirm.${action}Hint`, { name })}</Text>
        {error !== null && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}

function invitationStatusMark(status: Invitation["status"]) {
  if (status === "pending") return "waiting";
  if (status === "accepted") return "success";
  return "cancelled";
}

/** Invitations table (admins): status, expiry; pending ones can be revoked. */
function Invitations({
  orgId,
  initial,
  inviting,
  setInviting,
}: {
  orgId: string;
  initial: PagedUrl<NoFilters>;
  inviting: boolean;
  setInviting(v: boolean): void;
}) {
  const timeZone = useTimeZone();
  const t = useTranslations("members");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  // Newest first, beside the members table: its own names in the address (`invitesPage`, …)
  const read = usePagedQuery(
    (args: PagedArgs<NoFilters>) => invitationsQuery(orgId, args),
    initial,
    { prefix: INVITES_PREFIX },
  );
  const revokeOne = useAppMutation({
    fn: (id: string) => revokeInvitation(orgId, id),
    invalidates: () => [keys.org(orgId).invitations()],
  });

  async function revoke(inv: Invitation) {
    try {
      await revokeOne.mutateAsync(inv.id);
      toast.success(t("invitations.revoked"));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  const columns: Column<Invitation>[] = [
    {
      key: "role",
      fit: true,
      header: t("invitations.columns.role"),
      compact: "title",
      cell: (i) => t(`roles.${i.role}`),
    },
    {
      key: "status",
      fit: true,
      header: t("invitations.columns.status"),
      compact: "trailing",
      cell: (i) => (
        <StatusMark
          status={invitationStatusMark(i.status)}
          label={t(`invitations.status.${i.status}`)}
        />
      ),
    },
    {
      key: "created",
      fit: true,
      header: t("invitations.columns.created"),
      compact: "subtitle",
      tone: "muted",
      cell: (i) => <DateTime value={i.createdAt} />,
    },
    {
      key: "expires",
      fit: true,
      header: t("invitations.columns.expires"),
      compact: "meta",
      tone: "muted",
      cell: (i) => <DateTime value={i.expiresAt} />,
    },
  ];

  let tableState: "ready" | "loading" | "error" = "error";
  if (read.state === "ready") tableState = "ready";
  else if (read.state === "loading") tableState = "loading";

  return (
    <Stack gap={8}>
      <Text variant="h2" as="h2">
        {t("invitations.title")}
      </Text>
      <DataTable
        label={t("invitations.title")}
        compactLabels="fields"
        columns={columns}
        rows={read.rows}
        {...(read.state === "ready" ? { paging: read.paging } : {})}
        rowKey={(i) => i.id}
        rowLabel={(i) =>
          `${t(`roles.${i.role}`)} · ${formatDateTime(i.createdAt, "full", timeZone)}`
        }
        state={tableState}
        error={{ code: read.code || "unknown", onRetry: read.retry }}
        empty={{ title: t("invitations.empty") }}
        rowMenu={(i) =>
          i.status === "pending"
            ? [{ label: t("invitations.revoke"), danger: true, onSelect: () => void revoke(i) }]
            : []
        }
      />
      {inviting && <InviteDialog orgId={orgId} onClose={() => setInviting(false)} />}
    </Stack>
  );
}

/** 新建邀请：选角色与有效期 → 生成后显示可复制的链接（令牌只返回这一次）。 */
function InviteDialog({ orgId, onClose }: { orgId: string; onClose(): void }) {
  const t = useTranslations("members");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const { me } = useSession();
  const actor = myRole(me);
  const [role, setRole] = useState<InvitableRole>("member");
  const [hours, setHours] = useState<number>(DEFAULT_INVITATION_HOURS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const invite = useAppMutation({
    fn: (v: { role: InvitableRole; expiresInHours: number }) => createInvitation(orgId, v),
    invalidates: () => [keys.org(orgId).invitations()],
  });

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const { token } = await invite.mutateAsync({ role, expiresInHours: hours });
      setLink(inviteUrl(window.location.origin, token));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("inviteDialog.title")}
      footer={
        link === null ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              {tc("cancel")}
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void create()}>
              {t("inviteDialog.create")}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onClose}>
            {t("inviteDialog.done")}
          </Button>
        )
      }
    >
      {link === null ? (
        <Stack gap={12}>
          <Field label={t("inviteDialog.role")} help={t("inviteDialog.roleHelp")}>
            <Select
              value={role}
              onChange={(e) => setRole(e.target.value as InvitableRole)}
              // 不能邀请比自己高的角色（内核同样拒绝）
              options={INVITABLE_ROLES.filter((r) => roleAtLeast(actor, r)).map((r) => ({
                value: r,
                label: t(`roles.${r}`),
              }))}
            />
          </Field>
          <Field label={t("inviteDialog.expires")}>
            <Select
              value={String(hours)}
              onChange={(e) => setHours(Number(e.target.value))}
              options={INVITATION_HOURS.map((h) => ({
                value: String(h),
                label: t(`inviteDialog.hours.${h}`),
              }))}
            />
          </Field>
          {error !== null && <FormError message={error} />}
        </Stack>
      ) : (
        <CopyField label={t("inviteDialog.link")} value={link} help={t("inviteDialog.linkHelp")} />
      )}
    </Dialog>
  );
}
