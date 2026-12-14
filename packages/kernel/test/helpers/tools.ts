// biome-ignore-all lint/suspicious/noExplicitAny: test pools carry no schema types
import type { Logger } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { Kysely } from "kysely";
import { AutomationStore } from "../../src/automations/store.js";
import type { KernelConfig } from "../../src/config/schema.js";
import type { EventLog } from "../../src/conversations/event-log.js";
import { ConversationLeakCheck } from "../../src/conversations/leak-check.js";
import type { Keyring } from "../../src/ctx/secrets.js";
import type { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import type { ReplicaStatusStore } from "../../src/extensions/sources.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { KernelEvents } from "../../src/infra/events/kernel-events.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger, type KernelLogger } from "../../src/log.js";
import { safeFetch } from "../../src/net/safe-fetch.js";
import type { HookRunner } from "../../src/runtime/hook-calls.js";
import type { NetworkRunState } from "../../src/sandbox/network-grants.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { Breaker } from "../../src/tools/breaker.js";
import { ConnectorReferences } from "../../src/tools/connector-references.js";
import { Credentials } from "../../src/tools/credentials.js";
import type { OrgToolSwitches } from "../../src/tools/org-tool-switches.js";
import { ToolOutputs } from "../../src/tools/outputs.js";
import {
  type DecidePolicy,
  ToolPipeline,
  type ToolPipelineHooks,
} from "../../src/tools/pipeline.js";
import { QuestionsService } from "../../src/tools/questions.service.js";
import type { ToolRegistry } from "../../src/tools/registry.js";
import { handlesFor } from "./identity.js";

const quiet = createLogger("error", { write: () => {} });

/** A config holder over a config getter (what the tools providers read). */
export function configFrom(config: () => unknown): Pick<KernelConfigService, "get"> {
  return { get: () => config() as KernelConfig };
}

/** The context-aware database handle of a test's Kysely (one per Kysely object). */
export function kernelDbFor(db: Kysely<any>): KernelDb {
  return handlesFor(db).db;
}

export function outputsFor(db: Kysely<any>, config: () => unknown): ToolOutputs {
  return new ToolOutputs(kernelDbFor(db), configFrom(config));
}

export function breakerFor(redis: Redis, config: () => unknown): Breaker {
  return new Breaker(redis, configFrom(config));
}

/**
 * Credentials over a test's Kysely. Without `oauth` the OAuth refresh has no lock or Redis (static
 * credentials only).
 */
export function credentialsFor(
  db: Kysely<any>,
  keyring: Keyring,
  log: KernelLogger = quiet,
  oauth?: {
    config: () => unknown;
    locks: Pick<LockService, "lease" | "releaseIf" | "renew">;
    redis: Pick<Redis, "exists">;
  },
): Credentials {
  return new Credentials(
    kernelDbFor(db),
    keyring,
    log,
    configFrom(oauth?.config ?? (() => ({}))),
    oauth?.locks ?? (undefined as never),
    oauth?.redis ?? (undefined as never),
    { run: (_owner, _scope, work) => work(safeFetch), fenceAfterCommit: () => {} },
  );
}

/** No run resumes here: a hand-built decision leaves its run as it is (no kernel, no outbox). */
const noResume = { resumeIn: async () => "not-waiting" as const };
/** No outbox here: a hand-built watched ask owes no poll (nothing would consume it). */
const noOutbox = { add: async () => true };
/** No advisory lock here: a hand-built watched ask checks its cap without one. */
const noWatchLock = { lock: async () => {} };

/**
 * The approvals over a test's Kysely and an event log; `events` gets `approval.decided`.
 * `registry`: the agent's tools a trial run's kept approval is checked against (default: none, so
 * no trial approval becomes a task grant).
 */
