"use client";

import {
  Button,
  Checkbox,
  type Column,
  DataTable,
  Dialog,
  Field,
  Input,
  ListPage,
  PersonName,
  Stack,
  StatusMark,
  Text,
  TextLink,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagedCount } from "../../../../components/paged-table";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useDestructiveStepUp } from "../../../../components/use-destructive-step-up";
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
import type { NoFilters, PagedUrl } from "../../../../lib/paged-url";
import { accountErasureQuery, adminAccountsQuery } from "../../../../lib/query/admin";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { type PagedQuery, usePagedQuery } from "../../../../lib/query/paged";
import { useAdmin } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/admin/accounts`：部署上的全部账号（超级管理员，ListPage）。新建账号；停用 / 启用；
 * 授予或撤销「超级管理员」。改动前一律二次确认（撤销最后一个超级管理员由内核拒绝，错误显示在确认框里）。
 * Read page by page, newest first (table pagination spec §2.3, no snapshot: rows are edited in
 * place): Pagination from 600, the rows' end below; the page and size live in the address
 * (`?page=&size=`; `initial` is what the server props read) and the layout prefetched that page
 * on a first load. A change writes the answered account into every cached page.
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
type Props = ErasureSelection & { initial: PagedUrl<NoFilters> };

export default function AdminAccountsView(props: Props) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminAccounts {...props} />;
}

function AdminAccounts(props: Props) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("admin.accounts");
  const p = usePagedQuery(adminAccountsQuery, props.initial);
  const header = {
    path: [...scope, pw("accounts")],
    title: t("title"),
    description: t("description"),
  };
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;
  if (p.state === "loading" || p.answer === undefined) {
    return (
      <ListPage
        // The "new account" button's slot (it opens a dialog onto the loaded list).
        header={{
          path: header.path,
          title: header.title,
          description: header.description,
          loading: { actions: 1 },
        }}
        loading={{ table: { label: t("title"), columns: accountColumns(t) } }}
      />
    );
  }
  return <Accounts header={header} p={p} answer={p.answer} {...props} />;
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
    minWidth: 108,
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
    minWidth: 128,
    cell: (a) => (a.isSuperAdmin ? t("superAdmin") : t("standardAccount")),
  },
];

/**
 * The address with one param set or removed, the paging and other params kept (read in an event
 * handler, never during render: web-ssr-location).
 */
function hrefWith(changes: Record<string, string | null>): string {
  const q = new URLSearchParams(window.location.search);
  for (const key of ["reauthAttempt", "reauth", "error"]) q.delete(key);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) q.delete(name);
    else q.set(name, value);
  }
  const s = q.toString();
  return s === "" ? "/admin/accounts" : `/admin/accounts?${s}`;
}

function Accounts({
  header,
  p,
  answer,
  eraseAccount,
  receipt,
}: Props & {
  header: { path: { label: string; href?: string }[]; title: string; description: string };
  p: PagedQuery<AdminAccount, NoFilters, AdminAccountsPage>;
  answer: AdminAccountsPage;
}) {
  const t = useTranslations("admin.accounts");
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const toast = useToast();
  const countOf = usePagedCount();
  const rows = p.rows;
  const erasureEnabled = answer.erasureEnabled === true;
  // Every account is shown: page 1 holds them all
  const whole = p.paging.page === 1 && answer.total <= rows.length;
  const [pending, setPending] = useState<Pending | null>(null);
  const [creating, setCreating] = useState(false);
  const [eraseError, setEraseError] = useState<string>();

  // The answer is the account as it is now: it replaces that row in every cached page.
  const replace = (a: AdminAccount) => {
    qc.setQueriesData<AdminAccountsPage>(
      { queryKey: keys.deployment().adminAccountsAll() },
      (page) =>
        page === undefined
          ? page
          : { ...page, items: page.items.map((r) => (r.id === a.id ? a : r)) },
    );
  };

  const eraseTarget = erasureEnabled && rows.find((a) => a.id === eraseAccount);
  const closeErasure = () => router.replace(hrefWith({ eraseAccount: null, erasure: null }));
  const erase = useAppMutation({
    fn: requestAccountErasure,
    invalidates: () => [keys.deployment().adminAccountsAll(), keys.deployment().platformAuditAll()],
    onSuccess: (result) => {
      qc.setQueryData(accountErasureQuery(result.id).queryKey, result);
      router.replace(hrefWith({ eraseAccount: null, erasure: result.id }));
    },
  });
  const eraseStepUp = useDestructiveStepUp({
    path: "/admin/accounts",
    operation: "account-erasure",
    searchKeys: ["page", "size", "eraseAccount"],
    run: async (id) => {
      setEraseError(undefined);
      await erase.mutateAsync(id);
    },
    onError: setEraseError,
  });
  const disable = useAppMutation({
    fn: (id: string) => updateAdminAccount(id, PATCH.disable),
    invalidates: () => [keys.deployment().platformAuditAll()],
    onSuccess: ({ account }) => {
      replace(account);
      setPending(null);
      toast.success(t("done.disable", { name: account.displayName }));
    },
  });
  const disableStepUp = useDestructiveStepUp({
    path: "/admin/accounts",
    operation: "account-disable",
    searchKeys: ["page", "size"],
    run: async (id) => {
      await disable.mutateAsync(id);
    },
    onError: (message) => toast.error(message),
  });
  const hasNext = p.paging.hasNext === true;
  const columns = accountColumns(t);
  const count = countOf(answer);
  let erasureMissingText: string;
  if (!erasureEnabled) erasureMissingText = t("erasure.off");
  else if (hasNext) erasureMissingText = t("erasure.nextPage");
  else erasureMissingText = t("erasure.missing");

  let erasureDialog: ReactNode = null;
  if (receipt) {
    erasureDialog = <ErasureStatus id={receipt} onClose={closeErasure} />;
  } else if (eraseTarget) {
    erasureDialog = (
      <Dialog
        open={eraseStepUp.dialog === null}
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
              onClick={() => void eraseStepUp.submit(eraseTarget.id)}
            >
              {t("erasure.action")}
            </Button>
          </>
        }
      >
        <Stack gap={8}>
          <Text variant="prose">{t("erasure.warning")}</Text>
          {eraseError !== undefined && <FormError message={eraseError} />}
        </Stack>
      </Dialog>
    );
  } else if (eraseAccount) {
    erasureDialog = (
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
            {erasureEnabled && hasNext && (
              <Button
                loading={p.paging.loading === true}
                onClick={() => p.paging.onPage(p.paging.page + 1)}
              >
                {t("erasure.find")}
              </Button>
            )}
          </>
        }
      >
        <Text variant="prose">{erasureMissingText}</Text>
        {p.paging.error && <FormError message={p.paging.error.message ?? ""} />}
      </Dialog>
    );
  }
  return (
    <ListPage
      header={{
        path: header.path,
        title: header.title,
        description: header.description,
        ...(count !== undefined ? { count } : {}),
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
        paging={p.paging}
        rowMenu={(a) => {
          // The kernel refuses to revoke or disable the last active super admin
          // (account.last_super_admin): with every account shown the page knows it and offers
          // neither, so the row has no menu; one page of many leaves it to the kernel.
          const activeAdmins = rows.filter((r) => r.isSuperAdmin && r.status === "active");
          const last = whole && a.isSuperAdmin && a.status === "active" && activeAdmins.length <= 1;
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
            ...(erasureEnabled
              ? [
                  {
                    label: t("erasure.action"),
                    danger: true,
                    onSelect: () => {
                      setEraseError(undefined);
                      router.push(hrefWith({ eraseAccount: a.id, erasure: null }));
                    },
                  },
                ]
              : []),
          ];
        }}
      />
      {eraseStepUp.dialog}
      {disableStepUp.dialog}
      {erasureDialog}
      {eraseTarget === undefined && eraseError !== undefined && <FormError message={eraseError} />}
      {pending !== null && disableStepUp.dialog === null && (
        <ConfirmDialog
          pending={pending}
          onDisable={disableStepUp.submit}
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
          onCreated={() => {
            // The new account is the newest: every page moves, so they are read again.
            void qc.invalidateQueries({ queryKey: keys.deployment().adminAccountsAll() });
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
  onDisable,
  errorMessage,
}: {
  pending: Pending;
  onClose(): void;
  onDone(a: AdminAccount): void;
  onDisable(id: string): Promise<void>;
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
      if (action === "disable") {
        await onDisable(account.id);
        return;
      }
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
  let statusText: string;
  if (!data) statusText = t("loading");
  else if (data.stage === "done") statusText = t("done");
  else if (data.blockedReason) statusText = t("blocked");
  else if (data.stage === "pending") statusText = t("pending");
  else statusText = t("running");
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
          <Text variant="prose">{statusText}</Text>
        )}
        {!query.error && data?.blockedReason && <Text variant="small">{data.blockedReason}</Text>}
        {!query.error && data?.blockedReason && isErasureDispositionBlocker(data.blockedReason) && (
          <TextLink href={erasureReceiptHref(id)}>{t("reviewEvidence")}</TextLink>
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
