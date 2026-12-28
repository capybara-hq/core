import {
  DEFAULT_SANDBOX_ROOTS,
  type ExecResult,
  ToolError,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { LAUNCH_EXEC_TIMEOUT_MS } from "../../../background/launch.js";
import type { ExecPresentation } from "../../../sandbox/held-operations.js";
import {
  ESCALATION_JUSTIFICATION_MAX_CHARS,
  SANDBOX_ESCALATED,
} from "../../../sandbox/review/permission-candidate.js";
import type { DenialHint } from "../../network-asks.js";
import type { BuiltinTool } from "../../registry.js";
import { runInBackgroundManaged } from "./bash/background.js";
import {
  ownerNetworkOf,
  SCOPE_DENIED_ESCALATION_TEXT,
  sandboxDenial,
  sandboxDenialHint,
  sandboxDenied,
  withEscalationHint,
} from "./bash/denial.js";
import {
  BASH_DEFAULT_TIMEOUT_SECONDS,
  BASH_DESCRIPTION_MAX_CHARS,
  BASH_SPILL_CHARS,
  type BashInput,
  commandDisplay,
  commandView,
  formatExec,
  MAX_OUTPUT_BYTES,
  msFor,
  planOutsideExec,
  recoveredBashResult,
  timeoutReduction,
} from "./bash/format.js";
import {
  inToolSandbox,
  runTimeLeftMs,
  type SandboxToolDeps,
  sandboxBaseTimeoutMs,
  unavailableWhenNoSandbox,
  withNotices,
} from "./common.js";
import { parseDeviceCode } from "./device-code.js";

export {
  BASH_DEFAULT_TIMEOUT_SECONDS,
  BASH_DESCRIPTION_MAX_CHARS,
  BASH_SPILL_CHARS,
  type BashInput,
  formatExec,
  ownerNetworkOf,
  planOutsideExec,
  recoveredBashResult,
  runInBackgroundManaged,
  SCOPE_DENIED_ESCALATION_TEXT,
  sandboxDenial,
  sandboxDenialHint,
  sandboxDenied,
};

const SPEC: ToolSpec = {
  name: "Bash",
  // Display only (the tool row; not in the fingerprint, never sent to the model).
  keyArgs: ["command"],
  inputView: { kind: "command", command: "command", description: "description" },
  description:
    "Run a shell command (bash) in this conversation's sandbox, an isolated machine. " +
    "Use it to run programs and scripts, install packages, process files and inspect the " +
    "filesystem. The working directory is the workspace directory; files persist between calls in the same " +
    "conversation, but background processes may not: when the sandbox is suspended after a period " +
    "without use they can be stopped and the temporary files directory cleared, so keep results in " +
    "files under the workspace directory. Files the user attached to the conversation are not in " +
    "the device until FetchAttachment copies one into the workspace's attachments directory; " +
    "skill files are in the skills directory (read-only). Each call runs in a fresh shell (no state such as " +
    "cd or environment variables carries over). The result has stdout, stderr and the exit code; " +
    "long output is saved and can be paged with ReadToolOutput. A command that runs longer than " +
    "timeout milliseconds is stopped. Prefer Read, Write, Edit, Glob and " +
    "Grep for reading, writing and searching files. To give a file to the user, use " +
    "Deliver. Other sub-agents of this conversation may run commands in this sandbox at " +
    "the same time. Always pass description: a few words saying what the command is for; the " +
    "user sees it instead of the command.\n\n" +
    "Processes a normal call leaves running (started with '&' or nohup) may be stopped when the " +
    "call ends, depending on the device, so use run_in_background for a dev server, a watcher or " +
    "anything that must keep running after the call.\n\n" +
    "You can use the run_in_background parameter to run the command in the background, which " +
    "allows you to continue working while the command runs: use it for what must keep running " +
    "(a dev server, a watcher) or for a long job whose result you do not need yet while you do " +
    "other work. If you need the result before you can go on, run it in the foreground with a " +
    "larger timeout instead: starting it in the background and then waiting on it with TaskOutput " +
    "gains nothing. The call " +
    "returns at once with a task id and the command's output goes to a file under .capybara/tasks " +
    "in the workspace directory; you will be told when it finishes, so keep working meanwhile. " +
    "Read its new output with TaskOutput (block false to check a server's or watcher's log) and " +
    "stop it with TaskStop. TaskList lists this conversation's background tasks and their ids, " +
    "running ones first. TaskOutput shows what the command has written to that file so far. A " +
    "command that waits for a person (an interactive " +
    "login, a prompt) should run in the background so its output, such as a one-time code to " +
    "enter, can be read with TaskOutput while it waits. In the background, timeout defaults to the " +
    "deployment's background maximum (7200000 by default). A background task ends when its " +
    "command exits, and processes it left running are stopped. A background task is lost if the " +
    "sandbox is suspended (it is suspended after it has been running for a while, " +
    "sandbox.limits.maxRunningMinutes).\n\n" +
    "Check the current permission context for this device's network access, writable directories " +
    "and approval rules. Try inside the sandbox first. If the sandbox blocks a required command " +
    'and the context allows running outside it, retry that one call with sandbox: "escalated" ' +
    "and a justification saying why. Only that call runs outside the sandbox if approved.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        minLength: 1,
        description: 'The command line to run, e.g. "python3 analyze.py data.csv".',
      },
      description: {
        type: "string",
        minLength: 1,
        maxLength: BASH_DESCRIPTION_MAX_CHARS,
        description:
          'What this command does, in a few words (e.g. "Generate the final PDF"). Shown to the user.',
      },
      timeout: {
        type: "integer",
        minimum: 1,
        description: `Milliseconds before the command is stopped. Default ${BASH_DEFAULT_TIMEOUT_SECONDS * 1000} (in the background: the background maximum); the deployment sets a maximum (7200000 by default); a larger value is lowered to it.`,
      },
      run_in_background: {
        type: "boolean",
        description:
          "Set to true to run this command in the background (see the description for when).",
      },
      sandbox: {
        type: "string",
        enum: [SANDBOX_ESCALATED],
        description:
          "Set to \"escalated\" to ask to run this one call outside the OS sandbox (also in the background). Requires justification; this conversation's permission profile decides first (the user, a review model, or Full access within the device's limits).",
      },
      justification: {
        type: "string",
        minLength: 1,
        maxLength: ESCALATION_JUSTIFICATION_MAX_CHARS,
        description:
          'With sandbox: "escalated": one sentence saying why this command must run outside the sandbox, e.g. "The dev server must bind port 3000 on the machine". Shown to the approver.',
      },
    },
    required: ["command", "description"],
    additionalProperties: false,
  },
};