export function approvalsFor(
  db: Kysely<any>,
  eventLog: EventLog,
  config: () => unknown,
  events: KernelEvents = new KernelEvents(quiet),
  registry: Pick<ToolRegistry, "forAgent"> = {
    forAgent: async () => ({ tools: [], unavailable: [], hidden: [], toolSearch: false }),
  },
): ApprovalsService {
  const h = handlesFor(db);
  return new ApprovalsService(
    h.db,
    configFrom(config),
    eventLog,
    events,
    h.txHost,
    new AutomationStore(),
    registry,
    undefined as never,
    // no sandbox config here: an org's egress is open (a trial's network grants are kept)
    {
      ceilingLimits: async () => ({
        cpu: 1,
        memoryMb: 512,
        diskMb: 1024,
        maxCommandSeconds: 60,
        network: { kind: "open-public" as const, hosts: [] },
      }),
    },
    noResume,
    new ConversationLeakCheck(h.db),
    // no person field approval is decided here
    {
      sealIn: async () => {
        throw new Error("no sealed person inputs in a hand-built approvals service");
      },
    },
    // no network ask is added to a device's list here
    {
      needsOwnerDecision: async () => false,
      supportsOwnerOperation: async () => false,
      lockNetworkAddSubject: async () => {
        throw new Error("no device list in a hand-built approvals service");
      },
      addNetworkHostsIn: async () => {
        throw new Error("no device list in a hand-built approvals service");
      },
    },
    // no invalidation hints from a hand-built approvals service
    { publishAfterCommit: () => undefined },
  );
}

/** The questions over a test's Kysely and an event log; `events` gets `question.answered`. */
export function questionsFor(
  db: Kysely<any>,
  eventLog: EventLog,
  config: () => unknown,
  events: KernelEvents = new KernelEvents(quiet),
): QuestionsService {
  const h = handlesFor(db);
  return new QuestionsService(
    h.db,
    configFrom(config),
    eventLog,
    events,
    h.txHost,
    noResume,
    noOutbox,
    noWatchLock,
  );
}

/** What a hand-built pipeline runs on (the shape of the old `ToolPipelineDeps`). */
export interface PipelineTestDeps {
  db: Kysely<any>;
  eventLog: EventLog;
  registry: Pick<ToolRegistry, "forAgent" | "findEnabledConnector" | "handler"> &
    Partial<Pick<ToolRegistry, "watcher" | "silentRefusal">>;
  credentials: Pick<Credentials, "injection" | "onUnauthorized">;
  /** The registry the pipeline's connector references come from (default: a fresh one). */
  connectorReferences?: ConnectorReferences;
  breaker: Pick<Breaker, "check" | "failure" | "success">;
  outputs: Pick<ToolOutputs, "save" | "load">;
  approvals: Pick<
    ApprovalsService,
    | "request"
    | "forCall"
    | "networkForCall"
    | "requestNetwork"
    | "commandForCall"
    | "requestCommand"
  > &
    /**
     * Absent: the call never has a secure input (a request then fails the test); a hand-built
     * pipeline has no loopback grants, so it never asks about a loopback port.
     */
    Partial<
      Pick<
        ApprovalsService,
        | "requestSecureInput"
        | "secureInputForCall"
        | "requestLoopback"
        | "requestSiteAccess"
        | "decidePrivateAskAutomatically"
      >
    >;
  questions: Pick<QuestionsService, "ask" | "forCall">;
  config: () => unknown;
  log: Logger;
  replicas?: Pick<ReplicaStatusStore, "isolationRefusesKey">;
  decidePolicy?: DecidePolicy;
  hooks?: ToolPipelineHooks;
  pluginHooks?: HookRunner;
  /** The effective configs (default: every org follows the platform with an empty config). */
  effective?: Pick<EffectiveConfigs, "get">;
  /** The org tool switches (default: none off). */
  switches?: Pick<OrgToolSwitches, "isToolOff">;
  /** The run's network grants (default: none: no network ask). */
  networkGrants?: { runState(runId: string, deviceId?: string): Promise<NetworkRunState> };
  /**
   * The device's sandbox: its per-call host ceiling and whether its provider enforces an
   * allowlist (default: none: no network ask).
   */
  sandbox?: Pick<SandboxService, "ensureRunning" | "hostRefusal"> &
    Partial<Pick<SandboxService, "nearestGitRoots">>;
  onToolsChanged?: (orgId: string, connectorId: string) => void;
  /**
   * The `conversation.panel` contribution ids of each extension (default: none, so an
   * `InputRequired.open` is dropped).
   */
  panels?: Record<string, string[]>;
}

