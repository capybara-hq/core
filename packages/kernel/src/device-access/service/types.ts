import type { DeviceAccessScope, Logger, ToolCallContext } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { DeviceAccess } from "../../devices/access.js";
import type { ConversationDevices } from "../../devices/conversation-devices.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { DeviceProjectReach } from "../../sandbox/device-sandbox.js";
import type { DeviceServices } from "../../sandbox/device-services.js";
import type {
  LoopbackGrantKey,
  LoopbackGrantRow,
  LoopbackGrants,
} from "../../sandbox/loopback-grants.js";
import type { DeviceProviders } from "../../sandbox/providers.js";
import type { CommandReviewService } from "../../sandbox/review/review.service.js";
import type { SandboxUseContext } from "../../sandbox/use-context.js";
import type { ApprovalsService } from "../../tools/approvals.service.js";
import type { CallScope } from "../../tools/call-scope.js";
import type { QuestionsService } from "../../tools/questions.service.js";
import type { ViewerSnapshot } from "../../ui/viewer-binding.js";
import type { DeviceSiteGrants } from "../site-grants.js";

/** A viewer ticket's key prefix (`capk:device-stream-ticket:<id>`, single use, compare and delete). */
export const DEVICE_STREAM_TICKET_PREFIX = "capk:device-stream-ticket:";

/** How long a viewer ticket lives, in seconds. */
export const DEVICE_STREAM_TICKET_TTL_SECONDS = 60;

/**
 * The longest a service's busy answer holds a roll onto the same files, counted from the first
 * busy answer (`capk:device-service-roll-held:<device>:<service>:<digest>`, the first answer's
 * time, a TTL of twice this).
 */
export const ROLL_HOLD_CAP_MS = 60 * 60_000;
export const ROLL_HOLD_PREFIX = "capk:device-service-roll-held:";

/** How long the roll check waits for a running service's answer (`DEVICE_SERVICE_ROLL_CHECK`). */
export const ROLL_CHECK_TIMEOUT_MS = 5_000;

/** How long a service refresh after a loopback grant change may take. */
export const REFRESH_TIMEOUT_MS = 30_000;
/** The refresh bound under a route deadline (routes design, "Panel refresh within the route budget"). */
export const ROUTE_REFRESH_TIMEOUT_MS = 8_000;
/**
 * What a clamped refresh leaves of the route budget for the answer (#2275 F6): the refresh times
 * out first, so a committed grant or revoke answers before the route's hard deadline.
 */
export const ROUTE_ANSWER_MARGIN_MS = 1_000;

export const ROUTE_BUDGET_SPENT_TEXT =
  "The route's device access time is spent; nothing was sent. Load the panel again.";

/** What a viewer ticket records: the viewer opens exactly this service of exactly this device. */
export interface DeviceStreamTicket {
  browserScopeId?: string;
  binding: string;
  proofHash: string;
  proofExp: number;
  sessionId: string;
  orgId: string;
  accountId: string;
  conversationId: string;
  /**
   * The root of `conversationId`'s tree at mint (itself outside sub-agents): the viewer context
   * the kernel writes first on the service stream names it.
   */
  rootConversationId: string;
  deviceId: string;
  providerName: string;
  /** The ceiling under which the viewer was issued (absent at the default machine ceiling). */
  projectReach?: DeviceProjectReach;
  service: string;
  extension: string;
}

