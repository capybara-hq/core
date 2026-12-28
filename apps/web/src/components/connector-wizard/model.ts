import type { ActionRowProps } from "@capybara-hq/design";
import type { ReactNode } from "react";
import { ApiClientError } from "../../lib/api";
import type {
  AuthType,
  ConnectorAuth,
  ConnectorEndpoint,
  ConnectorKind,
  ConnectorOperation,
  CredentialValue,
  Ownership,
  TokenAuthMethod,
  ToolPolicy,
  ToolPreview,
} from "../../lib/connectors";
import {
  AUTH_TYPES,
  buildCredential,
  buildOAuthClient,
  type EMPTY_CREDENTIAL,
  type EMPTY_OAUTH_CLIENT,
} from "../ConnectorForm";

/** Wizard steps: endpoint type -> endpoint & spec -> auth -> tools & default policy -> done. */
export const WIZARD_STEPS = ["type", "endpoint", "auth", "tools", "done"] as const;
export const [TYPE, ENDPOINT, AUTH, TOOLS, DONE] = [0, 1, 2, 3, 4] as const;

export const NAME_MAX = 80;
export const SLUG_MAX = 24;
/** Maximum size of an uploaded OpenAPI document (matches connector limit). */
export const MAX_SPEC_BYTES = 2 * 1024 * 1024;

/** All authentication types selectable in the wizard (static + OAuth). */
export const WIZARD_AUTH_TYPES = [...AUTH_TYPES, "oauth_code", "oauth_client"] as const;
export type WizardAuthType = (typeof WIZARD_AUTH_TYPES)[number];

export type OAuthDraft = {
  discovery: "mcp" | "manual";
  authorizationUrl: string;
  tokenUrl: string;
  /** Space-separated scopes. */
  scopes: string;
  client: "dcr" | "manual";
  tokenAuthMethod: "" | TokenAuthMethod;
};

export type SpecFile = { name: string; text: string };
export type WizardError = { message: string; extra: string[] };

/**
 * What the wizard starts from for a pending connector of an agent (ruling P4-7): the protocol,
 * the endpoint (MCP url or OpenAPI document url) and the name; `pending` words a refusal under
 * `customConnectors = deny` for that case (a super admin must allow custom connectors).
 */
export interface WizardPrefill {
  kind: ConnectorKind;
  endpoint: string;
  name: string;
  pending: boolean;
}

/** Result of {@link useConnectorWizard}: the page passes these into WizardPage. */
export type ConnectorWizardView = {
  steps: string[];
  current: number;
  actionRow: ActionRowProps;
  body: ReactNode;
};

export const oauthDefaults = (connector: ConnectorKind): OAuthDraft => ({
  discovery: connector === "mcp" ? "mcp" : "manual",
  authorizationUrl: "",
  tokenUrl: "",
  scopes: "",
  client: connector === "mcp" ? "dcr" : "manual",
  tokenAuthMethod: "",
});

/** One header name per line, trimmed and excluding empty lines. */
export const headerNames = (raw: string) =>
  raw
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s !== "");

export const scopeList = (raw: string) => raw.split(/\s+/).filter((s) => s !== "");

/**
 * Default policy for an OpenAPI operation (consistent with connector annotations and kernel
 * derivation): GET / HEAD are read-only -> allow; DELETE is destructive -> ask; others without
 * annotations -> ask.
 */
export function operationPolicy(method: string): {
  policy: ToolPolicy;
  hint: "readOnly" | "destructive" | "none";
} {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return { policy: "allow", hint: "readOnly" };
  if (m === "DELETE") return { policy: "ask", hint: "destructive" };
  return { policy: "ask", hint: "none" };
}

export function annotationHint(t: ToolPreview): "readOnly" | "destructive" | "none" {
  if (t.annotations?.readOnlyHint === true) return "readOnly";
  if (t.annotations?.destructiveHint === true) return "destructive";
  return "none";
}

export function resolvePrimaryLabel(
  step: number,
  labels: { install: string; openConnector: string; next: string },
): string {
  if (step === TOOLS) return labels.install;
  if (step === DONE) return labels.openConnector;
  return labels.next;
}

export function buildEndpoint(params: {
  connector: ConnectorKind;
  url: string;
  specSource: "url" | "file";
  specUrl: string;
  specFile: SpecFile | undefined;
  baseUrl: string;
  operations: ConnectorOperation[] | undefined;
  selectedOps: Set<string>;
  withOperations: boolean;
}): ConnectorEndpoint {
  if (params.connector === "mcp") return { url: params.url.trim() };
  const ops =
    params.withOperations &&
    params.operations !== undefined &&
    params.selectedOps.size < params.operations.length
      ? params.operations.filter((o) => params.selectedOps.has(o.id)).map((o) => o.id)
      : undefined;
  return {
    ...(params.specSource === "url"
      ? { specUrl: params.specUrl.trim() }
      : { specText: params.specFile?.text ?? "" }),
    ...(params.baseUrl.trim() !== "" ? { baseUrl: params.baseUrl.trim() } : {}),
    ...(ops !== undefined ? { operations: ops } : {}),
  };
}

