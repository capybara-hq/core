"use client";

import { type ActionRowProps, Card, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useRouter } from "../../i18n/navigation";
import {
  type AuthHint,
  type ConnectorDetail,
  type ConnectorKind,
  type ConnectorPreview,
  type CreateConnectorInput,
  createConnector,
  type Ownership,
  type PreviewConnectorInput,
  previewConnector,
  type ToolIssue,
} from "../../lib/connectors";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import { EMPTY_CREDENTIAL, EMPTY_OAUTH_CLIENT } from "../ConnectorForm";
import { FormError } from "../form-error";
import { AuthStep } from "./AuthStep";
import { DoneStep } from "./DoneStep";
import { EndpointStep } from "./EndpointStep";
import {
  AUTH,
  buildAuth,
  buildEndpoint,
  buildWizardCredential,
  type ConnectorWizardView,
  DONE,
  ENDPOINT,
  formatWizardError,
  headerNames,
  isDcrUnsupportedError,
  isPublicUrlMissingError,
  MAX_SPEC_BYTES,
  type OAuthDraft,
  oauthDefaults,
  resolvePrimaryLabel,
  type SpecFile,
  TOOLS,
  TYPE,
  validateAuthDraft,
  validateEndpointDraft,
  WIZARD_STEPS,
  type WizardAuthType,
  type WizardError,
  type WizardPrefill,
} from "./model";
import { ToolsStep } from "./ToolsStep";
import { TypeStep } from "./TypeStep";

function oauthDraftFromHint(connector: ConnectorKind, h: AuthHint): OAuthDraft | undefined {
  if (h.type === "oauth_client") {
    return { ...oauthDefaults(connector), tokenUrl: h.tokenUrl, scopes: h.scopes.join(" ") };
  }
  if (h.type === "oauth_code") {
    return {
      ...oauthDefaults(connector),
      discovery: "manual",
      client: "manual",
      authorizationUrl: h.authorizationUrl,
      tokenUrl: h.tokenUrl,
      scopes: h.scopes.join(" "),
    };
  }
  return undefined;
}

function buildActionRow(params: {
  step: number;
  fieldErrorCount: number;
  pending: boolean;
  noOps: boolean;
  hasKinds: boolean;
  labels: {
    cancel: string;
    previous: string;
    primary: string;
  };
  onCancel(): void;
  onPrevious(): void;
  onNext(): void;
}): ActionRowProps {
  const { step, fieldErrorCount, pending, noOps, hasKinds, labels } = params;
  const disablePrimary = (step === TOOLS && noOps) || (step === TYPE && !hasKinds);
  return {
    errors: fieldErrorCount,
    ...(step !== DONE ? { cancel: { label: labels.cancel, onSelect: params.onCancel } } : {}),
    ...(step > TYPE && step < DONE
      ? { secondary: { label: labels.previous, onSelect: params.onPrevious, disabled: pending } }
      : {}),
    primary: {
      label: labels.primary,
      onSelect: params.onNext,
      loading: pending,
      ...(disablePrimary ? { disabled: true } : {}),
    },
  };
}

/**
 * Connector installation wizard (MCP or OpenAPI). The endpoint step previews without persisting to
 * read auth hints and operations and prefill auth; the auth step previews again to verify
 * credentials and list tools; the tools step selects OpenAPI operations and shows default policies
 * before installing. On install failure: if the OAuth server does not support dynamic client
 * registration (`dcr_unsupported`), returns to the auth step in manual client mode; if
 * `http.publicUrl` is not configured, explains why.
 * `kinds`: the connector kinds the org can create (their extension enabled in the org); the type
 * step offers only these, and with none it says which plugin to enable and the wizard stops there.
 */
