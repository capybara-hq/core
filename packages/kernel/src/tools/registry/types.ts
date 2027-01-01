import type {
  ConversationSource,
  HookParentScope,
  InputRequired,
  ToolCallContext,
  ToolResult,
  ToolSpec,
} from "@capybara-hq/plugin-sdk";
import type { AgentDefinition, DisabledToolRef, SubagentTools } from "../../agents/definition.js";
import type { OutsideSandboxExec } from "../../background/launch.js";
import type { EventPayload, ToolView } from "../../conversations/events.js";
import type { EffectiveConfigs } from "../../extensions/effective-config.js";
import type { ExtensionHost } from "../../extensions/host.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { FileCardDetail } from "../../platform/file-ref.js";
import type { PersonFieldSpec } from "../../platform/person-fields.js";
import type { ConversationKindForHooks } from "../../runtime/hook-calls.js";
import type { ExecutionClaim } from "../../runtime/run-execution.js";
import type { BuiltinTools } from "../builtins/builtin-tools.js";
import type { ConnectorAuth, Credentials } from "../credentials.js";
import type { DenialHint, ReportedHost } from "../network-asks.js";
import type { OrgToolSwitches } from "../org-tool-switches.js";

/**
 * What a tool's `unavailable` is asked with: the org, and for a run's listing the root
 * conversation (`conversationId`; the sandbox tools follow its device, ruling R8), whether
 * the run is an eval replay (`replay`: its tool calls are never executed), and a `memo` shared by
 * the tools of one listing (one answer per question per listing).
 */
export interface ToolListingScope {
  orgId: string;
  conversationId?: string;
  replay?: boolean;
  memo?: Map<string, unknown>;
}

/** A problem of a saved definition's `disabledTools` (`path` is `disabledTools.<i>`). */
export interface ToolRefIssue {
  path: string;
  message: string;
}

/**
 * Context passed to builtin tool handlers: extends the SDK's `ToolCallContext` with the tools
 * resolved for this step (used by `ToolSearch`). Plugin handlers still receive `ToolCallContext`.
 */
export interface BuiltinCallContext extends ToolCallContext {
  outsideExec?: OutsideSandboxExec;
  projectWriteRefusal?: (dropped: readonly string[]) => Promise<string | undefined>;
  /** Server execution identity only; operation admission revalidates current PG ownership. */
  executionClaim?: Readonly<ExecutionClaim> | undefined;
  tools?: readonly ResolvedTool[];
  /** Current run id (used when a builtin writes its own event, such as sandbox deliver's `artifact_created`). */
  runId?: string;
  /**
   * Deadline for this run (epoch ms, starting from `runtime.maxRunSeconds`, Ruling M20). The run
   * is aborted at the deadline; sandbox commands tighten their timeout against it so they time out
   * before the deadline and return an actionable explanation to the model.
   * Absent when the run has no duration limit (`runtime.maxRunSeconds` 0): commands are then limited
   * only by `sandbox.limits.maxCommandSeconds` and the tool timeouts.
   */
  runDeadline?: number;
  /**
   * The working root the command review judged this call against (project root spec §4.3): a
   * sandbox tool runs there instead of reading the working root again, so it executes exactly what
   * was reviewed. Absent for a call the review does not cover.
   */
  reviewedWorkingRoot?: string;
  /**
   * The root the command review judged the call against, the workspace included (B-18): on the
   * managed route a held device context naming another root refuses the call as stale before it
   * runs. Absent for a call the review does not cover.
   */
  reviewedAgainstRoot?: string;
  /** Check device authority only when Skill actually needs the sandbox. */
  reviewSkillDevice?: (
    signal: AbortSignal,
  ) => Promise<Pick<BuiltinCallContext, "reviewedWorkingRoot" | "reviewedAgainstRoot">>;
  /**
   * A reviewed `Bash` call under a restricted profile (per-call sandbox escalation): `escalated`
   * when this call was approved to run outside the OS sandbox, `available` when it runs sandboxed
   * but could be retried with `sandbox: "escalated"` on this device. Absent otherwise (Full access,
   * an unattended run, a device or org that forbids it): no escalation hint is given.
   */
  sandboxEscalation?: "available" | "escalated";
  /**
   * A reviewed, restricted `Bash` call on a device or org where running outside the sandbox is
   * not possible: why, in the per-layer words of an escalation refusal (who turns it on). The
   * tool's sandbox hint explains a denial with it instead of inviting an escalation.
   */
  sandboxEscalationRefusal?: string;
  /** The parent run of a sub-agent's run (absent for a top-level run). */
  parentRunId?: string;
  /**
   * A sub-agent's run: the tree's budget window of this run (`SubagentParent.budgetRunId`), which
   * a builtin's own model call (the `WebFetch` extraction) counts its tokens on.
   */
  budgetRunId?: string;
  /**
   * The rest of the run's hook scope, for a builtin that makes a model call of its own (the
   * `WebFetch` extraction fires `model.request` / `model.response`): the step of the call, the
   * agent version of the run, the conversation kind (hooks fire for `chat` and `subagent` only)
   * and, for a sub-agent, where it was dispatched from.
   */
  step?: number;
  agentVersion?: number;
  conversationKind?: ConversationKindForHooks;
  parent?: HookParentScope;
  /**
   * The approval the call runs under: set only when an approved approval of this call, matching
   * its definition and input, let it through (absent for a grant or a policy allow). A `Platform`
   * call that takes a file binds the bytes to the file its card showed.
   */
  approvalId?: string;
  /** This exact call was approved once by the requesting account in an interactive session. */
  personallyConfirmed?: true;
  /**
   * The submitted secure input request of this call (profiles govern every approval, R4): a
   * `Platform` call with person fields reads the person's sealed values by it.
   */
  secureInputId?: string;
  /**
   * The automatic decision the call runs under (`tool_ask_decided`, R2): Auto or the review model,
   * and the file bytes it was bound to (R7). Absent for an approval, a grant or a policy allow.
   */
  decision?: { source: "review-model" | "full-access"; fileSha256?: string };
}

