import { OPERATION_RULES_MAX_WRITE_ROOTS } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { gitRootCandidates, kernelReadCovering } from "../../../src/sandbox/kernel-read.js";
import type { PermissionReviewSnapshot } from "../../../src/sandbox/permission-call-types.js";
import {
  approverForCrossing,
  buildPermissionCandidate,
} from "../../../src/sandbox/review/permission-candidate.js";
import { WRITE_ROOTS_FULL_TEXT } from "../../../src/sandbox/rule-caps.js";

/**
 * The directory a write outside the write roots proposes on a device with an owner (device model
 * simplification design, §6.2): the nearest git root of the target's directory, or else the
 * directory itself, never a root the machine refuses (protected paths, system directories, `/`,
 * an ancestor of the home), which is refused instead of asked.
 */
const HOME = "/Users/ann";
const PROJECT = `${HOME}/code/app`;
const WORKSPACE = `${HOME}/.capybara/workspace/device-1`;

function facts(over: Partial<PermissionReviewSnapshot> = {}): PermissionReviewSnapshot {
  return {
    orgId: "org",
    rootConversationId: "conv",
    conversationId: "conv",
    deviceId: "dev",
    accountId: "acct",
    runId: "run",
    callId: "call",
    profile: "request-approval",
    profileRevision: 0,
    scopeRevision: "scope",
    authorityRevision: "authority",
    baseWriteDirectories: [PROJECT, WORKSPACE],
    baseHosts: [],
    workingRoot: PROJECT,
    projectRoot: PROJECT,
    owner: true,
    privateHosts: [],
    network: "open-public",
    outsideSandboxCeiling: false,
    fullConsent: false,
    unattended: false,
    availability: { state: "supported" },
    escalationRefusal: null,
    policy: { mode: "auto", allowedMode: "auto", network: { kind: "open-public", hosts: [] } },
    ...over,
  } as PermissionReviewSnapshot;
}

const write = (filePath: string) => {
  const input = { file_path: filePath, content: "x" };
  return { toolKey: "Write", specHash: "spec", rawInput: input, validatedInput: input };
};
const bash = (command: string) => {
  const input = { command };
  return { toolKey: "Bash", specHash: "spec", rawInput: input, validatedInput: input };
};
const proposed = (r: ReturnType<typeof buildPermissionCandidate>) =>
  r.kind === "proposal" ? r.candidate.permissionScope.writeDirectories : r;

describe("directory proposals on a device with an owner", () => {
  it("proposes the git root", () => {
    const gitRoots = new Map([[`${HOME}/code/lib/src/util`, `${HOME}/code/lib`]]);
    const r = buildPermissionCandidate(write(`${HOME}/code/lib/src/util/a.ts`), facts(), [HOME], {
      gitRoots,
    });
    expect(proposed(r)).toEqual([`${HOME}/code/lib`]);
    // a Bash `cd` target proposes its git root too
    const cd = buildPermissionCandidate(
      bash(`cd ${HOME}/code/lib/src/util && make`),
      facts(),
      [HOME],
      { gitRoots },
    );
    expect(proposed(cd)).toEqual([`${HOME}/code/lib`]);
  });

  it("proposes the directory itself without a git root", () => {
    const r = buildPermissionCandidate(write(`${HOME}/notes/today.md`), facts(), [HOME], {
      gitRoots: new Map(),
    });
    expect(proposed(r)).toEqual([`${HOME}/notes`]);
  });

  it("never proposes a git root the machine refuses: the directory instead", () => {
    // a repository at the home itself (dotfiles) would make the whole home writable: refused
    // roots are never proposed, so the directory is
    const r = buildPermissionCandidate(write(`${HOME}/notes/today.md`), facts(), [HOME], {
      gitRoots: new Map([[`${HOME}/notes`, "/Users"]]),
    });
    expect(proposed(r)).toEqual([`${HOME}/notes`]);
  });

  it("never proposes a protected path", () => {
    const r = buildPermissionCandidate(write(`${HOME}/.zshrc`), facts(), [HOME]);
    expect(r).toMatchObject({ kind: "unsupported", code: "protected-path" });
    if (r.kind === "unsupported") expect(r.message).toContain("protected location");
    // a write root holding a protected path still never writes it
    const free = facts({ baseWriteDirectories: [HOME, WORKSPACE], projectRoot: null });
    expect(buildPermissionCandidate(write(`${HOME}/.zshrc`), free, [HOME])).toMatchObject({
      kind: "unsupported",
      code: "protected-path",
    });
  });

  it("refuses system directories and ancestors of the home instead of asking", () => {
    for (const target of ["/etc/hosts", "/Users/other.txt", "/opt/homebrew/bin/tool"]) {
      const r = buildPermissionCandidate(write(target), facts(), [HOME]);
      expect(r, target).toMatchObject({ kind: "unsupported", code: "protected-path" });
    }
  });

  it("a target inside an approved directory proposes nothing", () => {
    const approved = facts({ baseWriteDirectories: [PROJECT, WORKSPACE, `${HOME}/code/lib`] });
    expect(buildPermissionCandidate(write(`${HOME}/code/lib/a.ts`), approved, [HOME])).toEqual({
      kind: "in-scope",
    });
  });

  it("a device without an owner keeps the directory proposal", () => {
    const { owner: _owner, ...withoutOwner } = facts();
    const r = buildPermissionCandidate(
      write(`${HOME}/code/lib/src/a.ts`),
      withoutOwner as PermissionReviewSnapshot,
      [HOME],
      { gitRoots: new Map([[`${HOME}/code/lib/src`, `${HOME}/code/lib`]]) },
    );
    expect(proposed(r)).toEqual([`${HOME}/code/lib/src`]);
  });
});

