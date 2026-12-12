import {
  type ApprovalKind,
  type OperationRules,
  signedApprovalRefusalMessage,
} from "@capybara-hq/plugin-sdk";
import type { AdmitResult, WideningOp } from "../../src/keys/admit.js";
import type { SignatureAdmission, StagedOwner } from "../../src/server-ops.js";
import type { HostSignatures } from "../../src/services/supervisor.js";

/** The widening parts a test treats as signed; everything else is refused. */
export interface SignedParts {
  /** Write roots admitted (each covers the paths beneath it). */
  roots?: readonly string[];
  /** Private hosts admitted. */
  hosts?: readonly string[];
  /** Whether running outside the sandbox is admitted. */
  outside?: boolean;
}

/**
 * Signature checks for tests of everything but signatures: the parts listed in `signed` are
 * admitted as if a pinned key had signed them, and every other widening part is refused
 * `missing`, as the real checks refuse without a signature. The default, {@link noWidening},
 * admits no widening part at all.
 */
export function signedParts(signed: SignedParts = {}): SignatureAdmission {
  const roots = signed.roots ?? [];
  const within = (p: string) => roots.some((b) => p === b || p.startsWith(`${b}/`));
  const refuse = (kind: ApprovalKind): AdmitResult => ({
    ok: false,
    reason: "missing",
    kind,
    message: signedApprovalRefusalMessage(
      { reason: "missing", kind },
      "No signature admits this part in this test",
    ),
  });
  return {
    admitWidening: async (op: WideningOp, rules: OperationRules | undefined) => {
      if (rules && rules.writeRoots !== "instance" && rules.writeRoots.some((r) => !within(r)))
        return refuse("directory");
      if (rules?.privateHosts.some((h) => !(signed.hosts ?? []).includes(h)))
        return refuse("private-host");
      if (rules?.outsideSandbox && signed.outside !== true) return refuse("outside-sandbox");
      if (op.hostStart) return refuse("host-service");
      return { ok: true, admitted: [] };
    },
    track: () => {},
    untrack: () => {},
    applySigned: async () => ({ applied: false, reason: "unknown_key" }),
  };
}

/** Signature checks that admit no widening part (a machine without a pinned key). */
export const noWidening = (): SignatureAdmission => signedParts();

/** An owner whose signature checks are {@link signedParts} of `signed`, with `extra` records. */
export function testOwner(
  signed: SignedParts = {},
  extra: Omit<StagedOwner, "signatures"> = {},
): StagedOwner {
  return { ...extra, signatures: signedParts(signed) };
}

/**
 * Host signature checks for tests of everything but signatures (consent dialogs, events,
 * lifecycles): every host start is treated as signed, nothing verifies. The gate has its own
 * tests (host-verify.test.ts) on the machine's real checks.
 */
export function signedHostStarts(): HostSignatures {
  return {
    rememberPending: async () => ({
      ok: false,
      message: "No bundled verification in this fixture",
    }),
    admitHostStart: async () => ({ ok: true, commit: () => ({ ok: true }) }),
    verifyForService: async () => ({ valid: false, reason: "unknown_key" }),
    reportRateLimited: () => {},
    keysEpoch: () => "test-epoch",
  };
}