/** One image the builtin `Read` stored for a call (`tool_result.media`, vision-read design §1.2). */
export type ToolResultMedia = NonNullable<EventPayload<"tool_result">["media"]>[number];

/**
 * Result of a builtin tool: extends `ToolResult` with optional `loadedTools` (tool keys loaded by
 * `ToolSearch`, written by the pipeline to `tool_result.loadedTools`) and builtin-only metadata.
 */
export type BuiltinResult =
  | (ToolResult & {
      loadedTools?: string[];
      /**
       * Structured display view (UI refresh B; the pipeline writes it to `tool_result.view` after
       * checking it against `ToolViewSchema`). Builtins only: extension tools cannot set it.
       */
      view?: ToolView;
      /**
       * The `read` copies the builtin `Read` stored for the call (vision-read design §1.2): the
       * pipeline writes them to `tool_result.media` for builtin tools only (a plugin cannot set
       * it); request building shows each image after the step's tool results.
       */
      media?: ToolResultMedia[];
      /**
       * Kernel-internal (never written to the log or sent to the model): the network hosts a
       * foreground command on a device was refused (`Bash`; network ask-to-allow spec §6.2). The
       * pipeline turns it into `network_blocked`, an ask to the device owner or notes.
       * `denialHint`: the sandbox denial line, left out of the content; the pipeline appends the
       * form that goes with its notes (`denialHintFor`).
       */
      networkReport?: {
        deviceId: string;
        blocked: ReportedHost[];
        denialHint?: DenialHint;
        /**
         * A device with an owner: the private hosts the command reached (its report's
         * `network.privateAccess`), audited once per (operation, host).
         */
        privateAccess?: string[];
      };
      /**
       * Kernel-internal (never written to the log or sent to the model): `gh auth login --web`'s
       * device code an exec printed (`Bash`; auto mode spec §6, P-D13). The pipeline turns it into
       * the display-only `device_code` event the web draws as a card.
       */
      loginCode?: { url: string; code: string };
    })
  | InputRequired;

/** Handler for a builtin tool (a plugin's `ToolHandler` is assignable to it). */
export type BuiltinHandler = (input: unknown, ctx: BuiltinCallContext) => Promise<BuiltinResult>;

/** Kernel builtin tool (such as `AskUserQuestion`); its key is `spec.name`. */
export interface BuiltinTool {
  spec: ToolSpec;
  defaultPolicy: "allow" | "ask";
  run: BuiltinHandler;
  /**
   * Execution timeout for this call (ms, computed from validated input); defaults to
   * `tools.timeoutMs`. Sandbox `Bash` adds headroom on top of the command's own timeout.
   */
  timeoutMs?: (input: unknown) => number;
  /** Result spill threshold (characters): min with `tools.outputSpillChars`. Defaults to config only. */
  spillChars?: number;
  /**
   * The factual reason this tool is unavailable for the org right now (English, actionable; it goes
   * into the "tool unavailable" reminder), or null when it is available. May be async (e.g. a
   * per-org extension-point default). See {@link ToolListingScope} for what a listing passes.
   */
  unavailable?: (ctx: ToolListingScope) => Promise<string | null> | string | null;
  /**
   * The spec to list for this org now (kernel-internal; only the agent builtins loop calls it, after
   * `unavailable` returned null), when it depends on the org: the listing shows it, and its hash is
   * the spec's hash. Absent: {@link BuiltinTool.spec}.
   */
  specFor?: (scope: ToolListingScope) => Promise<ToolSpec> | ToolSpec;
  /**
   * A policy key derived from the validated input (Platform tool spec §6.2), or null to use the
   * tool key. With a key, agent and parent policies, grants and approvals are keyed by it (an
   * agent's policy on the tool key still applies on top); the model-visible key stays the tool key.
   * May be async (the `Platform` tool reads the actor's facts); it never throws for bad input:
   * an input that cannot run is a `deny` with a `denyReason`.
   */
  callPolicy?: CallPolicyFn;
}

