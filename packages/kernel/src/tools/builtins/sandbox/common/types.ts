import type { Logger, SandboxHandle, SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { BackgroundTaskFinisher } from "../../../../background/finish.js";
import type { BackgroundTaskStopper } from "../../../../background/stop.js";
import type { BackgroundTaskStore } from "../../../../background/store.js";
import type { ChildAgent } from "../../../../conversations/agent-tree.js";
import type { EventLog } from "../../../../conversations/event-log.js";
import type { ConversationDevices } from "../../../../devices/conversation-devices.js";
import type { FileDeliveries } from "../../../../files/deliveries.js";
import type { ReferencedFiles } from "../../../../files/referenced-files.js";
import type { KernelConfigService } from "../../../../infra/config/kernel-config.service.js";
import type { SandboxPreparation } from "../../../../sandbox/held-operations.js";
import type { ManagedDeviceContextPort } from "../../../../sandbox/managed-device-context.js";
import type { HeldProvider, SandboxService } from "../../../../sandbox/sandbox.service.js";
import type { StorageService } from "../../../../storage/storage.service.js";
import type { ReadFileDeps } from "../read.js";

/** Sandbox tool dependencies (resolved per call; no process-memory state across replicas). */
export interface SandboxToolDeps {
  /**
   * Every device call is a managed operation (`withOperations`). `pathLease` may be absent (test
   * stubs): the kernel's own file writes then take no path lease. `currentInstance` too: a
   * background `Bash` launch records the instance it started in; and `ifRunning`, which
   * `TaskOutput` reads a task through.
   */
  sandbox: Pick<SandboxService, "withOperations"> &
    Partial<Pick<SandboxService, "pathLease" | "currentInstance" | "ifRunning">>;
  /**
   * The device a call enters: the root conversation's, checked for its owner every call.
   * `usableNow` (absent in test stubs: the device's provider serves the org) tells a listing
   * whether a conversation's device has its provider on in the org (ruling R8).
   */
  devices: Pick<ConversationDevices, "forTool"> &
    Partial<Pick<ConversationDevices, "usableNow" | "unusableReason">>;
  /** Background `Bash` tasks; absent in test stubs, where `run_in_background` is refused. */
  background?: Pick<
    BackgroundTaskStore,
    "releaseStop" | "get" | "advanceOffset" | "runningOwnedBy" | "finishedOwnedBy"
  > &
    Partial<Pick<BackgroundTaskStore, "reserveManaged" | "failManagedPreEffect">>;
  /**
   * Whether `id` is a sub-agent conversation in the tree under `rootConversationId` (TaskOutput /
   * TaskStop tell a sub-agent's agentId apart from an unknown task id), and the sub-agents a
   * conversation dispatched itself (`TaskList`); absent in test stubs.
   */
  subagents?: {
    inTree(rootConversationId: string, id: string): Promise<boolean>;
    childrenOf(orgId: string, conversationId: string): Promise<ChildAgent[]>;
  };
  /**
   * What `TaskOutput` and `TaskStop` finish and stop tasks with; absent in test stubs, where both
   * answer that background tasks are not available.
   */
  tasks?: {
    finisher: Pick<BackgroundTaskFinisher, "finish">;
    stopper: Pick<BackgroundTaskStopper, "stop">;
  };
  /** The files sent into a conversation that `FetchAttachment` copies (file library). */
  attachments: Pick<ReferencedFiles, "listForConversation" | "openForConversation">;
  storage: Pick<StorageService, "kernel" | "deployment" | "available">;
  /** `Deliver`'s blobs and delivery transaction (file library spec §4); absent in test stubs. */
  deliveries?: Pick<FileDeliveries, "ensureBlob" | "appendDelivered">;
  /**
   * `readDeliveryScope`: `Deliver`'s delivery scope (truthful delivery spec §2). `publishChanged`:
   * `Deliver` announces `changed: files` (UI refresh B).
   */
  eventLog: Pick<EventLog, "append" | "latestFileState" | "readDeliveryScope"> &
    Partial<Pick<EventLog, "publishChanged" | "findByIdem">>;
  config: Pick<KernelConfigService, "get">;
  /** Where a mapped provider failure keeps its raw error (warn); absent in test stubs. */
  log?: Pick<Logger, "warn">;
  /**
   * The managed device context writer (permission context replay spec B3): it records the marked
   * device paths before any preparation or user callback of every device call.
   */
  managedDeviceContext: ManagedDeviceContextPort;
  /**
   * `Read` beyond the device (vision-read design §1): reads by `file_id`, images shown or read by
   * the vision purpose, their stored copies. Absent in test stubs: `Read` then reads the device
   * only, and an image is reported as a binary file.
   */
  read?: ReadFileDeps;
}

/**
 * The sandbox a callback gets: the instance handle, the provider (every call a managed operation
 * under the admitted scope) and the call's signal combined with the lease's (pass it to every
 * provider call). The file tools' paths are bounded by each operation's admitted scope (project
 * roots plus directory grants, protected paths excluded), which the device enforces, as for
 * `Bash`, never by the device's tier or its outside-sandbox setting; the kernel checks only a
 * path's shape (`checkToolPath`).
 */
export interface SandboxSession {
  notices?: readonly string[];
  /** The device the call runs in (path leases are taken on it). */
  deviceId: string;
  h: SandboxHandle;
  /** The instance's roots: every path the call builds or checks is under one of them. */
  roots: SandboxRoots;
  /**
   * The conversation's working root (`workingRootOf`): the bound project's root, else
   * `roots.workspace`. `Bash` runs here, `Glob` / `Grep` search here by default and a relative
   * file-tool path resolves against it; it never changes what `checkToolPath` accepts.
   */
  workingRoot: string;
  p: HeldProvider;
  signal: AbortSignal;
}

/** A trusted copy's session: the three preparation methods, scoped to the declared roots. */
export interface PreparationSession {
  deviceId: string;
  roots: SandboxRoots;
  signal: AbortSignal;
  p: SandboxPreparation;
}
