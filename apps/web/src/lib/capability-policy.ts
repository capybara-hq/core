import { apiFetch } from "./api";

/** Versionless points accepted by the platform capability controller. */
export type PlatformCapabilityPoint =
  | "channel"
  | "context"
  | "conversation-target"
  | "device-provider"
  | "directory"
  | "file-preview"
  | "model-provider"
  | "push-provider"
  | "trigger-source"
  | "web-fetch"
  | "web-search";

/** The stored preference and its effective state at the scope of the request. */
export interface CapabilityProviderView {
  point: PlatformCapabilityPoint;
  extension: string;
  enabled: boolean;
  effective: boolean;
}

type CapabilityScope =
  | { kind: "platform"; point: PlatformCapabilityPoint }
  | {
      kind: "org";
      orgId: string;
      point: "context";
    };

function capabilityPath(scope: CapabilityScope) {
  const base = scope.kind === "platform" ? "/admin" : `/orgs/${encodeURIComponent(scope.orgId)}`;
  return `/api/v1${base}/capability-availability/${scope.point}`;
}

export function listCapabilityProviders(scope: CapabilityScope, signal?: AbortSignal) {
  return apiFetch<{ providers: CapabilityProviderView[] }>(capabilityPath(scope), {
    signal: signal ?? null,
  });
}

export function setCapabilityProvider(scope: CapabilityScope, extension: string, enabled: boolean) {
  return apiFetch<CapabilityProviderView>(
    `${capabilityPath(scope)}/${encodeURIComponent(extension)}`,
    {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    },
  );
}