/** Where a call happens, for {@link BuiltinTool.callPolicy}: the runtime's context, never input. */
export interface CallPolicyContext {
  orgId: string;
  /** The run's trigger account. */
  accountId: string;
  agentId: string;
  conversationId: string;
  /** The root of the conversation tree; absent outside the pipeline (then the conversation itself). */
  rootConversationId?: string;
  /** Null outside a run (a builtin called directly). */
  runId: string | null;
  /** The tool call being decided (a call id is unique within its run). Absent outside the pipeline. */
  callId?: string;
  /**
   * The call's input as the model sent it, before `{"$output": id}` references were resolved
   * (the approval card shows this form). Absent outside the pipeline.
   */
  rawInput?: unknown;
  /** The run's abort signal (a precheck stops with it). Absent outside the pipeline. */
  signal?: AbortSignal;
}

/** {@link BuiltinTool.callPolicy}. */
export type CallPolicyFn = (
  input: unknown,
  ctx: CallPolicyContext,
) => CallPolicy | null | Promise<CallPolicy | null>;

/** What {@link BuiltinTool.callPolicy} returns for one call. */
export interface CallPolicy {
  /** The policy key, e.g. `Platform:skills.create`. */
  key: string;
  /** The default for this call (it replaces the tool's `defaultPolicy`). */
  policy: ToolPolicy;
  /**
   * False: always confirm, only "once": the approval offers only "once" and remembered grants
   * never apply.
   */
  remember: boolean;
  /** The bilingual summary shown on the approval (rendered by the kernel, never by the model). */
  summary?: { zh: string; en: string };
  /** With `policy: "deny"`: the actionable English reason returned as the tool error. */
  denyReason?: string;
  /**
   * The secret fields the person enters for this call (platform web parity spec §4.2): only the
   * asked ones, specs without values. They do not decide the consent (profiles govern every
   * approval, R5): once the call's own policy, grant, approval or profile lets it through, the
   * pipeline raises a secure input request for them (R4) under every profile, and runs the call
   * with its id. It refuses such a call in an unattended run and when the ask would go to a role
   * instead of the person.
   */
  personFields?: { target: { zh: string; en: string }; fields: PersonFieldSpec[] };
  /**
   * Only the person the run works for can consent to this call, because its result is shown once
   * to them (an invitation link, a generated initial password; read by call, R6). It always asks,
   * never a grant or an `allow` (ruling R6 of the parity plan), and the conversation's profile
   * decides that ask (profiles govern every approval, R5); it is refused in an unattended run and
   * when the ask would go to a role instead of the person.
   */
  personOnly?: true;
  /**
   * With `personOnly`: the conversation's profile never decides the ask either (no review model,
   * no full access): the person answers it themself. For a call that changes what the person
   * consents to (`PlatformOperation.personOnly`).
   */
  personDecides?: true;
  /**
   * The file the call takes in place of an upload, as the card shows it (platform web parity spec
   * §5): stored in the approval's `detail.file`, so the approval binds its sha256. Never the bytes.
   */
  file?: FileCardDetail;
}

export type ToolPolicy = "allow" | "ask" | "deny";