export function buildAuth(params: {
  authType: WizardAuthType;
  ownership: Ownership;
  keyIn: "header" | "query";
  keyName: string;
  names: string[];
  oauth: OAuthDraft;
  client: typeof EMPTY_OAUTH_CLIENT;
}): ConnectorAuth {
  const { authType, ownership, keyIn, keyName, names, oauth, client } = params;
  const scopes = scopeList(oauth.scopes);
  const method = oauth.tokenAuthMethod === "" ? {} : { tokenAuthMethod: oauth.tokenAuthMethod };
  switch (authType) {
    case "none":
      return { type: "none" };
    case "api_key":
      return { type: "api_key", ownership, in: keyIn, name: keyName.trim() };
    case "headers":
      return { type: "headers", ownership, names };
    case "oauth_code":
      return {
        type: "oauth_code",
        ownership: "personal",
        discovery: oauth.discovery,
        ...(oauth.discovery === "manual"
          ? { authorizationUrl: oauth.authorizationUrl.trim(), tokenUrl: oauth.tokenUrl.trim() }
          : {}),
        ...(scopes.length > 0 ? { scopes } : {}),
        client: oauth.client,
        ...(oauth.client === "manual" && client.clientSecret !== "" ? method : {}),
      };
    case "oauth_client":
      return {
        type: "oauth_client",
        ownership: "org",
        tokenUrl: oauth.tokenUrl.trim(),
        ...(scopes.length > 0 ? { scopes } : {}),
        ...method,
      };
    default:
      return { type: authType, ownership };
  }
}

export function buildWizardCredential(params: {
  authType: WizardAuthType;
  oauth: OAuthDraft;
  client: typeof EMPTY_OAUTH_CLIENT;
  credential: typeof EMPTY_CREDENTIAL;
  names: string[];
}): CredentialValue | undefined {
  if (params.authType === "oauth_client") return buildOAuthClient(params.client);
  if (params.authType === "oauth_code") {
    return params.oauth.client === "manual" ? buildOAuthClient(params.client) : undefined;
  }
  return buildCredential(params.authType as AuthType, params.credential, params.names);
}

/** OAuth connectors require kernel `http.publicUrl` (callback URL); missing reports 400 on `auth`. */
export const isPublicUrlMissingError = (e: unknown): boolean =>
  e instanceof ApiClientError &&
  e.code === "validation_failed" &&
  e.details.some((d) => d.path === "auth" && /publicUrl/.test(d.message));

export const isDcrUnsupportedError = (e: unknown): boolean =>
  e instanceof ApiClientError &&
  e.code === "connector.connect_failed" &&
  e.details.some((d) => d.reason === "dcr_unsupported");

export function formatWizardError(
  e: unknown,
  prefill: WizardPrefill | undefined,
  customDeniedMsg: string,
  errorMessage: (e: unknown) => string,
): WizardError {
  const extra: string[] = [];
  if (e instanceof ApiClientError) {
    for (const d of e.details) extra.push(d.path === "" ? d.message : `${d.path}: ${d.message}`);
    // Connection failure explanation (redacted by kernel): when there are no details, use the message.
    if (e.code === "connector.connect_failed" && e.details.length === 0 && e.message !== e.code) {
      extra.push(e.message);
    }
  }
  const message =
    prefill?.pending === true && e instanceof ApiClientError && e.code === "catalog.custom_disabled"
      ? customDeniedMsg
      : errorMessage(e);
  return { message, extra };
}

export function validateEndpointDraft(
  draft: {
    connector: ConnectorKind;
    name: string;
    url: string;
    specSource: "url" | "file";
    specUrl: string;
    specFile: SpecFile | undefined;
    existingSpecFileError: string | undefined;
  },
  messages: {
    nameRequired: string;
    urlRequired: string;
    specUrlRequired: string;
    specFileRequired: string;
  },
): Record<string, string> {
  const errs: Record<string, string> = {};
  if (draft.name.trim() === "") errs.name = messages.nameRequired;
  if (draft.connector === "mcp" && draft.url.trim() === "") errs.url = messages.urlRequired;
  if (draft.connector === "openapi" && draft.specSource === "url" && draft.specUrl.trim() === "") {
    errs.specUrl = messages.specUrlRequired;
  }
  if (
    draft.connector === "openapi" &&
    draft.specSource === "file" &&
    draft.specFile === undefined
  ) {
    errs.specFile = draft.existingSpecFileError ?? messages.specFileRequired;
  }
  return errs;
}

function validateOAuthDraft(
  authType: "oauth_code" | "oauth_client",
  oauth: OAuthDraft,
  client: typeof EMPTY_OAUTH_CLIENT,
  required: string,
  errs: Record<string, string>,
): void {
  if (authType === "oauth_code" && oauth.discovery === "manual") {
    if (oauth.authorizationUrl.trim() === "") errs.authorizationUrl = required;
    if (oauth.tokenUrl.trim() === "") errs.tokenUrl = required;
  }
  if (authType === "oauth_client" && oauth.tokenUrl.trim() === "") {
    errs.tokenUrl = required;
  }
  const needsClient = authType === "oauth_client" || oauth.client === "manual";
  if (needsClient && client.clientId.trim() === "") errs.clientId = required;
  if (authType === "oauth_client" && client.clientSecret === "") errs.clientSecret = required;
}

export function validateAuthDraft(
  draft: {
    authType: WizardAuthType;
    keyName: string;
    names: string[];
    oauth: OAuthDraft;
    client: typeof EMPTY_OAUTH_CLIENT;
    credential: typeof EMPTY_CREDENTIAL;
  },
  messages: {
    required: string;
    credentialRequired: string;
  },
): Record<string, string> {
  const errs: Record<string, string> = {};
  const { authType, keyName, names, oauth, client, credential } = draft;
  if (authType === "api_key" && keyName.trim() === "") errs.keyName = messages.required;
  if (authType === "headers" && names.length === 0) errs.headerNames = messages.required;
  if (authType === "oauth_code" || authType === "oauth_client") {
    validateOAuthDraft(authType, oauth, client, messages.required, errs);
    return errs;
  }
  // Static auth needs a credential during install to list tools (otherwise 409 credential.missing).
  if (authType !== "none" && buildCredential(authType, credential, names) === undefined) {
    errs.credential = messages.credentialRequired;
  }
  return errs;
}
