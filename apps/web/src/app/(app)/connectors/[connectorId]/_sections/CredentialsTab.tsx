"use client";

import {
  Button,
  Card,
  CopyCode,
  LinkButton,
  type MenuItem,
  Stack,
  StatusMark,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { usePersonalConnections } from "../../../../../components/ConnectionActions";
import {
  ConnectorEndpointCard,
  useConnectorTemplate,
} from "../../../../../components/ConnectorEndpointCard";
import {
  buildCredential,
  buildOAuthClient,
  CredentialFields,
  EMPTY_CREDENTIAL,
  EMPTY_OAUTH_CLIENT,
  OAuthClientFields,
} from "../../../../../components/ConnectorForm";
import { useMemberGuides } from "../../../../../components/ConnectorGuides";
import { SetupGuideSection } from "../../../../../components/SetupGuideSection";
import { useRouter } from "../../../../../i18n/navigation";
import type { OrgCatalogTemplate } from "../../../../../lib/catalog";
import {
  ackConnectorGuide,
  type ConnectorAuth,
  type ConnectorDetail,
  type OAuthClientAuth,
  type OAuthCodeAuth,
  setOrgCredential,
} from "../../../../../lib/connectors";
import { labelLocale } from "../../../../../lib/extension-label";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { setupGuideQuery } from "../../../../../lib/query/setup";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import type { Update } from "./shared";

type SecretAuth = Exclude<ConnectorAuth, { type: "none" } | OAuthCodeAuth | OAuthClientAuth>;

/**
 * The guide a configure form shows becomes the one the connector is set up with when the form saves
 * (plugin pages spec §5.3): records its admin hash (`guide-ack`, the same read as the guide shown).
 * Does nothing (and reads nothing) for a connector without a template guide or off the configure form.
 */
function useAckShownGuide(
  orgId: string,
  app: ConnectorDetail,
  configuring: boolean,
  onSaved: (next: ConnectorDetail) => void,
): { ack: () => Promise<void>; ready: boolean } {
  const locale = labelLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const guide = configuring ? (app.setupGuide ?? null) : null;
  const gq = setupGuideQuery(orgId, guide ?? { itemId: "", guideId: "" }, {
    connectorId: app.id,
    audience: "admin",
    locale,
  });
  const shown = useQuery({
    ...gq,
    enabled: guide !== null,
    retryOnMount: retryOnMountOf(gq.queryKey),
  });
  const ack = useAppMutation({
    fn: (hash: string) => ackConnectorGuide(orgId, app.id, hash),
    invalidates: () => [keys.org(orgId).connectors()],
    onSuccess: (r) => onSaved(r.connector),
  });
  const t = useTranslations("connectors.setup");
  return {
    // Saving waits for the guide shown (its hash); a guide that could not be read is not shown
    ready: guide === null || shown.data !== undefined || shown.isError,
    ack: async () => {
      const hash = shown.data?.hash;
      if (guide === null || hash === undefined) return;
      try {
        await ack.mutateAsync(hash);
      } catch (e) {
        // the input is saved; the next save records the guide again
        toast.error(`${t("guideNotRecorded")} ${errorMessage(e)}`);
      }
    },
  };
}

/**
 * The configure form's head: the template's setup guide above the input and the editable endpoint
 * card, when an org admin is finishing initial setup (`setup: needs_config`).
 */
function ConfigureFormShell({
  orgId,
  app,
  configuring,
  guide,
  template,
  update,
  ackShown,
  ackReady,
  children,
}: {
  orgId: string;
  app: ConnectorDetail;
  configuring: boolean;
  guide: NonNullable<ConnectorDetail["setupGuide"]> | null;
  template: OrgCatalogTemplate | undefined;
  update: Update;
  ackShown: () => Promise<void>;
  ackReady: boolean;
  children: ReactNode;
}) {
  const tg = useTranslations("setupGuide");
  if (!configuring) return children;
  return (
    <Stack gap={16}>
      {guide !== null && (
        <Card title={tg("title")}>
          <Stack gap={16}>
            <Text variant="prose" tone="muted">
              {tg("connectorHint")}
            </Text>
            <SetupGuideSection
              key={guide.version}
              orgId={orgId}
              guide={guide}
              query={{ connectorId: app.id, audience: "admin" }}
              targetLabel={app.name}
              checks="live"
            />
          </Stack>
        </Card>
      )}
      {template !== undefined && (
        <ConnectorEndpointCard
          app={app}
          template={template}
          update={update}
          onSaved={ackShown}
          blocked={!ackReady}
        />
      )}
      {children}
    </Stack>
  );
}

/**
 * The viewer's own connection actions, the ones the connector's card has in its button and overflow
 * menu (connect, permissions, how to connect, reconnect, update credential, disconnect / clear):
 * every action of a card stays reachable on the object's detail page (responsive spec D3). The
 * org admin's edit-config item is this page's own tabs.
 */
function PersonalConnectionActions({ orgId, app }: { orgId: string; app: ConnectorDetail }) {
  const guides = useMemberGuides(orgId, [app]);
  const connection = usePersonalConnections({
    orgId,
    admin: false,
    page: "account",
    connectors: [app],
    guides,
  });
  const parts = connection.parts(app);
  if (parts === null) return null;
  const items = [
    ...(parts.primary !== undefined ? [parts.primary] : []),
    ...(parts.menu ?? []).filter((m): m is Exclude<MenuItem, "separator"> => m !== "separator"),
  ];
  return (
    <>
      <Stack direction="row" wrap>
        {items.map((item) =>
          "href" in item && item.href !== undefined ? (
            <LinkButton key={item.label} href={item.href}>
              {item.label}
            </LinkButton>
          ) : (
            <Button
              key={item.label}
              {...("loading" in item && item.loading === true ? { loading: true } : {})}
              {...("danger" in item && item.danger === true ? { variant: "danger" as const } : {})}
              disabled={"disabled" in item && item.disabled === true}
              onClick={() => "onSelect" in item && item.onSelect?.()}
            >
              {item.label}
            </Button>
          ),
        )}
      </Stack>
      {connection.overlays}
    </>
  );
}

function PersonalCredentialCard({
  orgId,
  app,
  status,
}: {
  orgId: string;
  app: ConnectorDetail;
  status: ReactNode;
}) {
  const t = useTranslations("connectors");
  const router = useRouter();
  return (
    <Card title={t("credential.personalTitle")} actions={status}>
      <Stack gap={12}>
        <Text variant="prose" tone="muted">
          {t("credential.personalHint")}
        </Text>
        <PersonalConnectionActions orgId={orgId} app={app} />
        <Stack direction="row">
          <Button onClick={() => router.push("/account/connections")}>
            {t("credential.openConnections")}
          </Button>
        </Stack>
      </Stack>
    </Card>
  );
}

/**
 * OAuth client rotation (Ruling A18, `PUT credentials/org`): for the client credentials flow the
 * kernel first gets a token with the new client; a manual client of the code flow is not verified,
 * and a wrong one makes every member reconnect (the hint says so).
 */
function RotateClient({
  orgId,
  app,
  onSaved,
  blocked = false,
}: {
  orgId: string;
  app: ConnectorDetail;
  /** The configure form (no client yet): the button saves the first client, then this runs. */
  onSaved?: (() => Promise<void>) | undefined;
  /** Saving waits (the configure form: until the guide shown can be recorded). */
  blocked?: boolean;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [values, setValues] = useState(EMPTY_OAUTH_CLIENT);
  const [pending, setPending] = useState(false);
  const setClient = useAppMutation({
    fn: (client: Parameters<typeof setOrgCredential>[2]) => setOrgCredential(orgId, app.id, client),
    invalidates: () => [keys.org(orgId).connector(app.id), keys.org(orgId).setupChecksAll()],
  });
  const clientFlow = app.auth.type === "oauth_client";
  // The configure form enters the first client: nothing to replace yet
  const first = onSaved !== undefined;
  const value = buildOAuthClient(values);
  const ready = value !== undefined && (!clientFlow || values.clientSecret !== "");

  async function rotate() {
    if (!ready || value === undefined) return;
    setPending(true);
    try {
      await setClient.mutateAsync(value);
      setValues(EMPTY_OAUTH_CLIENT);
      toast.success(t(first ? "credential.clientSaved" : "credential.rotated"));
      await onSaved?.();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={12}>
      <Text variant="small" tone={clientFlow ? "muted" : "warn"}>
        {t(clientFlow ? "credential.rotateVerified" : "credential.rotateUnverified")}
      </Text>
      <OAuthClientFields values={values} onChange={setValues} secretRequired={clientFlow} />
      <Stack direction="row">
        <Button
          variant="primary"
          loading={pending}
          disabled={!ready || blocked}
          onClick={() => void rotate()}
        >
          {t(first ? "credential.saveClient" : "credential.rotate")}
        </Button>
      </Stack>
    </Stack>
  );
}

function OAuthCodeCredentialSection({
  orgId,
  app,
  auth,
  needsConfig,
  manage,
  status,
  configured,
  blocked,
}: {
  orgId: string;
  app: ConnectorDetail;
  auth: OAuthCodeAuth;
  needsConfig: boolean;
  manage: boolean;
  status: ReactNode;
  configured: (() => Promise<void>) | undefined;
  blocked: boolean;
}) {
  const t = useTranslations("connectors");
  return (
    <Stack gap={16}>
      {!needsConfig && <PersonalCredentialCard orgId={orgId} app={app} status={status} />}
      {manage && (
        <Card title={t("credential.clientTitle")}>
          <Stack gap={16}>
            {app.oauthCallbackUrl != null && (
              <Stack gap={8}>
                <Text variant="h3">{t("credential.callbackTitle")}</Text>
                <Text variant="prose" tone="muted">
                  {t("credential.callbackHint")}
                </Text>
                <CopyCode value={app.oauthCallbackUrl} label={t("credential.callbackTitle")} />
              </Stack>
            )}
            {auth.client === "manual" ? (
              <RotateClient orgId={orgId} app={app} onSaved={configured} blocked={blocked} />
            ) : (
              <Text tone="muted">{t("credential.clientDcr")}</Text>
            )}
          </Stack>
        </Card>
      )}
    </Stack>
  );
}

function OrgSecretCredentialCard({
  orgId,
  app,
  auth,
  manage,
  status,
  configured,
  blocked,
}: {
  orgId: string;
  app: ConnectorDetail;
  auth: SecretAuth;
  manage: boolean;
  status: ReactNode;
  configured: (() => Promise<void>) | undefined;
  blocked: boolean;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [values, setValues] = useState(EMPTY_CREDENTIAL);
  const [pending, setPending] = useState(false);
  // A credential change is not answered with the connector: its status is read again.
  const setCredential = useAppMutation({
    fn: (credential: Parameters<typeof setOrgCredential>[2]) =>
      setOrgCredential(orgId, app.id, credential),
    invalidates: () => [keys.org(orgId).connector(app.id), keys.org(orgId).setupChecksAll()],
  });
  const names = auth.type === "headers" ? auth.names : [];
  const credential = buildCredential(auth.type, values, names);

  async function save() {
    if (credential === undefined) return;
    setPending(true);
    try {
      await setCredential.mutateAsync(credential);
      setValues(EMPTY_CREDENTIAL);
      toast.success(t("credential.saved"));
      await configured?.();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Card title={t("credential.orgTitle")} actions={status}>
      <Stack gap={12}>
        <Text tone="muted">{t(manage ? "credential.orgHint" : "credential.orgReadonly")}</Text>
        {manage && (
          <>
            <CredentialFields auth={auth} values={values} onChange={setValues} />
            <Stack direction="row">
              <Button
                variant="primary"
                loading={pending}
                disabled={credential === undefined || blocked}
                onClick={() => void save()}
              >
                {t("credential.save")}
              </Button>
            </Stack>
          </>
        )}
      </Stack>
    </Card>
  );
}

/**
 * Credentials tab. For org admins, a connector that lacks the org input its auth needs (`setup:
 * needs_config`) makes this tab its configure form (plugin pages spec §5.2.4, §5.3): its template's
 * setup guide (the admin text, for this connector), the endpoint fields its template lets the org
 * edit, then the org credential or OAuth client; each save records the guide shown. Nobody connects
 * a personal credential to it meanwhile (it is never called).
 */
export function CredentialsTab({
  orgId,
  app,
  manage,
  update,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  manage: boolean;
  update: Update;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const needsConfig = app.setup === "needs_config";
  const configuring = manage && needsConfig;
  const { template, loading: templateLoading } = useConnectorTemplate(
    orgId,
    configuring ? app : { platformTemplateId: null },
  );
  const { ack: ackShown, ready: ackReady } = useAckShownGuide(orgId, app, configuring, onSaved);
  const configured = configuring ? ackShown : undefined;
  // The form saves only once its guide and its endpoint card are in place
  const blocked = configuring && (!ackReady || templateLoading);
  const setupGuide = app.setupGuide ?? null;
  const guide = configuring ? setupGuide : null;
  const status = (
    <StatusMark
      status={app.credential.status === "connected" ? "success" : "waiting"}
      label={t(`credential.${app.credential.status}`)}
    />
  );

  if (app.auth.type === "none") {
    return (
      <Card title={t("credential.title")}>
        <Text tone="muted">{t("credential.notNeeded")}</Text>
      </Card>
    );
  }
  // Members wait for an org admin; nobody connects to a connector that is never called
  if (needsConfig && !manage) {
    return (
      <Card title={t("credential.title")}>
        <Text tone="muted">{t("setup.needsAdmin")}</Text>
      </Card>
    );
  }

  const auth = app.auth;
  if (auth.type === "oauth_client") {
    // Client credentials flow: the org token comes from the client, never typed in; an admin may
    // replace the client (the kernel verifies the new one first)
    return (
      <ConfigureFormShell
        orgId={orgId}
        app={app}
        configuring={configuring}
        guide={guide}
        template={template}
        update={update}
        ackShown={ackShown}
        ackReady={ackReady}
      >
        <Card title={t("credential.orgTitle")} actions={status}>
          <Stack gap={12}>
            <Text variant="prose" tone="muted">
              {t("credential.oauthOrgHint")}
            </Text>
            {manage && (
              <RotateClient orgId={orgId} app={app} onSaved={configured} blocked={blocked} />
            )}
          </Stack>
        </Card>
      </ConfigureFormShell>
    );
  }

  if (auth.type === "oauth_code") {
    return (
      <ConfigureFormShell
        orgId={orgId}
        app={app}
        configuring={configuring}
        guide={guide}
        template={template}
        update={update}
        ackShown={ackShown}
        ackReady={ackReady}
      >
        <OAuthCodeCredentialSection
          orgId={orgId}
          app={app}
          auth={auth}
          needsConfig={needsConfig}
          manage={manage}
          status={status}
          configured={configured}
          blocked={blocked}
        />
      </ConfigureFormShell>
    );
  }

  if (auth.ownership === "personal") {
    return <PersonalCredentialCard orgId={orgId} app={app} status={status} />;
  }

  return (
    <ConfigureFormShell
      orgId={orgId}
      app={app}
      configuring={configuring}
      guide={guide}
      template={template}
      update={update}
      ackShown={ackShown}
      ackReady={ackReady}
    >
      <OrgSecretCredentialCard
        orgId={orgId}
        app={app}
        auth={auth}
        manage={manage}
        status={status}
        configured={configured}
        blocked={blocked}
      />
    </ConfigureFormShell>
  );
}