export interface ResolvedTool {
  /** Model-visible tool name. */
  key: string;
  source:
    | { kind: "builtin"; name: string }
    | { kind: "plugin"; plugin: string; name: string }
    /** `resources`: kernel-synthesized list_resources / read_resource (see resources.ts), routed to session resources methods. */
    | { kind: "connector"; connectorId: string; name: string; resources?: true };
  /** Stored or registered definition (`name` is the source's original name; description and inputSchema verbatim); model-visible name is `key`. */
  spec: ToolSpec;
  /**
   * The input schema comes from an untrusted source other than a connector (an isolated
   * extension's child): validation strips its executable keywords, like a connector tool's.
   */
  untrustedSchema?: true;
  /** First 16 hex digits of sha256(canonical spec). */
  specHash: string;
  defaultPolicy: ToolPolicy;
  /** The exact registration whose lease must be confirmed for each silent decision. */
  silentDefault?: { generation: number; confirm: () => Promise<boolean> };
  /** Builtin execution timeout (see {@link BuiltinTool.timeoutMs}); defaults to `tools.timeoutMs`. */
  timeoutMs?: (input: unknown) => number;
  /** Builtin result spill threshold (see {@link BuiltinTool.spillChars}). */
  spillChars?: number;
  /**
   * Minimum organization role required to execute (spec 3.6 R1). When the actor's role is lower,
   * the call escalates to a role-targeted approval. Builtin and connector tools leave this unset.
   */
  requiredRole?: OrgRole;
  /** A builtin's per-call policy key (see {@link BuiltinTool.callPolicy}). */
  callPolicy?: CallPolicyFn;
}

/** Unavailable reference: `ref` prefers a model-known tool key (`mcp__docs__search`, `mcp__docs__*`), otherwise `app:<id>`. */
export interface UnavailableTool {
  ref: string;
  reason: string;
}

/** Result of `ToolRegistry.forAgent`. */
export interface AgentTools {
  tools: ResolvedTool[];
  unavailable: UnavailableTool[];
  /**
   * Tools the agent would have that cannot be offered now, with the facts (a builtin with no
   * sandbox, an extension that needs config or a tool the org switched off, a connector tool off,
   * pending review or gone). Not in `unavailable` (that would remind the model every step of tools
   * it never asked for, tools default-on spec §4); used only to explain a call the model makes by
   * name (spec 6.3). Absent = empty.
   */
  hidden?: UnavailableTool[];
  /**
   * Whether `ToolSearch` is active for this step (spec 5.5): when true, `ToolSearch` is appended
   * to `tools`, and request building includes full definitions only for builtins and loaded tools,
   * placing the rest in the catalog. Defaults to false when omitted.
   */
  toolSearch?: boolean;
}

/** Input definition accepted by `ToolRegistry.forAgent`. */
export interface ForAgentDef {
  disabledTools?: readonly DisabledToolRef[] | undefined;
  /** A sub-agent's key filter (frozen at dispatch); registry-managed tools are not filtered. */
  subagentTools?: SubagentTools | undefined;
  skillLoad?: boolean;
  /** The definition's sub-agent roster source: the `Agent` tool's description lists it. */
  subagents?: AgentDefinition["subagents"];
  /**
   * The run is a sub-agent's (it has a parent): it gets `SendMessage` (to reach its parent)
   * and `SubagentHandback` whatever its definition says (agent map spec §4.2, §4.3).
   */
  child?: boolean;
  /**
   * The run is a fork invocation's child (phase D): its final reply is the skill's report, so
   * it reaches its parent with neither tool (`SendMessage` only to its own sub-agents).
   */
  forkChild?: boolean;
  /**
   * The conversation of the run. Resolve its root for tools whose availability
   * depends on the conversation's device.
   */
  sandboxConversationId?: string;
  /** Restrict discovery before a new root is persisted. */
  noComputer?: boolean;
  /** An eval replay's listing: its calls are never executed (the sandbox tools are listed). */
  replay?: boolean;
  /**
   * The conversation's source (memory plugin spec §6.2): an extension tool whose
   * `spec.sources` leaves it out is hidden. Required, so nothing defaults to the widest.
   */
  source: ConversationSource;
}

/** Live org connector row paired with its tool snapshots. */
export interface LoadedOrgConnector {
  id: string;
  slug: string;
  connector: string;
  auth: ConnectorAuth;
  status: "active" | "disabled";
  tools: {
    name: string;
    spec: ToolSpec;
    specHash: string;
    status: "enabled" | "disabled" | "pending_review";
    defaultPolicy: ToolPolicy;
    source: "connector" | "resources";
    /** Remote server no longer provides this tool (`missing_since` is non-null). */
    gone: boolean;
  }[];
}

/** Narrow dependency bag passed from `ToolRegistry` to its internal helpers. */
export interface RegistryDeps {
  readonly db: KernelDb;
  readonly host: Pick<ExtensionHost, "tools" | "enabledPlugins">;
  readonly extensions: Pick<ExtensionRegistry, "list">;
  readonly builtinTools: Pick<BuiltinTools, "list">;
  readonly effective: Pick<EffectiveConfigs, "get">;
  readonly switches: Pick<OrgToolSwitches, "offKeys">;
  readonly credentials: Pick<Credentials, "orgInputs">;
  readonly config?: Pick<KernelConfigService, "get"> | undefined;
}