export function useConnectorWizard(
  orgId: string,
  kinds: readonly ConnectorKind[],
  prefill?: WizardPrefill,
): ConnectorWizardView {
  const t = useTranslations("connectors");
  const tc = useTranslations("common");
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const [step, setStep] = useState<number>(TYPE);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<WizardError>();
  const [notice, setNotice] = useState<string>();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // 1. Endpoint type
  const [chosen, setConnector] = useState<ConnectorKind>(prefill?.kind ?? kinds[0] ?? "mcp");
  // A kind that stopped being available (its plugin switched off meanwhile) is not kept.
  const connector = kinds.includes(chosen) ? chosen : (kinds[0] ?? chosen);
  // 2. Endpoint & spec
  const [name, setName] = useState(prefill?.name ?? "");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState(prefill?.kind === "mcp" ? prefill.endpoint : "");
  const [specSource, setSpecSource] = useState<"url" | "file">("url");
  const [specUrl, setSpecUrl] = useState(prefill?.kind === "openapi" ? prefill.endpoint : "");
  const [specFile, setSpecFile] = useState<SpecFile>();
  const [baseUrl, setBaseUrl] = useState("");
  const [inspected, setInspected] = useState<ConnectorPreview>();
  // 3. Auth
  const [authType, setAuthType] = useState<WizardAuthType>("none");
  const [authTouched, setAuthTouched] = useState(false);
  const [hintChoice, setHintChoice] = useState("custom");
  const [ownership, setOwnership] = useState<Ownership>("org");
  const [keyIn, setKeyIn] = useState<"header" | "query">("header");
  const [keyName, setKeyName] = useState("");
  const [namesRaw, setNamesRaw] = useState("");
  const [credential, setCredential] = useState(EMPTY_CREDENTIAL);
  const [oauth, setOAuth] = useState<OAuthDraft>(() => oauthDefaults(kinds[0] ?? "mcp"));
  const [client, setClient] = useState(EMPTY_OAUTH_CLIENT);
  // 4. Tools
  const [tools, setTools] = useState<ConnectorPreview>();
  const [selectedOps, setSelectedOps] = useState<Set<string>>(new Set());
  // 5. Done
  const [installed, setInstalled] = useState<{ connector: ConnectorDetail; issues: ToolIssue[] }>();

  const names = headerNames(namesRaw);
  const operations = inspected?.operations;

  const currentEndpoint = (withOperations: boolean) =>
    buildEndpoint({
      connector,
      url,
      specSource,
      specUrl,
      specFile,
      baseUrl,
      operations,
      selectedOps,
      withOperations,
    });

  const currentAuth = () =>
    buildAuth({ authType, ownership, keyIn, keyName, names, oauth, client });

  const currentCredential = () =>
    buildWizardCredential({ authType, oauth, client, credential, names });

  /** Prefill auth from a remote auth hint. */
  function applyHint(h: AuthHint) {
    setAuthType(h.type);
    setCredential(EMPTY_CREDENTIAL);
    if (h.type === "api_key") {
      setKeyIn(h.in);
      setKeyName(h.name);
    }
    const nextOAuth = oauthDraftFromHint(connector, h);
    if (nextOAuth !== undefined) setOAuth(nextOAuth);
  }

  // A preview changes nothing; an install adds a connector to the org's list.
  const preview = useAppMutation({
    fn: (input: PreviewConnectorInput) => previewConnector(orgId, input),
    invalidates: () => [],
  });
  const create = useAppMutation({
    fn: (input: CreateConnectorInput) => createConnector(orgId, input),
    invalidates: () => [keys.org(orgId).connectors()],
  });

  async function run(fn: () => Promise<void>) {
    setPending(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(formatWizardError(e, prefill, t("wizard.customDeniedPending"), errorMessage));
    } finally {
      setPending(false);
    }
  }

  /** Endpoint -> Auth: preview with endpoint only to read auth hints and operation list. */
  const inspect = () =>
    run(async () => {
      const res = await preview.mutateAsync({
        name: name.trim(),
        ...(slug.trim() !== "" ? { slug: slug.trim() } : {}),
        connector,
        endpoint: currentEndpoint(false),
      });
      setInspected(res);
      if (!authTouched && res.authHints[0] !== undefined) {
        applyHint(res.authHints[0]);
        setHintChoice("0");
      } else if (authTouched) {
        // Re-preview after editing auth: hint list may have changed, so keep user auth and reset choice to custom.
        setHintChoice("custom");
      }
      setSelectedOps(new Set((res.operations ?? []).map((o) => o.id)));
      setNotice(undefined);
      setStep(AUTH);
    });

  /** Auth -> Tools: preview with auth and credential to verify credentials and list tools. */
  const listTools = () =>
    run(async () => {
      const cred = authType === "oauth_code" ? undefined : currentCredential();
      try {
        const res = await preview.mutateAsync({
          name: name.trim(),
          ...(slug.trim() !== "" ? { slug: slug.trim() } : {}),
          connector,
          endpoint: currentEndpoint(false),
          auth: currentAuth(),
          ...(cred !== undefined ? { credential: cred } : {}),
        });
        setTools(res);
        setNotice(undefined);
        setStep(TOOLS);
      } catch (e) {
        if (isPublicUrlMissingError(e)) {
          setError({ message: t("wizard.publicUrlRequired"), extra: [] });
          return;
        }
        throw e;
      }
    });

  /** Tools -> Done: install connector. */
  const install = () =>
    run(async () => {
      const cred = currentCredential();
      try {
        const res = await create.mutateAsync({
          name: name.trim(),
          ...(slug.trim() !== "" ? { slug: slug.trim() } : {}),
          ...(description.trim() !== "" ? { description: description.trim() } : {}),
          connector,
          endpoint: currentEndpoint(true),
          auth: currentAuth(),
          ...(cred !== undefined ? { credential: cred } : {}),
        });
        // Discard credentials and client secret from browser memory once installed.
        setCredential(EMPTY_CREDENTIAL);
        setClient(EMPTY_OAUTH_CLIENT);
        setInstalled(res);
        setStep(DONE);
      } catch (e) {
        if (isDcrUnsupportedError(e)) {
          // Authorization server does not support DCR: return to auth step in manual client mode.
          setOAuth((o) => ({ ...o, client: "manual" }));
          setNotice(t("wizard.dcrUnsupported"));
          setStep(AUTH);
          return;
        }
        if (isPublicUrlMissingError(e)) {
          setError({ message: t("wizard.publicUrlRequired"), extra: [] });
          return;
        }
        throw e;
      }
    });

  function next() {
    if (pending) return;
    switch (step) {
      case TYPE:
        setError(undefined);
        setStep(ENDPOINT);
        return;
      case ENDPOINT: {
        const errs = validateEndpointDraft(
          {
            connector,
            name,
            url,
            specSource,
            specUrl,
            specFile,
            existingSpecFileError: fieldErrors.specFile,
          },
          {
            nameRequired: t("form.nameRequired"),
            urlRequired: t("form.urlRequired"),
            specUrlRequired: t("wizard.specUrlRequired"),
            specFileRequired: t("wizard.specFileRequired"),
          },
        );
        setFieldErrors(errs);
        if (Object.keys(errs).length === 0) void inspect();
        return;
      }
      case AUTH: {
        const errs = validateAuthDraft(
          { authType, keyName, names, oauth, client, credential },
          {
            required: t("wizard.required"),
            credentialRequired: t("wizard.credentialRequired"),
          },
        );
        setFieldErrors(errs);
        if (Object.keys(errs).length === 0) void listTools();
        return;
      }
      case TOOLS:
        void install();
        return;
      default:
        if (installed) router.push(`/connectors/${encodeURIComponent(installed.connector.id)}`);
    }
  }

  function previous() {
    setError(undefined);
    setFieldErrors({});
    setStep((s) => Math.max(TYPE, s - 1));
  }

  const clearField = (k: string) =>
    setFieldErrors((f) => {
      if (!(k in f)) return f;
      const { [k]: _, ...rest } = f;
      return rest;
    });

  async function pickFile(file: File | undefined) {
    setSpecFile(undefined);
    if (file === undefined) return;
    if (file.size > MAX_SPEC_BYTES) {
      setFieldErrors((f) => ({ ...f, specFile: t("wizard.specTooLarge") }));
      return;
    }
    clearField("specFile");
    setSpecFile({ name: file.name, text: await file.text() });
  }

  const noOps =
    connector === "openapi" &&
    operations !== undefined &&
    operations.length > 0 &&
    selectedOps.size === 0;
  const primaryLabel = resolvePrimaryLabel(step, {
    install: t("wizard.install"),
    openConnector: t("wizard.openConnector"),
    next: t("wizard.next"),
  });
  const actionRow = buildActionRow({
    step,
    fieldErrorCount: Object.keys(fieldErrors).length,
    pending,
    noOps,
    hasKinds: kinds.length > 0,
    labels: {
      cancel: tc("cancel"),
      previous: t("wizard.previous"),
      primary: primaryLabel,
    },
    onCancel: () => router.push("/connectors"),
    onPrevious: previous,
    onNext: next,
  });

  const stepContent: Record<number, ReactNode> = {
    [TYPE]: (
      <TypeStep
        kinds={kinds}
        connector={connector}
        onSelect={(kind) => {
          setConnector(kind);
          setInspected(undefined);
          setTools(undefined);
          setOAuth(oauthDefaults(kind));
        }}
      />
    ),
    [ENDPOINT]: (
      <EndpointStep
        connector={connector}
        name={name}
        onName={(v) => {
          setName(v);
          clearField("name");
        }}
        slug={slug}
        onSlug={setSlug}
        description={description}
        onDescription={setDescription}
        url={url}
        onUrl={(v) => {
          setUrl(v);
          clearField("url");
        }}
        specSource={specSource}
        onSpecSource={(v) => {
          setSpecSource(v);
          setFieldErrors({});
        }}
        specUrl={specUrl}
        onSpecUrl={(v) => {
          setSpecUrl(v);
          clearField("specUrl");
        }}
        specFile={specFile}
        onPickFile={(file) => void pickFile(file)}
        baseUrl={baseUrl}
        onBaseUrl={setBaseUrl}
        fieldErrors={fieldErrors}
      />
    ),
    [AUTH]: (
      <AuthStep
        connector={connector}
        hints={inspected?.authHints ?? []}
        hintChoice={hintChoice}
        onHint={(choice) => {
          setHintChoice(choice);
          setAuthTouched(true);
          const h = inspected?.authHints[Number(choice)];
          if (choice !== "custom" && h !== undefined) applyHint(h);
          setFieldErrors({});
        }}
        authType={authType}
        onAuthType={(v) => {
          setAuthType(v);
          setAuthTouched(true);
          setHintChoice("custom");
          setCredential(EMPTY_CREDENTIAL);
          setFieldErrors({});
        }}
        ownership={ownership}
        onOwnership={setOwnership}
        keyIn={keyIn}
        onKeyIn={setKeyIn}
        keyName={keyName}
        onKeyName={(v) => {
          setKeyName(v);
          clearField("keyName");
        }}
        namesRaw={namesRaw}
        onNamesRaw={(v) => {
          setNamesRaw(v);
          clearField("headerNames");
        }}
        auth={currentAuth()}
        credential={credential}
        onCredential={(v) => {
          setCredential(v);
          clearField("credential");
        }}
        oauth={oauth}
        onOAuth={(o) => {
          setOAuth(o);
          for (const k of ["authorizationUrl", "tokenUrl"]) clearField(k);
        }}
        client={client}
        onClient={(c) => {
          setClient(c);
          clearField("clientId");
          clearField("clientSecret");
        }}
        fieldErrors={fieldErrors}
      />
    ),
    [TOOLS]: (
      <ToolsStep
        connector={connector}
        authType={authType}
        operations={operations}
        selected={selectedOps}
        onSelected={setSelectedOps}
        preview={tools}
      />
    ),
    [DONE]: installed ? <DoneStep app={installed.connector} issues={installed.issues} /> : null,
  };

  const body = (
    <Stack gap={16}>
      {notice !== undefined && (
        <Card title={t("wizard.noticeTitle")}>
          <Text tone="warn">{notice}</Text>
        </Card>
      )}
      {error !== undefined && <FormError message={error.message} extra={error.extra} />}
      {stepContent[step]}
    </Stack>
  );

  return {
    steps: WIZARD_STEPS.map((s) => t(`wizard.steps.${s}`)),
    current: step,
    actionRow,
    body,
  };
}