/** Builtin tool `Bash`: run a shell command in this conversation's sandbox. */
export function sandboxBashTool(deps: SandboxToolDeps): BuiltinTool {
  return {
    spec: SPEC,
    defaultPolicy: "allow",
    spillChars: BASH_SPILL_CHARS,
    unavailable: unavailableWhenNoSandbox(deps),
    // The command's own timeout fires first (provider stops it and returns timedOut); the pipeline
    // limit adds margin for lock wait and sandbox creation/resumption.
    timeoutMs: (input) => {
      const cfg = deps.config.get();
      // a background call is only the short start; the task's own timeout runs on the device
      if ((input as BashInput).run_in_background === true) {
        return LAUNCH_EXEC_TIMEOUT_MS + sandboxBaseTimeoutMs(cfg);
      }
      const max = cfg.sandbox.limits.maxCommandSeconds;
      return msFor(input as BashInput, max) + sandboxBaseTimeoutMs(cfg);
    },
    async run(input, ctx) {
      if ((input as BashInput).run_in_background === true) {
        // the managed launch only: it refuses before any effect where it cannot run
        return withEscalationHint(ctx, () => runInBackgroundManaged(deps, ctx, input as BashInput));
      }
      const { command, description } = input as BashInput;
      const max = deps.config.get().sandbox.limits.maxCommandSeconds;
      const requested = (input as BashInput).timeout;
      const maxMs = max * 1000;
      const askedMs = msFor(input as BashInput, max);
      // The run's deadline makes the command time out itself first (Ruling M20): counted after the
      // sandbox is obtained, so the time spent waiting for the lock and resuming is deducted
      let ms = askedMs;
      let workspace = DEFAULT_SANDBOX_ROOTS.workspace;
      // the device the command ran on (a refused network host is asked about there)
      let deviceId = "";
      const facts = {
        ...(ctx.sandboxEscalation !== undefined && { escalation: ctx.sandboxEscalation }),
        ...(ctx.sandboxEscalationRefusal !== undefined && {
          refusal: ctx.sandboxEscalationRefusal,
        }),
      };
      let saved: ExecPresentation | undefined;
      const present = async (
        r: ExecResult,
        notices: readonly string[],
      ): Promise<ExecPresentation> => {
        const projectRefusal = r.dropped?.length
          ? await ctx.projectWriteRefusal?.(r.dropped)
          : undefined;
        saved = {
          notices,
          clamped: ms < askedMs,
          lowered: timeoutReduction(requested, maxMs),
          ...(projectRefusal && { projectRefusal }),
          deferHint: deviceId !== "" && ownerNetworkOf(r).asks.length > 0,
          hint: projectRefusal ? `\n[sandbox] ${projectRefusal}` : sandboxDenialHint(r, facts),
        };
        return saved;
      };
      const { value: r, notices } = await withEscalationHint(ctx, () =>
        inToolSandbox(deps, ctx, (s) => {
          const left = Math.floor(runTimeLeftMs(ctx.runDeadline) / 1000) * 1000;
          // Acquisition can consume the run budget. Changing timeoutMs would invalidate the reviewed command.
          if (ctx.outsideExec && ctx.outsideExec.timeoutMs > left)
            throw new ToolError(
              "The approved command no longer fits in this run. Retry with a shorter timeout or start a new run.",
            );
          ms = ctx.outsideExec?.timeoutMs ?? Math.max(1000, Math.min(askedMs, left));
          workspace = s.roots.workspace;
          deviceId = s.deviceId;
          return s.p.exec(s.h, {
            present: (result) => present(result, s.notices ?? []),
            command: ctx.outsideExec?.command ?? command,
            ...(ctx.outsideExec?.env !== undefined && { env: ctx.outsideExec.env }),
            // the working root: a bound project's root, else the workspace
            cwd: ctx.outsideExec?.cwd ?? s.workingRoot,
            timeoutMs: ms,
            maxOutputBytes: MAX_OUTPUT_BYTES,
            signal: s.signal,
          });
        }),
      );
      const owner = ownerNetworkOf(r);
      const blocked = owner.asks;
      // kernel-internal (auto mode spec §6, P-D13): `gh auth login --web`'s device code, which the
      // pipeline shows to the person. It never becomes part of the result the model sees.
      const loginCode = parseDeviceCode(`${r.stdout}\n${r.stderr}`);
      const seconds = ms / 1000;
      const {
        clamped,
        lowered,
        projectRefusal,
        hint,
        deferHint: reported,
      } = saved ?? (await present(r, notices));
      const denialHint: DenialHint = {
        full: hint,
        afterAddressFact: sandboxDenialHint(r, facts, true),
      };
      const text =
        formatExec(r, seconds, clamped, workspace) + lowered + (reported ? "" : denialHint.full);
      return {
        content: [{ type: "text", text: withNotices(notices, text) }],
        isError: r.timedOut || r.exitCode === null || projectRefusal !== undefined,
        // display only: a non-zero exit is information on the row (not a failure), like `isError`
        view: commandView(description, r),
        display: commandDisplay(command, r, seconds),
        // kernel-internal: the pipeline asks the device owner or writes notes (spec §6.2)
        ...((reported || (owner.privateAccess.length > 0 && deviceId !== "")) && {
          networkReport: {
            deviceId,
            blocked,
            ...(reported && { denialHint }),
            ...(owner.privateAccess.length > 0 && { privateAccess: owner.privateAccess }),
          },
        }),
        // kernel-internal: the pipeline writes the display-only `device_code` event (auto mode §6)
        ...(loginCode !== null && { loginCode }),
      };
    },
  };
}
