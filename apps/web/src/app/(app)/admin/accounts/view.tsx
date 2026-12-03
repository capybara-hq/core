"use client";

import {
  Button,
  Checkbox,
  type Column,
  DataTable,
  Dialog,
  Field,
  Input,
  LinkButton,
  ListPage,
  PersonName,
  Stack,
  StatusMark,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import {
  type AccountPatch,
  type AdminAccount,
  type AdminAccountsPage,
  createAdminAccount,
  erasureReceiptHref,
  isErasureDispositionBlocker,
  requestAccountErasure,
  updateAdminAccount,
} from "../../../../lib/admin";
import { accountErasureQuery, adminAccountsQuery } from "../../../../lib/query/admin";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useAdmin } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/admin/accounts`：部署上的全部账号（超级管理员，ListPage）。新建账号；停用 / 启用；
 * 授予或撤销「超级管理员」。改动前一律二次确认（撤销最后一个超级管理员由内核拒绝，错误显示在确认框里）。
 * The first page comes from the query cache (the layout prefetched it on a first load); "Load
 * more" reads later pages through the cache; a change writes the answered account into them.
 */
/** 待确认的改动。 */
type Pending = { account: AdminAccount; action: "grant" | "revoke" | "disable" | "enable" };

const PATCH: Record<Pending["action"], AccountPatch> = {
  grant: { isSuperAdmin: true },
  revoke: { isSuperAdmin: false },
  disable: { status: "disabled" },
  enable: { status: "active" },
};

type ErasureSelection = { eraseAccount?: string; receipt?: string };

export default function AdminAccountsView(props: ErasureSelection) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminAccounts {...props} />;
}

function AdminAccounts(props: ErasureSelection) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("admin.accounts");
  const read = usePageQuery(adminAccountsQuery());
  const header = { path: [...scope, pw("accounts")], title: t("title") };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <ListPage
        // The "new account" button's slot (it opens a dialog onto the loaded list).
        header={{ path: header.path, title: header.title, loading: { actions: 1 } }}
        loading={{ table: { label: t("title"), columns: accountColumns(t) } }}
      />
    );
  }
  return <Accounts header={header} first={read.data} {...props} />;
}

type T = ReturnType<typeof useTranslations<"admin.accounts">>;

/** The table's columns (the loading table draws the same header). */
const accountColumns = (t: T): Column<AdminAccount>[] => [
  {
    key: "name",
    header: t("columns.name"),
    cell: (a) => <PersonName name={a.displayName} avatarUrl={a.avatarUrl} size={24} />,
  },
  { key: "email", header: t("columns.email"), tone: "muted", cell: (a) => a.email ?? "—" },
  {
    key: "status",
    header: t("columns.status"),
    cell: (a) =>
      a.status === "active" ? (
        <StatusMark status="success" label={t("status.active")} />
      ) : (
        <StatusMark status="cancelled" label={t("status.disabled")} />
      ),
  },
  {
    key: "role",
    header: t("columns.role"),
    cell: (a) => (a.isSuperAdmin ? t("superAdmin") : ""),
  },
];

function Accounts({
  header,
  first,
  eraseAccount,
  receipt,
}: ErasureSelection & {
  header: { path: { label: string; href?: string }[]; title: string };
  first: AdminAccountsPage;
}) {
  const t = useTranslations("admin.accounts");
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  // Later pages belong to the first page they continue (a newer first page starts over).
  const [more, setMore] = useState<{ source: AdminAccountsPage; pages: AdminAccountsPage[] }>({
    source: first,
    pages: [],
  });
  const pages = more.source === first ? more.pages : [];
  const rows = [...first.accounts, ...pages.flatMap((p) => p.accounts)];
  const next = pages.length > 0 ? (pages[pages.length - 1] as AdminAccountsPage).next : first.next;
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [creating, setCreating] = useState(false);
  const firstKey = adminAccountsQuery().queryKey;

  const loadMore = () => {
    if (next === null || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    qc.fetchQuery(adminAccountsQuery(next))
      .then((page) => setMore({ source: first, pages: [...pages, page] }))
      .catch((e: unknown) => setMoreError(errorMessage(e)))
      .finally(() => setLoadingMore(false));
  };

  // The answer is the account as it is now: it replaces that row in the cached first page and in
  // the later pages read so far.
  const replace = (a: AdminAccount) => {
    const swap = (p: AdminAccountsPage) => ({
      ...p,
      accounts: p.accounts.map((r) => (r.id === a.id ? a : r)),
    });
    const nextFirst = swap(first);
    qc.setQueryData<AdminAccountsPage>(firstKey, nextFirst);
    setMore({ source: nextFirst, pages: pages.map(swap) });
  };

  const eraseTarget = first.erasureEnabled && rows.find((a) => a.id === eraseAccount);
  const closeErasure = () => router.replace("/admin/accounts");
  const erase = useAppMutation({
    fn: requestAccountErasure,
    invalidates: () => [keys.deployment().adminAccountsAll(), keys.deployment().platformAuditAll()],
    onSuccess: (result) => {
      qc.setQueryData(accountErasureQuery(result.id).queryKey, result);
      router.replace(`/admin/accounts?erasure=${encodeURIComponent(result.id)}`);
    },
  });
  const columns = accountColumns(t);
  return (
    <ListPage
      header={{
        path: header.path,
        title: header.title,
        count: String(rows.length) + (next === null ? "" : "+"),
        actions: [{ label: t("new"), variant: "primary", onSelect: () => setCreating(true) }],
      }}
    >
      <DataTable
        label={t("title")}
        columns={columns}
        rows={rows}
        rowKey={(a) => a.id}
        state="ready"
        empty={{ title: t("empty") }}
        isDisabled={(a) => a.status === "disabled"}
        rowMenu={(a) => {
          // The kernel refuses to revoke or disable the last active super admin
          // (account.last_super_admin): with the whole list loaded the page knows it and
          // offers neither, so the row has no menu; a partial list leaves it to the kernel.
          const activeAdmins = rows.filter((r) => r.isSuperAdmin && r.status === "active");
          const last =
            next === null && a.isSuperAdmin && a.status === "active" && activeAdmins.length <= 1;
          if (last) return [];
          return [
            a.isSuperAdmin
              ? {
                  label: t("menu.revoke"),
                  onSelect: () => setPending({ account: a, action: "revoke" }),
                }
              : {
                  label: t("menu.grant"),
                  onSelect: () => setPending({ account: a, action: "grant" }),
                },
            a.status === "active"
              ? {
                  label: t("menu.disable"),
                  danger: true,
                  onSelect: () => setPending({ account: a, action: "disable" }),
                }
              : {
                  label: t("menu.enable"),
                  onSelect: () => setPending({ account: a, action: "enable" }),
                },
            ...(first.erasureEnabled
              ? [
                  {
                    label: t("erasure.action"),
                    danger: true,
                    onSelect: () => {
                      erase.reset();
                      router.push(`/admin/accounts?eraseAccount=${encodeURIComponent(a.id)}`);
                    },
                  },
                ]
              : []),
          ];
        }}
        onLoadMore={loadMore}
        hasMore={next !== null}
        loadingMore={loadingMore}
        loadMoreError={moreError}
      />
      {receipt ? (
        <ErasureStatus id={receipt} onClose={closeErasure} />
      ) : eraseTarget ? (
        <Dialog
          open
          danger
          initialFocus="cancel"
          title={t("erasure.confirm", { name: eraseTarget.displayName })}
          onOpenChange={(open) => {
            if (!open && !erase.isPending) closeErasure();
          }}
          footer={
            <>
              <Button variant="ghost" disabled={erase.isPending} onClick={closeErasure}>
                {t("erasure.cancel")}
              </Button>
              <Button
                variant="danger-solid"
                loading={erase.isPending}
                onClick={() => erase.mutate(eraseTarget.id)}
              >
                {t("erasure.action")}
              </Button>
            </>
          }
        >
          <Stack gap={8}>
            <Text variant="prose">{t("erasure.warning")}</Text>
            {erase.error && <FormError message={errorMessage(erase.error)} />}
          </Stack>
        </Dialog>
      ) : eraseAccount ? (
        <Dialog
          open
          title={t("erasure.action")}
          onOpenChange={(open) => {
            if (!open) closeErasure();
          }}
          footer={
            <>
              <Button variant="ghost" onClick={closeErasure}>
                {t("erasure.close")}
              </Button>
              {first.erasureEnabled && next !== null && (
                <Button loading={loadingMore} onClick={loadMore}>
                  {t("erasure.find")}
                </Button>
              )}
            </>
          }
        >
          <Text variant="prose">
            {t(
              !first.erasureEnabled
                ? "erasure.off"
                : next !== null
                  ? "erasure.nextPage"
                  : "erasure.missing",
            )}
          </Text>
          {moreError && <FormError message={moreError} />}
        </Dialog>
      ) : null}
      {pending !== null && (
        <ConfirmDialog
          pending={pending}
          onClose={() => setPending(null)}
          onDone={(a) => {
            replace(a);
            setPending(null);
          }}
          errorMessage={errorMessage}
        />
      )}
      {creating && (
        <CreateDialog
          onClose={() => setCreating(false)}
          onCreated={(a) => {
            // The answer is the new account: it joins the cached first page.
            const nextFirst = { ...first, accounts: [...first.accounts, a] };
            qc.setQueryData<AdminAccountsPage>(firstKey, nextFirst);
            setMore({ source: nextFirst, pages });
            setCreating(false);
          }}
        />
      )}
    </ListPage>
  );
}

/** 停用 / 启用 / 授予 / 撤销超级管理员的二次确认。 */
function ConfirmDialog({
  pending,
  onClose,
  onDone,
  errorMessage,
}: {
  pending: Pending;
  onClose(): void;
  onDone(a: AdminAccount): void;
  errorMessage(e: unknown): string;
}) {
  const t = useTranslations("admin.accounts");
  const tc = useTranslations("common");
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { account, action } = pending;
  const name = account.displayName;
  const danger = action === "revoke" || action === "disable";
  const update = useAppMutation({
    fn: (patch: AccountPatch) => updateAdminAccount(account.id, patch),
    invalidates: () => [keys.deployment().platformAuditAll()],
  });

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const { account: updated } = await update.mutateAsync(PATCH[action]);
      toast.success(t(`done.${action}`, { name }));
      onDone(updated);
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

function ErasureStatus({ id, onClose }: { id: string; onClose(): void }) {
  const t = useTranslations("admin.accounts.erasure");
  const message = useErrorMessage();
  const query = useQuery({
    ...accountErasureQuery(id),
    refetchInterval: (q) => (q.state.error || q.state.data?.stage === "done" ? false : 5000),
  });
  const data = query.data;
  return (
    <Dialog
      open
      title={t("status")}
      footer={
        <Button variant="ghost" onClick={onClose}>
          {t("close")}
        </Button>
      }
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Stack gap={8}>
        {query.error ? (
          <FormError message={message(query.error)} />
        ) : (
          <Text variant="prose">
            {data
              ? t(
                  data.stage === "done"
                    ? "done"
                    : data.blockedReason
                      ? "blocked"
                      : data.stage === "pending"
                        ? "pending"
                        : "running",
                )
              : t("loading")}
          </Text>
        )}
        {!query.error && data?.blockedReason && <Text variant="small">{data.blockedReason}</Text>}
        {!query.error && data?.blockedReason && isErasureDispositionBlocker(data.blockedReason) && (
          <LinkButton href={erasureReceiptHref(id)}>{t("reviewEvidence")}</LinkButton>
        )}
        {data?.scopeBoundaries?.includes("third-party-conversation-content") && (
          <Text variant="prose">{t("thirdPartyContent")}</Text>
        )}
        <Text variant="prose">{t("bookmark")}</Text>
        <Text variant="prose">{t("scope")}</Text>
      </Stack>
    </Dialog>
  );
}

/** 新建本地账号（可同时设为超级管理员）。 */
function CreateDialog({
  onClose,
  onCreated,
}: {
  onClose(): void;
  onCreated(a: AdminAccount): void;
}) {
  const t = useTranslations("admin.accounts.form");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [superAdmin, setSuperAdmin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = login.trim() !== "" && password !== "" && displayName.trim() !== "";
  // The overview counts the accounts; the audit log lists the creation.
  const create = useAppMutation({
    fn: createAdminAccount,
    invalidates: () => [keys.deployment().adminOverview(), keys.deployment().platformAuditAll()],
  });

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const { account } = await create.mutateAsync({
        login: login.trim(),
        password,
        displayName: displayName.trim(),
        ...(email.trim() !== "" && { email: email.trim() }),
        superAdmin,
      });
      toast.success(t("created", { name: account.displayName }));
      onCreated(account);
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
      title={t("title")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button variant="primary" loading={busy} disabled={!valid} onClick={() => void submit()}>
            {t("submit")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        <Field label={t("login")} required>
          <Input value={login} autoComplete="off" onChange={(e) => setLogin(e.target.value)} />
        </Field>
        <Field label={t("password")} required help={t("passwordHelp")}>
          <Input
            type="password"
            value={password}
            autoComplete="new-password"
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Field label={t("displayName")} required>
          <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </Field>
        <Field label={t("email")} optional>
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Checkbox checked={superAdmin} onChange={setSuperAdmin} label={t("superAdmin")} />
        {error !== null && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}
