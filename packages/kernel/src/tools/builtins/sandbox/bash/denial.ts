import { classifyAddress, type ExecResult, ToolError } from "@capybara-hq/plugin-sdk";
import { ESCALATION_RETRY_HINT } from "../../../../sandbox/review/permission-candidate.js";
import { privateAskHosts, type ReportedHost } from "../../../private-asks.js";
import type { BuiltinCallContext } from "../../../registry.js";
import { SCOPE_DENIED_TOOL_TEXT } from "../common.js";

/**
 * Sandbox-specific signals in a command's output: the EPERM a Seatbelt or Landlock write denial
 * gives, the read-only bind of the Linux sandbox and Seatbelt's own deny report.
 * A plain "Permission denied" (EACCES) is not one: ssh publickey failures, git 403s and file modes
 * print it too.
 */
const SANDBOX_DENIED_RE =
  /Operation not permitted|Read-only file system|Sandbox: \S+\(\d+\) deny\(\d+\)/;
/** The sandbox proxy refusing a host or a tunnel (in curl 7's and curl 8's wording). */
const SANDBOX_PROXY_REFUSED_RE =
  /Connection blocked by network allowlist|blocked-by-allowlist|HTTP code 403 from proxy after CONNECT|CONNECT tunnel failed, response 403/;
/**
 * curl's direct connect failure, with the address it dialled. A restricted command never reaches
 * an address in a closed class (private, loopback, link-local, …) directly, so such a failure is
 * the sandbox's: a client that ignored the proxy variables (or `--noproxy`) dialled it itself, and
 * Seatbelt or the network namespace gives no message of its own.
 */
const DIRECT_CONNECT_FAILED_RE = /Failed to connect to (\S+) port \d+/g;
const closedAddress = (host: string): boolean => {
  try {
    return classifyAddress(host.replace(/^\[(.*)\]$/, "$1")) !== "public";
  } catch {
    // a name, not an address: curl names the host it was asked for, not where it resolved
    return false;
  }
};
/**
 * Credential and auth failures: never a reason to run outside the sandbox, so they never get the
 * escalation hint, whatever else the output says.
 */
const AUTH_FAILURE_RE =
  /Permission denied \(publickey|Host key verification failed|Authentication failed|authentication required|could not read (?:Username|Password)|Bad credentials|invalid credentials|remote: Permission to \S+ denied|The requested URL returned error: 40[13]|\b401 Unauthorized\b/i;

/**
 * A device with an owner's network report (`ExecNetworkReport`): the private addresses the
 * command was refused, asked as class `private` ({@link privateAskHosts}: never metadata), and the
 * private hosts it reached. Empty lists for any other report.
 */
export const ownerNetworkOf = (r: ExecResult): { asks: ReportedHost[]; privateAccess: string[] } =>
  r.network !== undefined
    ? {
        asks: privateAskHosts(r.network.asks),
        privateAccess: [...new Set(r.network.privateAccess.map((h) => h.toLowerCase()))],
      }
    : { asks: [], privateAccess: [] };

/**
 * How a finished command failed in a way the OS sandbox may have caused: `network` for a host the
 * device refused (`network.asks`), the proxy's refusal or a direct connect to a closed address;
 * `other` for a sandbox-specific message; null when neither, or on a credential or auth failure.
 */
export const sandboxDenial = (r: ExecResult): "network" | "other" | null => {
  if (r.exitCode === null || r.exitCode === 0) return null;
  const out = `${r.stdout}\n${r.stderr}`;
  if (AUTH_FAILURE_RE.test(out)) return null;
  if (
    ownerNetworkOf(r).asks.length > 0 ||
    SANDBOX_PROXY_REFUSED_RE.test(out) ||
    [...out.matchAll(DIRECT_CONNECT_FAILED_RE)].some((m) => closedAddress(m[1] as string))
  )
    return "network";
  return SANDBOX_DENIED_RE.test(out) ? "other" : null;
};

/** Whether a finished command failed in a way the OS sandbox may have caused ({@link sandboxDenial}). */
export const sandboxDenied = (r: ExecResult): boolean => sandboxDenial(r) !== null;

/**
 * The line a restricted `Bash` result ends with when the OS sandbox may have denied it: what the
 * sandbox closes, then either the invitation to retry escalated (this device and org allow running
 * outside the sandbox) or why that is not possible here and who can change it (the per-layer
 * escalation refusal). Empty for an escalated call, a call without escalation facts, or no signal.
 * `afterAddressNote`: the line follows a network note that already says private and local
 * addresses are closed inside the sandbox, so a network denial's lead is left out.
 */
export function sandboxDenialHint(
  r: ExecResult,
  escalation: { escalation?: "available" | "escalated"; refusal?: string },
  afterAddressNote = false,
): string {
  if (escalation.escalation !== "available" && escalation.refusal === undefined) return "";
  const kind = sandboxDenial(r);
  if (kind === null) return "";
  let lead: string;
  if (kind === "network") {
    lead = afterAddressNote
      ? "\n[sandbox]"
      : "\n[sandbox] The OS sandbox may have blocked this command's connection: private and local addresses are closed inside the sandbox, and so is any host the sandbox network does not allow.";
  } else {
    lead = "\n[sandbox] The OS sandbox may have blocked this command.";
  }
  return escalation.escalation === "available"
    ? `${lead}${ESCALATION_RETRY_HINT}`
    : `${lead} Running it outside the sandbox is not possible here: ${escalation.refusal}.`;
}

/**
 * {@link SCOPE_DENIED_TOOL_TEXT} followed by {@link ESCALATION_RETRY_HINT}, written out as a literal
 * for the tool design check (a unit test keeps the two copies equal).
 */
export const SCOPE_DENIED_ESCALATION_TEXT =
  "This operation reaches outside the scope this conversation has on the device (a path outside the directories it may read or write, or a host it may not reach), so it did not run. Keep the call inside the working directory and the directories already granted, or ask the user to grant the directory, then retry. If this command must reach outside the sandbox, retry the same Bash call with sandbox: \"escalated\" and justification: one sentence saying why; this conversation's permission profile decides whether it may run outside the sandbox for this call only (the user, the review model, or Full access within this device's limits).";

/**
 * A restricted call the scope refused ({@link SCOPE_DENIED_TOOL_TEXT}) where running outside the
 * sandbox is allowed: the refusal also says the call may be retried escalated.
 */
export async function withEscalationHint<T>(
  ctx: BuiltinCallContext,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (
      ctx.sandboxEscalation === "available" &&
      e instanceof ToolError &&
      e.message === SCOPE_DENIED_TOOL_TEXT
    )
      throw new ToolError(SCOPE_DENIED_ESCALATION_TEXT);
    throw e;
  }
}