describe("the git root kernel read", () => {
  it("walks the directory and at most 12 levels, never /", () => {
    expect(gitRootCandidates("/a/b")).toEqual(["/a/b", "/a"]);
    const deep = `/${Array.from({ length: 20 }, (_, i) => `d${i}`).join("/")}`;
    expect(gitRootCandidates(deep)).toHaveLength(12);
    expect(gitRootCandidates("relative/dir")).toEqual([]);
  });

  it("covers only a stat of <candidate>/.git", () => {
    const read = { purpose: "git_root" as const, dir: "/a/b" };
    expect(kernelReadCovering(read, "stat", "/a/.git")).toBe("/a/.git");
    expect(kernelReadCovering(read, "readFile", "/a/.git")).toBeNull();
    expect(kernelReadCovering(read, "stat", "/a/b/c/.git")).toBeNull();
    expect(kernelReadCovering(read, "stat", "/.git")).toBeNull();
    expect(kernelReadCovering(read, "stat", "/a/b")).toBeNull();
  });
});

describe("capybara-device's own tree", () => {
  it("never proposes ~/.capybara/device or another connection's workspace", () => {
    const opts = { workspace: WORKSPACE };
    for (const target of [
      `${HOME}/.capybara/device/state.json`,
      `${HOME}/.capybara/devices/device-1/log.txt`,
      `${HOME}/.capybara/workspace/device-2/a.txt`,
      `${HOME}/.capybara/x.txt`,
    ]) {
      const r = buildPermissionCandidate(write(target), facts(), [HOME], opts);
      expect(r, target).toMatchObject({ kind: "unsupported", code: "protected-path" });
    }
    // the device's own workspace is a write root: nothing to propose
    expect(buildPermissionCandidate(write(`${WORKSPACE}/n.txt`), facts(), [HOME], opts)).toEqual({
      kind: "in-scope",
    });
  });
});

