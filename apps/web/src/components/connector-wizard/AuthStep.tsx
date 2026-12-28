"use client";

import { Card, Field, Input, Select, Stack, Text, Textarea } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { AuthHint, ConnectorAuth, ConnectorKind, Ownership } from "../../lib/connectors";
import {
  CredentialFields,
  type EMPTY_CREDENTIAL,
  type EMPTY_OAUTH_CLIENT,
  OAuthClientFields,
} from "../ConnectorForm";
import { type OAuthDraft, WIZARD_AUTH_TYPES, type WizardAuthType } from "./model";

function TokenAuthMethodField({
  value,
  onChange,
}: {
  value: OAuthDraft["tokenAuthMethod"];
  onChange(v: OAuthDraft["tokenAuthMethod"]): void;
}) {
  const t = useTranslations("connectors.oauth");
  return (
    <Field label={t("tokenAuthMethodLabel")}>
      <Select
        value={value}
        onChange={(e) => onChange(e.target.value as OAuthDraft["tokenAuthMethod"])}
        options={(["", "client_secret_basic", "client_secret_post"] as const).map((m) => ({
          value: m,
          label: t(`tokenAuthMethod.${m === "" ? "auto" : m}`),
        }))}
      />
    </Field>
  );
}

function OAuthCodeFields({
  connector,
  oauth,
  onOAuth,
  client,
  onClient,
  fieldErrors,
  errorOf,
}: {
  connector: ConnectorKind;
  oauth: OAuthDraft;
  onOAuth(v: OAuthDraft): void;
  client: typeof EMPTY_OAUTH_CLIENT;
  onClient(v: typeof EMPTY_OAUTH_CLIENT): void;
  fieldErrors: Record<string, string>;
  errorOf(k: string): { error?: string };
}) {
  const t = useTranslations("connectors");

  return (
    <>
      <Text variant="small" tone="muted">
        {t("wizard.oauthCodeHint")}
      </Text>
      <Field label={t("oauth.discoveryLabel")}>
        <Select
          value={oauth.discovery}
          onChange={(e) => {
            const discovery = e.target.value as OAuthDraft["discovery"];
            onOAuth({
              ...oauth,
              discovery,
              // Dynamic client registration is only available with MCP discovery.
              client: discovery === "manual" ? "manual" : oauth.client,
            });
          }}
          options={(connector === "mcp" ? (["mcp", "manual"] as const) : (["manual"] as const)).map(
            (d) => ({ value: d, label: t(`oauth.discovery.${d}`) }),
          )}
        />
      </Field>
      {oauth.discovery === "manual" && (
        <>
          <Field label={t("oauth.authorizationUrlLabel")} required {...errorOf("authorizationUrl")}>
            <Input
              type="url"
              placeholder="https://"
              value={oauth.authorizationUrl}
              onChange={(e) => onOAuth({ ...oauth, authorizationUrl: e.target.value })}
            />
          </Field>
          <Field label={t("oauth.tokenUrlLabel")} required {...errorOf("tokenUrl")}>
            <Input
              type="url"
              placeholder="https://"
              value={oauth.tokenUrl}
              onChange={(e) => onOAuth({ ...oauth, tokenUrl: e.target.value })}
            />
          </Field>
        </>
      )}
      <Field label={t("oauth.scopesLabel")} optional help={t("oauth.scopesHelp")}>
        <Input
          value={oauth.scopes}
          onChange={(e) => onOAuth({ ...oauth, scopes: e.target.value })}
        />
      </Field>
      <Field label={t("oauth.clientLabel")}>
        <Select
          value={oauth.client}
          onChange={(e) => onOAuth({ ...oauth, client: e.target.value as OAuthDraft["client"] })}
          options={(oauth.discovery === "mcp"
            ? (["dcr", "manual"] as const)
            : (["manual"] as const)
          ).map((c) => ({ value: c, label: t(`oauth.client.${c}`) }))}
        />
      </Field>
      {oauth.client === "manual" && (
        <>
          <OAuthClientFields
            values={client}
            onChange={onClient}
            secretRequired={false}
            errors={{
              ...(fieldErrors.clientId !== undefined ? { clientId: fieldErrors.clientId } : {}),
            }}
          />
          {client.clientSecret !== "" && (
            <TokenAuthMethodField
              value={oauth.tokenAuthMethod}
              onChange={(v) => onOAuth({ ...oauth, tokenAuthMethod: v })}
            />
          )}
        </>
      )}
    </>
  );
}

function OAuthClientSection({
  oauth,
  onOAuth,
  client,
  onClient,
  fieldErrors,
  errorOf,
}: {
  oauth: OAuthDraft;
  onOAuth(v: OAuthDraft): void;
  client: typeof EMPTY_OAUTH_CLIENT;
  onClient(v: typeof EMPTY_OAUTH_CLIENT): void;
  fieldErrors: Record<string, string>;
  errorOf(k: string): { error?: string };
}) {
  const t = useTranslations("connectors");

  return (
    <>
      <Text variant="small" tone="muted">
        {t("wizard.oauthClientHint")}
      </Text>
      <Field label={t("oauth.tokenUrlLabel")} required {...errorOf("tokenUrl")}>
        <Input
          type="url"
          placeholder="https://"
          value={oauth.tokenUrl}
          onChange={(e) => onOAuth({ ...oauth, tokenUrl: e.target.value })}
        />
      </Field>
      <Field label={t("oauth.scopesLabel")} optional help={t("oauth.scopesHelp")}>
        <Input
          value={oauth.scopes}
          onChange={(e) => onOAuth({ ...oauth, scopes: e.target.value })}
        />
      </Field>
      <OAuthClientFields
        values={client}
        onChange={onClient}
        secretRequired
        errors={{
          ...(fieldErrors.clientId !== undefined ? { clientId: fieldErrors.clientId } : {}),
          ...(fieldErrors.clientSecret !== undefined
            ? { clientSecret: fieldErrors.clientSecret }
            : {}),
        }}
      />
      <TokenAuthMethodField
        value={oauth.tokenAuthMethod}
        onChange={(v) => onOAuth({ ...oauth, tokenAuthMethod: v })}
      />
    </>
  );
}