/** The calling extension and the services its approved manifest declares. */
export interface DeviceAccessCaller {
  extension: string;
  services: readonly string[];
  /** The package the calling instance was loaded from (null or absent: not an install record). */
  sha256?: string | null;
  /** A config-declared instance's revision (no package): its grant is keyed by it. */
  revision?: { version: string; sha512: string };
  /** Host-only evidence from the local target lease when this placement was requested. */
  localReadGrant?: { generation: number; realm: "isolated" | "in-process" };
  /** True once the calling instance is being replaced or unloaded (it drains its calls). */
  superseded?: () => boolean;
  /**
   * The approved manifest declares `permissions.deviceAccess.loopbackPorts: true`: its services may
   * be granted local ports of the device (browser loopback port grants design).
   */
  loopbackPorts: boolean;
  siteAccess?: boolean;
  /**
   * The approved manifest's `permissions.deviceAccess.hostServices`: the services that may run on
   * the owner's machine outside the device sandbox (`HostServiceAccess`).
   */
  hostServices?: readonly string[];
  /**
   * The verified viewer of the route request this call serves (5.1e PR 3b), passed explicitly: the
   * in-process ctx reads it from the current request, the isolated broker from its route scope.
   * Absent or null: no viewer, and the panel paths refuse.
   */
  viewer?: ViewerSnapshot | null;
  /**
   * A route invocation's deadline (`performance.now()` clock): a loopback refresh is then clamped
   * to {@link ROUTE_REFRESH_TIMEOUT_MS} so the route answers within its budget.
   */
  routeDeadline?: number;
  /**
   * A route invocation's abort signal (#2275 D1): the client went away or the invocation ended. A
   * viewer request stops with it as well as with its timeout.
   */
  routeSignal?: AbortSignal;
}

/** The device a scope-based call works on, after the owner checks. */
export interface ScopedDevice {
  orgId: string;
  conversationId: string;
  rootConversationId: string;
  deviceId: string;
  provider: string;
}

/** The key a listing binds: owner, org, exact conversation, root, device and qualified service. */
export interface LoopbackListingKey {
  orgId: string;
  ownerAccountId: string;
  conversationId: string;
  rootConversationId: string;
  deviceId: string;
  serviceId: string;
}

/**
 * Live adapter exposing `DeviceAccessService` dependencies, authority-minting seams,
 * transactional boundaries, and spied methods to submodules. Cross-method calls route through
 * `this` on the service instance so `@Transactional` decorators, pinned authority checks, and
 * `vi.spyOn` test seams keep working identically.
 */
export interface DeviceAccessHost {
  readonly db: KernelSchemaDb;
  readonly redis: Redis;
  readonly config: Pick<KernelConfigService, "get">;
  readonly services: DeviceServices;
  readonly review: Pick<CommandReviewService, "review">;
  readonly devices: Pick<ConversationDevices, "forTool" | "reviewFacts">;
  readonly access: Pick<DeviceAccess, "usable">;
  readonly questions: Pick<QuestionsService, "answer">;
  readonly providers: Pick<DeviceProviders, "forDevice">;
  readonly log: Logger;
  readonly registry: Pick<ExtensionRegistry, "current">;
  readonly loopback: Pick<LoopbackGrants, "grantIn" | "revoke" | "liveForRoot" | "refusalNow">;
  readonly approvals: Pick<ApprovalsService, "settleLoopbackAsks">;
  readonly site: DeviceSiteGrants;

  recordAuthorizedServiceLaunch(
    call: Pick<ToolCallContext, "orgId" | "accountId">,
    deviceId: string,
    detail: Record<string, unknown> & { serviceId: string },
  ): Promise<string>;
  grantInTx(key: LoopbackGrantKey, accountId: string): Promise<LoopbackGrantRow>;
  callUse(
    call: DeviceAccessScope,
    rootConversationId: string,
    scope: CallScope,
    ifRunning?: boolean,
  ): Promise<SandboxUseContext>;
  scopedDevice(caller: DeviceAccessCaller, scope: DeviceAccessScope): Promise<ScopedDevice>;
  unattendedTree(d: ScopedDevice): Promise<boolean>;
  loopbackKey(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
    port: number | null,
  ): Promise<{ d: ScopedDevice; key: LoopbackGrantKey }>;
  refreshLoopback(
    d: ScopedDevice,
    serviceId: string,
    caller: Pick<DeviceAccessCaller, "viewer" | "routeDeadline">,
    scope: DeviceAccessScope,
  ): Promise<void>;
  rootOf(conversationId: string): Promise<string>;
  mintTicket(
    scope: DeviceAccessScope,
    service: string,
    caller: DeviceAccessCaller,
  ): Promise<{ id: string; url: string; expiresAt: string }>;
  ticketCheck(
    t: DeviceStreamTicket,
    activity?: boolean,
  ): Promise<"stands" | "revoked" | "provider_off">;
  liveViewer(sessionId: string, accountId: string): Promise<boolean>;
}