/** Approvals for a pipeline: a double without secure inputs gets "none" and a failing request. */
type Filled = Pick<
  ApprovalsService,
  | "requestSecureInput"
  | "secureInputForCall"
  | "requestLoopback"
  | "requestSiteAccess"
  | "decidePrivateAskAutomatically"
>;

function withSecureInputs(a: PipelineTestDeps["approvals"]): Filled & typeof a {
  if (
    a.requestSecureInput !== undefined &&
    a.secureInputForCall !== undefined &&
    a.requestLoopback !== undefined &&
    a.requestSiteAccess !== undefined &&
    a.decidePrivateAskAutomatically !== undefined
  ) {
    return a as Filled & typeof a;
  }
  // the prototype chain keeps a service instance's own methods
  return Object.assign(Object.create(a) as typeof a, {
    ...(a.secureInputForCall === undefined && { secureInputForCall: async () => null }),
    ...(a.requestSecureInput === undefined && {
      requestSecureInput: async (): Promise<never> => {
        throw new Error("this test pipeline has no secure input requests");
      },
    }),
    ...(a.requestLoopback === undefined && {
      requestLoopback: async (): Promise<never> => {
        throw new Error("this test pipeline has no loopback port asks");
      },
    }),
    ...(a.requestSiteAccess === undefined && {
      requestSiteAccess: async (): Promise<never> => {
        throw new Error("this test pipeline has no site access asks");
      },
    }),
    ...(a.decidePrivateAskAutomatically === undefined && {
      decidePrivateAskAutomatically: async (): Promise<never> => {
        throw new Error("this test pipeline has no private address asks");
      },
    }),
  }) as Filled & typeof a;
}

/** A tool pipeline over test doubles (no extension host: inline cards are dropped). */
export function pipelineFor(d: PipelineTestDeps): ToolPipeline {
  const h = handlesFor(d.db);
  const onToolsChanged = d.onToolsChanged;
  return new ToolPipeline(
    h.db,
    d.eventLog,
    // no sub-agent dispatch: `agent` calls are refused
    undefined,
    // no messages between agents: `SendMessage` / `SubagentHandback` calls are refused
    undefined,
    { watcher: () => undefined, silentRefusal: () => undefined, ...d.registry },
    d.credentials,
    d.breaker,
    d.outputs,
    withSecureInputs(d.approvals),
    d.questions,
    configFrom(d.config),
    d.log,
    d.pluginHooks !== undefined || d.panels !== undefined
      ? ({
          hooks: d.pluginHooks,
          current: (plugin: string) => {
            const ids = d.panels?.[plugin];
            if (ids === undefined) return undefined;
            return {
              ui: ids.map((id) => ({ slot: { id: "conversation.panel" }, contribution: { id } })),
            };
          },
        } as never)
      : undefined,
    onToolsChanged
      ? {
          onToolsChanged: async (orgId, connectorId) => {
            onToolsChanged(orgId, connectorId);
          },
        }
      : undefined,
    d.effective ?? {
      get: async () => ({ ok: true, config: {}, source: "platform" }),
    },
    d.switches ?? { isToolOff: async () => false },
    h.txHost,
    {
      ...d.hooks,
      ...(d.decidePolicy !== undefined && { decidePolicy: d.decidePolicy }),
    },
    d.networkGrants,
    // the command review, review facts, permission authority, call grants, auto grants and
    // locks: absent in a hand-built pipeline
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    d.sandbox === undefined || d.sandbox.nearestGitRoots !== undefined
      ? (d.sandbox as Pick<SandboxService, "nearestGitRoots"> & typeof d.sandbox)
      : // no git root lookups: a directory proposal is the directory itself (the prototype chain
        // keeps a service instance's own methods)
        Object.assign(Object.create(d.sandbox) as typeof d.sandbox, {
          nearestGitRoots: async () => new Map<string, string>(),
        }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    d.replicas,
    // connector calls get one-use credential references, as in the kernel
    d.connectorReferences ?? new ConnectorReferences(),
  );
}
