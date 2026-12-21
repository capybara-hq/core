import type { AdminPrivateEndpointGap } from "./admin";
import { apiFetch } from "./api";

// Wire contract from the draft extension permissions schemas in core #1474 (2bb8b044f).
type IsolationCheck = "guard_reachability" | "engine_runtime" | "image" | "postgres_socket";

interface ReplicaIsolation {
  replicaId: string;
  state: "available" | "failing" | "not_configured";
  failedCheck: IsolationCheck | null;
  probedAt: string | null;
}

interface PausedPlugin {
  plugin: string;
  version: string;
  replicas: string[];
  servingVersions: string[];
  serving: "serving" | "none" | "unknown";
}

export interface PersonalStorageStatus {
  state: "verified" | "unavailable";
  plugin: "object-store-s3";
  version?: string;
}

export type StorageObservation =
  | { state: "verified"; version: string }
  | { state: "unavailable" | "unverified" };

/** A failed refresh leaves the last response in the query cache, without fresh evidence. */
export function storageObservation(
  status: PersonalStorageStatus | undefined,
  refreshFailed = false,
): StorageObservation | undefined {
  if (!status) return undefined;
  if (refreshFailed) return { state: "unverified" };
  if (status.state === "unavailable") return { state: "unavailable" };
  return status.state === "verified" && status.version
    ? { state: "verified", version: status.version }
    : { state: "unverified" };
}

export type AdminIsolationStatus =
  | { state: "not_configured"; personalStorage?: PersonalStorageStatus }
  | {
      state: "available" | "failing" | "unknown";
      replicas: ReplicaIsolation[];
      paused: PausedPlugin[];
      privateEndpointGaps: AdminPrivateEndpointGap[];
    };

export const getAdminIsolation = () =>
  apiFetch<AdminIsolationStatus>("/api/v1/admin/extension-isolation");

export const ISOLATION_PREFLIGHT_DOCS =
  "https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#host-preflight";

export function isolationPrecheckCommand(kernelVersion: string): string {
  // Encode shell metacharacters as well as URL delimiters before inserting the release tag.
  const release = encodeURIComponent(kernelVersion).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `curl -fsSL https://raw.githubusercontent.com/capybara-hq/core/v${release}/docker/isolation-host/setup.sh -o capybara-isolation-setup.sh && sudo bash capybara-isolation-setup.sh precheck --compose-dir /opt/capybara`;
}