export function AuthStep(props: {
  connector: ConnectorKind;
  hints: AuthHint[];
  hintChoice: string;
  onHint(choice: string): void;
  authType: WizardAuthType;
  onAuthType(v: WizardAuthType): void;
  ownership: Ownership;
  onOwnership(v: Ownership): void;
  keyIn: "header" | "query";
  onKeyIn(v: "header" | "query"): void;
  keyName: string;
  onKeyName(v: string): void;
  namesRaw: string;
  onNamesRaw(v: string): void;
  auth: ConnectorAuth;
  credential: typeof EMPTY_CREDENTIAL;
  onCredential(v: typeof EMPTY_CREDENTIAL): void;
  oauth: OAuthDraft;
  onOAuth(v: OAuthDraft): void;
  client: typeof EMPTY_OAUTH_CLIENT;
  onClient(v: typeof EMPTY_OAUTH_CLIENT): void;
  fieldErrors: Record<string, string>;
}) {
  const t = useTranslations("connectors");
  const { authType, oauth, fieldErrors } = props;
  const errorOf = (k: string) =>
    fieldErrors[k] !== undefined ? { error: fieldErrors[k] as string } : {};
  const isStatic = authType !== "oauth_code" && authType !== "oauth_client";
  const selectedHint = props.hints[Number(props.hintChoice)];

  return (
    <Card title={t("wizard.authTitle")}>
      <Stack gap={12}>
        {props.hints.length > 0 && (
          <Field
            label={t("wizard.hintLabel")}
            help={
              props.hintChoice !== "custom" && selectedHint?.description
                ? selectedHint.description
                : t("wizard.hintHelp")
            }
          >
            <Select
              value={props.hintChoice}
              onChange={(e) => props.onHint(e.target.value)}
              options={[
                ...props.hints.map((h, i) => ({
                  value: String(i),
                  label: `${h.scheme} · ${t(`auth.${h.type}`)}`,
                })),
                { value: "custom", label: t("wizard.hintCustom") },
              ]}
            />
          </Field>
        )}
        <Field label={t("form.authTypeLabel")}>
          <Select
            value={authType}
            onChange={(e) => props.onAuthType(e.target.value as WizardAuthType)}
            options={WIZARD_AUTH_TYPES.map((a) => ({ value: a, label: t(`auth.${a}`) }))}
          />
        </Field>
        {isStatic && authType !== "none" && (
          <Field label={t("form.ownershipLabel")} help={t(`form.ownershipHelp.${props.ownership}`)}>
            <Select
              value={props.ownership}
              onChange={(e) => props.onOwnership(e.target.value as Ownership)}
              options={(["org", "personal"] as const).map((o) => ({
                value: o,
                label: t(`ownership.${o}`),
              }))}
            />
          </Field>
        )}
        {authType === "api_key" && (
          <>
            <Field label={t("form.keyInLabel")}>
              <Select
                value={props.keyIn}
                onChange={(e) => props.onKeyIn(e.target.value as "header" | "query")}
                options={(["header", "query"] as const).map((o) => ({
                  value: o,
                  label: t(`form.keyIn.${o}`),
                }))}
              />
            </Field>
            <Field label={t("form.keyNameLabel")} required {...errorOf("keyName")}>
              <Input value={props.keyName} onChange={(e) => props.onKeyName(e.target.value)} />
            </Field>
          </>
        )}
        {authType === "headers" && (
          <Field
            label={t("form.headerNamesLabel")}
            required
            help={t("form.headerNamesHelp")}
            {...errorOf("headerNames")}
          >
            <Textarea
              code
              rows={3}
              value={props.namesRaw}
              onChange={(e) => props.onNamesRaw(e.target.value)}
            />
          </Field>
        )}
        {isStatic && authType !== "none" && (
          <Stack gap={8}>
            <Text variant="small" tone="muted">
              {t(`wizard.credentialHint.${props.ownership}`)}
            </Text>
            <CredentialFields
              auth={props.auth}
              values={props.credential}
              onChange={props.onCredential}
            />
            {fieldErrors.credential !== undefined && (
              <Text variant="small" tone="fail" icon="circle-x">
                {fieldErrors.credential}
              </Text>
            )}
          </Stack>
        )}
        {authType === "oauth_code" && (
          <OAuthCodeFields
            connector={props.connector}
            oauth={oauth}
            onOAuth={props.onOAuth}
            client={props.client}
            onClient={props.onClient}
            fieldErrors={fieldErrors}
            errorOf={errorOf}
          />
        )}
        {authType === "oauth_client" && (
          <OAuthClientSection
            oauth={oauth}
            onOAuth={props.onOAuth}
            client={props.client}
            onClient={props.onClient}
            fieldErrors={fieldErrors}
            errorOf={errorOf}
          />
        )}
      </Stack>
    </Card>
  );
}