describe("fail closed", () => {
  it("a git root at the home itself is never proposed: the target's directory instead", () => {
    const r = buildPermissionCandidate(write(`${HOME}/notes/today.md`), facts(), [HOME], {
      gitRoots: new Map([[`${HOME}/notes`, HOME]]),
    });
    expect(proposed(r)).toEqual([`${HOME}/notes`]);
  });

  it("a file directly in the home proposes nothing: the home itself is never a write root", () => {
    const r = buildPermissionCandidate(write(`${HOME}/notes.txt`), facts(), [HOME], {
      gitRoots: new Map(),
    });
    expect(r).toMatchObject({ kind: "unsupported", code: "home" });
    if (r.kind === "unsupported") expect(r.message).toContain("the home directory itself");
  });

  it("a conversation whose rules already carry the most write roots is refused, never asked", () => {
    const full = Array.from(
      { length: OPERATION_RULES_MAX_WRITE_ROOTS },
      (_, i) => `${HOME}/approved/d${String(i).padStart(2, "0")}`,
    );
    const r = buildPermissionCandidate(
      write(`${HOME}/notes/today.md`),
      facts({ baseWriteDirectories: full }),
      [HOME],
      { gitRoots: new Map() },
    );
    expect(r).toEqual({ kind: "unsupported", code: "rules-full", message: WRITE_ROOTS_FULL_TEXT });
    // one root below the cap still proposes the directory
    expect(
      proposed(
        buildPermissionCandidate(
          write(`${HOME}/notes/today.md`),
          facts({ baseWriteDirectories: full.slice(1) }),
          [HOME],
          { gitRoots: new Map() },
        ),
      ),
    ).toEqual([`${HOME}/notes`]);
  });

  it("an owner device with no known home proposes nothing: the write is refused", () => {
    const r = buildPermissionCandidate(write("/srv/app/a.txt"), facts(), []);
    expect(r).toMatchObject({ kind: "unsupported", code: "protected-path" });
    if (r.kind === "unsupported") expect(r.message).toContain("has not reported its home");
    // inside a write root the call needs nothing from the home
    expect(buildPermissionCandidate(write(`${PROJECT}/a.ts`), facts(), [])).toEqual({
      kind: "in-scope",
    });
  });
});

it("review model approval without delegation becomes a person ask", () => {
  const crossing = {
    profile: "approve-for-me",
    crossing: "outside-sandbox",
    subAgent: false,
    owner: true,
  } as const;
  expect(approverForCrossing(crossing)).toBe("person");
});

it("an owner device's open public network needs no signing escalation", () => {
  expect(buildPermissionCandidate(bash("curl https://example.com"), facts(), [HOME])).toEqual({
    kind: "in-scope",
  });
  const host = { crossing: "host", owner: true, subAgent: false } as const;
  expect(approverForCrossing({ ...host, profile: "approve-for-me" })).toBe("review-model");
  expect(approverForCrossing({ ...host, profile: "full-access" })).toBe("none");
});

// #2353: a cd is proposed as a write directory only when a command after it may write there
describe("a cd outside the write roots", () => {
  const OUT = `${HOME}/Desktop`;
  const build = (command: string) => buildPermissionCandidate(bash(command), facts(), [HOME]);

  it("proposes nothing for a line that only reads there", () => {
    expect(
      build(
        `cd ${OUT} && find . -maxdepth 2 -newermt '2026-12-01' ! -name '.DS_Store' -print | head -80; du -sh .; ls -1 | wc -l`,
      ),
    ).toEqual({ kind: "in-scope" });
    expect(build(`cd ${OUT} && cd sub && ls`)).toEqual({ kind: "in-scope" });
  });

  it("still proposes the cd directory when a command after it may write", () => {
    for (const command of [
      `cd ${OUT} && touch x`,
      `cd ${OUT} && tree -R`,
      `export TMPDIR=/tmp; cd ${OUT} && sort a`,
      `cd ${OUT} && TMPDIR=/tmp sort a`,
      `cd ${OUT} && sort -T dir a`,
      `cd ${OUT} && ls | xargs sort`,
      `cd ${OUT} && rm -rf foo`,
      `cd ${OUT} && find . -delete`,
      `cd ${OUT} && find . -exec rm {} +`,
      `cd ${OUT} && ls > out.txt`,
      `cd ${OUT} && npm test`,
    ])
      expect(proposed(build(command)), command).toEqual([OUT]);
  });

  it("still refuses a credential location, as before", () => {
    expect(build(`cd ${HOME}/.ssh && cat id_rsa`)).toMatchObject({ kind: "unsupported" });
    expect(build(`cd ${HOME}/.aws && ls`)).toMatchObject({ kind: "unsupported" });
  });
});
