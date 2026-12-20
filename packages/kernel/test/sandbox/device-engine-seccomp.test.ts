import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isSandboxSeccompOpt,
  SANDBOX_SECCOMP_OPT,
  SANDBOX_SECCOMP_PROFILE,
  SANDBOX_SECCOMP_SHA256,
} from "../../src/sandbox/device-engine-guard/seccomp-profile.js";
// moby's default profile as Docker 29.9.3 vendors it
// (vendor/github.com/moby/profiles/seccomp/default.json at the docker-v29.9.3 tag).
import upstream from "../fixtures/docker-seccomp-default-v29.9.3.json" with { type: "json" };

const REMOVED = ["ptrace", "process_vm_readv", "process_vm_writev"];

/**
 * The sandbox container's seccomp layer (spec 2026-12-19 docker production transport §2.6): the
 * Docker default minus the ptrace family, sent inline in SecurityOpt and pinned by its SHA-256.
 */
describe("the sandbox seccomp profile", () => {
  it("is exactly the Docker default without ptrace, process_vm_readv and process_vm_writev", () => {
    const derived = {
      ...upstream,
      syscalls: upstream.syscalls
        .map((rule) => ({ ...rule, names: rule.names.filter((name) => !REMOVED.includes(name)) }))
        .filter((rule) => rule.names.length > 0),
    };
    expect(JSON.parse(SANDBOX_SECCOMP_PROFILE)).toStrictEqual(derived);
    for (const name of REMOVED) expect(SANDBOX_SECCOMP_PROFILE).not.toContain(`"${name}"`);
    expect(SANDBOX_SECCOMP_PROFILE).toContain('"kcmp"');
  });

  it("is pinned by the SHA-256 of its exact inline text", () => {
    expect(createHash("sha256").update(SANDBOX_SECCOMP_PROFILE).digest("hex")).toBe(
      SANDBOX_SECCOMP_SHA256,
    );
    expect(SANDBOX_SECCOMP_SHA256).toBe(
      "bc49b351d5fa112bd96a5619c897aa7f358a28c9f44c15b5cd9e3584c4dfbd8d",
    );
    expect(SANDBOX_SECCOMP_OPT).toBe(`seccomp=${SANDBOX_SECCOMP_PROFILE}`);
  });

  it("matches only the pinned inline profile, never a path, builtin or unconfined", () => {
    expect(isSandboxSeccompOpt(SANDBOX_SECCOMP_OPT)).toBe(true);
    // The same rules with the keys in another order: a different text, so a different hash.
    const reordered = JSON.stringify({
      defaultErrnoRet: 1,
      ...JSON.parse(SANDBOX_SECCOMP_PROFILE),
    });
    const widened = SANDBOX_SECCOMP_PROFILE.replace('"kcmp"', '"kcmp","ptrace"');
    for (const value of [
      "seccomp=unconfined",
      "seccomp=builtin",
      "seccomp=/etc/docker/seccomp.json",
      "seccomp:unconfined",
      `seccomp:${SANDBOX_SECCOMP_PROFILE}`,
      `seccomp=${reordered}`,
      `seccomp=${widened}`,
      `seccomp=${SANDBOX_SECCOMP_PROFILE} `,
      `SECCOMP=${SANDBOX_SECCOMP_PROFILE}`,
      SANDBOX_SECCOMP_PROFILE,
      42,
      undefined,
    ])
      expect(isSandboxSeccompOpt(value)).toBe(false);
  });
});
