"use client";

import {
  Button,
  type Column,
  DataTable,
  DateTime,
  Dialog,
  Field,
  Input,
  type MenuItem,
  SecretReveal,
  Select,
  SettingsPage,
  Stack,
  StatusMark,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { ReauthenticateDialog } from "../../../../components/ReauthenticateDialog";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter, useSearchParams } from "../../../../i18n/navigation";
import { useClientPaging } from "../../../../lib/client-paging";
import { type OrgRole, roleAtLeast } from "../../../../lib/members";
import {
  createServiceToken,
  revokeServiceToken,
  SERVICE_TOKEN_ROLES,
  type ServiceToken,
  type ServiceTokenRole,
} from "../../../../lib/orgs";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { serviceTokensQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import {
  reauthenticationMethods,
  saveReauthContinuation,
  takeReauthContinuation,
} from "../../../../lib/reauthentication";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/settings/tokens`: the org's service tokens (SettingsPage, group 组织; `org.tokens.manage`,
 * org admins): list, create (a role up to the actor's, optional expiry; the token is shown once)
 * and revoke after a confirmation. From the query cache (the layout prefetched it on a first load);
 * a change invalidates the tokens.
 */
const EXPIRY_DAYS = ["never", "30", "90", "365"] as const;
type Expiry = (typeof EXPIRY_DAYS)[number];
type TokenRequest = Parameters<typeof createServiceToken>[1];
type TokenDraft = { request: TokenRequest; expiry: Expiry };
const TOKENS_PATH = "/settings/tokens";

/** Pagination is the only service-token page state that survives a reauthentication round trip. */
function tokenContinuationSearch(search?: string): string {
  const params = new URLSearchParams(search);
  const allowed = new URLSearchParams();
  for (const key of ["page", "size"]) {
    const value = params.get(key);
    if (value !== null) allowed.set(key, value);
  }
  return allowed.toString();
}

function readTokenDraft(value: unknown): TokenDraft | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { request, expiry } = value as Partial<TokenDraft>;
  if (
    !request ||
    typeof request.name !== "string" ||
    !SERVICE_TOKEN_ROLES.includes(request.role) ||
    (request.expiresAt !== undefined && typeof request.expiresAt !== "string") ||
    expiry === undefined ||
    !EXPIRY_DAYS.includes(expiry)
  ) {
    return undefined;
  }
  return {
    request: {
      name: request.name,
      role: request.role,
      ...(request.expiresAt !== undefined && { expiresAt: request.expiresAt }),
    },
    expiry,
  };
}

export default function TokensView() {
  const t = useTranslations("tokens");
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} resource={t("title")} />;
  return (
    <Tokens
      key={`${ws.me.account.id}:${ws.orgId}`}
      orgId={ws.orgId}
      actor={ws.role}
      accountId={ws.me.account.id}
    />
  );
}

function Tokens({ orgId, actor, accountId }: { orgId: string; actor: OrgRole; accountId: string }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("tokens");
  const tr = useTranslations("members.roles");
  const nav = useOrgSettingsNav();
  const read = usePageQuery(serviceTokensQuery(orgId));
  const paged = useClientPaging(read.kind === "ready" ? read.data.tokens : []);
  const [creating, setCreating] = useState<{ draft?: TokenDraft }>();
  const [reauthFailed, setReauthFailed] = useState(false);
  const r = useTranslations("reauthentication");
  const router = useRouter();
  const handled = useRef<string>(undefined);
  const params = useSearchParams();
  const reauthAttempt = params.get("reauthAttempt");
  const reauthSucceeded = params.get("reauth") === "ok" && !params.has("error");
  const search = tokenContinuationSearch(params.toString());
  useEffect(() => {
    if (reauthAttempt === null || handled.current === reauthAttempt) return;
    handled.current = reauthAttempt;
    const saved = takeReauthContinuation(reauthAttempt, { accountId, orgId, path: TOKENS_PATH });
    const query = tokenContinuationSearch(saved?.search);
    router.replace(query === "" ? TOKENS_PATH : `${TOKENS_PATH}?${query}`);
    if (saved === undefined) return;
    const draft = readTokenDraft(saved.draft);
    if (reauthSucceeded && draft !== undefined) setCreating({ draft });
    else setReauthFailed(true);
  }, [accountId, orgId, reauthAttempt, reauthSucceeded, router]);
  const [revoking, setRevoking] = useState<ServiceToken | null>(null);
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const columns: Column<ServiceToken>[] = [
    { key: "name", header: t("columns.name"), compact: "title", cell: (r) => r.name },
    {
      key: "role",
      header: t("columns.role"),
      compact: "subtitle",
      cell: (r) => (r.role === null ? "—" : tr(r.role)),
    },
    {
      key: "created",
      header: t("columns.created"),
      compact: "hidden",
      tone: "muted",
      cell: (r) => <DateTime value={r.createdAt} />,
    },
    {
      key: "expires",
      header: t("columns.expires"),
      compact: "trailing",
      tone: "muted",
      cell: (r) => {
        if (r.expiresAt === null) return t("noExpiry");
        if (Date.parse(r.expiresAt) <= Date.now()) {
          return <StatusMark status="cancelled" label={t("expired")} />;
        }
        return <DateTime value={r.expiresAt} />;
      },
    },
    {
      key: "lastUsed",
      header: t("columns.lastUsed"),
      compact: "meta",
      tone: "muted",
      cell: (r) => (r.lastUsedAt === null ? t("neverUsed") : <DateTime value={r.lastUsedAt} />),
    },
  ];
  const menu = (r: ServiceToken): MenuItem[] => [
    { label: t("revoke"), danger: true, onSelect: () => setRevoking(r) },
  ];
  return (
    <SettingsPage
      header={{
        path: [...scope, pw("settings", "/settings/organization"), pw("tokens")],
        title: t("title"),
        description: t("description"),
        actions: [
          {
            label: t("create"),
            variant: "primary",
            onSelect: () => {
              setReauthFailed(false);
              setCreating({});
            },
          },
        ],
      }}
      nav={nav}
      activeNav="tokens"
    >
      <DataTable
        label={t("title")}
        columns={columns}
        rows={paged.rows}
        paging={paged.paging}
        rowKey={(r) => r.id}
        rowLabel={(r) => r.name}
        state={read.kind === "ready" ? "ready" : "loading"}
        empty={{ title: t("empty"), hint: t("emptyHint") }}
        rowMenu={menu}
      />
      {reauthFailed && <FormError message={r("ssoFailed")} />}
      {creating !== undefined && (
        <CreateDialog
          orgId={orgId}
          actor={actor}
          accountId={accountId}
          search={search}
          resumedDraft={creating.draft}
          onClose={() => setCreating(undefined)}
        />
      )}
      {revoking !== null ? (
        <RevokeDialog
          orgId={orgId}
          token={revoking}
          onClose={() => setRevoking(null)}
          onDone={() => setRevoking(null)}
        />
      ) : null}
    </SettingsPage>
  );
}

function CreateDialog({
  orgId,
  actor,
  accountId,
  search,
  resumedDraft,
  onClose,
}: {
  orgId: string;
  actor: OrgRole;
  accountId: string;
  search: string;
  resumedDraft: TokenDraft | undefined;
  onClose(): void;
}) {
  const t = useTranslations("tokens");
  const tr = useTranslations("members.roles");
  const tc = useTranslations("common");
  const errorMessage = useErrorMessage();
  const [name, setName] = useState(resumedDraft?.request.name ?? "");
  const [role, setRole] = useState<ServiceTokenRole>(resumedDraft?.request.role ?? "member");
  const [expiry, setExpiry] = useState<Expiry>(resumedDraft?.expiry ?? "never");
  const [reauth, setReauth] = useState<{ draft: TokenDraft; methods: string[] }>();
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const resumed = useRef(false);
  const { mutateAsync, isPending } = useAppMutation({
    fn: (request: TokenRequest) => createServiceToken(orgId, request),
    invalidates: () => [keys.org(orgId).serviceTokens()],
  });
  const create = useCallback(
    async (draft: TokenDraft, attempt: "initial" | "verified") => {
      setError(null);
      try {
        const res = await mutateAsync(draft.request);
        setToken(res.token);
      } catch (e) {
        const methods = reauthenticationMethods(e);
        if (attempt === "initial" && methods !== undefined) setReauth({ draft, methods });
        else setError(errorMessage(e));
      }
    },
    [mutateAsync, errorMessage],
  );
  useEffect(() => {
    if (resumedDraft === undefined || resumed.current) return;
    resumed.current = true;
    void create(resumedDraft, "verified");
  }, [resumedDraft, create]);

  if (reauth !== undefined) {
    return (
      <ReauthenticateDialog
        methods={reauth.methods}
        onClose={() => setReauth(undefined)}
        onVerified={() => {
          setReauth(undefined);
          void create(reauth.draft, "verified");
        }}
        prepareSsoReturn={() =>
          saveReauthContinuation(
            { accountId, orgId, path: TOKENS_PATH },
            { search, draft: reauth.draft },
          )
        }
      />
    );
  }

  function submit() {
    const request: TokenRequest = { name: name.trim(), role };
    if (expiry !== "never") {
      request.expiresAt = new Date(Date.now() + Number(expiry) * 86_400_000).toISOString();
    }
    void create({ request, expiry }, "initial");
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isPending) onClose();
      }}
      title={t("createTitle")}
      footer={
        token === null ? (
          <>
            <Button variant="ghost" onClick={onClose} disabled={isPending}>
              {tc("cancel")}
            </Button>
            <Button
              variant="primary"
              loading={isPending}
              disabled={name.trim() === ""}
              onClick={submit}
            >
              {t("createSubmit")}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onClose}>
            {t("done")}
          </Button>
        )
      }
    >
      {token === null ? (
        <Stack gap={12}>
          <Field label={t("name")} required>
            <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t("role")} help={t("roleHelp")}>
            <Select
              value={role}
              onChange={(e) => setRole(e.target.value as ServiceTokenRole)}
              // never above the actor's own role (the kernel refuses it too)
              options={SERVICE_TOKEN_ROLES.filter((r) => roleAtLeast(actor, r)).map((r) => ({
                value: r,
                label: tr(r),
              }))}
            />
          </Field>
          <Field label={t("expires")}>
            <Select
              value={expiry}
              onChange={(e) => setExpiry(e.target.value as Expiry)}
              options={EXPIRY_DAYS.map((d) => ({ value: d, label: t(`expiry.${d}`) }))}
            />
          </Field>
          {error !== null && <FormError message={error} />}
        </Stack>
      ) : (
        <SecretReveal label={t("value")} value={token} />
      )}
    </Dialog>
  );
}

function RevokeDialog({
  orgId,
  token,
  onClose,
  onDone,
}: {
  orgId: string;
  token: ServiceToken;
  onClose(): void;
  onDone(): void;
}) {
  const t = useTranslations("tokens");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revokeToken = useAppMutation({
    fn: (id: string) => revokeServiceToken(orgId, id),
    invalidates: () => [keys.org(orgId).serviceTokens()],
  });
  const revoke = async () => {
    setBusy(true);
    setError(null);
    try {
      await revokeToken.mutateAsync(token.id);
      toast.success(t("revoked"));
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      danger
      initialFocus="cancel"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("revokeTitle")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button variant="danger-solid" loading={busy} onClick={() => void revoke()}>
            {t("revokeConfirm")}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text variant="prose">{t("revokeDescription", { name: token.name })}</Text>
        {error !== null && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}
