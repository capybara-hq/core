import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { createDb } from "../../src/db/pool.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { createLogger } from "../../src/log.js";
import { parseStartingExecutionGrants } from "../../src/sandbox/operation-authority-types.js";
import { truncateTables } from "../helpers/db.js";
import { orgKernelTransaction } from "../helpers/identity.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { permissionFixture } from "../helpers/permission-policy.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

let pg: TestContainer, redis: TestContainer, k: TestKernel, raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pg.url, poolMax: 8 },
      redis: { url: redis.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api"],
      ...MODEL_PLUGINS_CONFIG,
    }),
    {
      overrides: [{ provide: OUTBOX_DISPATCH_FAILS, useValue: () => true }],
      env: {},
      logger: createLogger("error", { write: () => {} }),
    },
  );
  raw = createDb(pg.url, 5);
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
});

const fixture = (
  toolKey = "Read",
  input: Record<string, unknown> = { file_path: "/work/a" },
  staged = false,
) => permissionFixture(k, raw, toolKey, input, staged);

import { outsideExecSubject } from "../../src/background/launch.js";
import { PermissionProfileStore } from "../../src/conversations/permission-profile-store.js";
import {
  authorityVectorFor,
  PermissionAuthorityEpochStore,
} from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import {
  confirmedOwnerCall,
  PermissionCallGrants,
} from "../../src/sandbox/permission-call-grants.js";
import type { PermissionReviewSnapshot } from "../../src/sandbox/permission-call-types.js";
import { PermissionFacts, permissionScopeHash } from "../../src/sandbox/permission-facts.js";
import { buildPermissionCandidate } from "../../src/sandbox/review/permission-candidate.js";

const facts: PermissionReviewSnapshot = {
  orgId: "org",
  rootConversationId: "root",
  conversationId: "root",
  deviceId: "device",
  accountId: "owner",
  runId: "run",
  callId: "call",
  profile: "request-approval",
  profileRevision: 0,
  scopeRevision: "scope",
  authorityRevision: "authority",
  baseWriteDirectories: ["/project"],
  baseHosts: [],
  workingRoot: "/project",
  projectRoot: "/project",
  outsideSandboxCeiling: true,
  fullConsent: false,
  unattended: false,
  availability: { state: "supported" },
  network: "open-public",
  policy: {
    mode: "auto",
    allowedMode: "auto",
    network: { kind: "open-public", hosts: [] },
  } as unknown as PermissionReviewSnapshot["policy"],
};
/** The facts of a device whose sandbox network is an allowlist (host crossings exist only there). */
const allowlistFacts: PermissionReviewSnapshot = {
  ...facts,
  network: "allowlist",
  policy: {
    ...facts.policy,
    network: { kind: "allowlist", hosts: ["example.com", "*.example.com"] },
  } as PermissionReviewSnapshot["policy"],
};
const candidate = (toolKey: string, input: unknown, f = facts) =>
  buildPermissionCandidate(
    { toolKey, specHash: "spec", rawInput: input, validatedInput: input },
    f,
  );
it.each(["Write", "Edit"])(
  "actual bare %s constructs a separate parent-directory proposal",
  (tool) => {
    expect(candidate(tool, { file_path: "/outside/reports/report.txt" })).toMatchObject({
      kind: "proposal",
      candidate: {
        targetPath: "/outside/reports/report.txt",
        scopeKind: "directories-and-hosts",
        permissionScope: {
          writeDirectories: ["/outside/reports"],
          hosts: [],
        },
      },
    });
  },
);
// The device never opens its owner-denied paths (the secret paths, its state directory) to a
// restricted grant: a call reaching one is refused with what works instead, never proposed for an
// approval (or a credential consent) that could never run.
describe("owner-denied device paths", () => {
  const homes = ["/home/u"];
  const atHome = { ...facts, baseReadDirectories: ["/home/u"], baseWriteDirectories: ["/home/u"] };
  const build = (toolKey: string, input: unknown, f = facts) =>
    buildPermissionCandidate(
      { toolKey, specHash: "spec", rawInput: input, validatedInput: input },
      f,
      homes,
    );
  it.each([
    ["Read", { file_path: "/home/u/.ssh/id_rsa" }, facts, "~/.ssh"],
    ["Read", { file_path: "/home/u/.ssh/id_rsa" }, atHome, "~/.ssh"],
    ["Write", { file_path: "/home/u/.ssh/authorized_keys" }, atHome, "~/.ssh"],
    ["Edit", { file_path: "/home/u/.aws/credentials" }, facts, "~/.aws"],
    ["Read", { file_path: "/home/u/.ssh" }, facts, "~/.ssh"],
    ["Write", { file_path: "/home/u/.capybara/device/consent.json" }, facts, "~/.capybara/device"],
    ["Bash", { command: "cd /home/u/.aws && ls" }, facts, "~/.aws"],
  ] as const)("%s %j is refused with an actionable text", (tool, input, f, named) => {
    const result = build(tool, input, f);
    expect(result).toMatchObject({ kind: "unsupported" });
    const message = (result as { message: string }).message;
    expect(message).toContain(named);
    expect(message).toMatch(/cannot be approved/);
    expect(message).toMatch(/Ask the user/);
  });
  it("an ordinary home path (and a lookalike name) is still proposed for a write, never for a read", () => {
    for (const path of [
      "/home/u/notes/a.txt",
      "/home/u/.sshfoo/a.txt",
      "/home/u/.config/other/a",
    ]) {
      expect(build("Write", { file_path: path }), path).toMatchObject({ kind: "proposal" });
      expect(build("Read", { file_path: path }), path).toEqual({ kind: "in-scope" });
    }
    expect(build("Read", { file_path: "/home/u/.ssh-notes" }, atHome)).toEqual({
      kind: "in-scope",
    });
  });
});
it("filesystem-root proposal is not a bounded directory", () => {
  expect(candidate("Write", { file_path: "/report.txt" })).toMatchObject({
    kind: "unsupported",
    code: "unbounded-scope",
  });
});
it("explicit cd directory and static URL host are exact proposals", () => {
  expect(
    candidate(
      "Bash",
      { command: "cd /outside/reports && curl https://Example.com/a" },
      allowlistFacts,
    ),
  ).toMatchObject({
    kind: "proposal",
    candidate: {
      permissionScope: {
        writeDirectories: ["/outside/reports"],
        hosts: ["example.com"],
      },
    },
  });
});
it("rejects 65 combined roots and accepts 64 without truncating", () => {
  const rootFacts = {
    ...facts,
    baseWriteDirectories: Array.from({ length: 63 }, (_, i) => `/root${i}`),
  };
  expect(candidate("Write", { file_path: "/outside/report.txt" }, rootFacts).kind).toBe("proposal");
  expect(
    candidate(
      "Write",
      { file_path: "/outside/report.txt" },
      { ...rootFacts, baseWriteDirectories: [...rootFacts.baseWriteDirectories, "/last"] },
    ),
  ).toMatchObject({ kind: "unsupported" });
});
it("rejects 101 combined hosts and accepts 100 without truncating", () => {
  const hostFacts = {
    ...allowlistFacts,
    baseHosts: Array.from({ length: 99 }, (_, i) => `h${i}.example.com`),
  };
  expect(candidate("Bash", { command: "curl https://extra.example.com" }, hostFacts).kind).toBe(
    "proposal",
  );
  expect(
    candidate(
      "Bash",
      { command: "curl https://extra.example.com" },
      { ...hostFacts, baseHosts: [...hostFacts.baseHosts, "last.example.com"] },
    ),
  ).toMatchObject({ kind: "unsupported" });
});
it("invalid and unbounded directories never widen authority", () => {
  for (const file_path of ["/a/*/file", `/outside/${"x".repeat(4096)}`, "/a/\0file"])
    expect(candidate("Write", { file_path })).toMatchObject({ kind: "unsupported" });
});
it("opaque Python and project generated-script edits get no expansion", () => {
  expect(candidate("Bash", { command: "python -c 'import os; print(os.getcwd())'" })).toEqual({
    kind: "in-scope",
  });
  expect(candidate("Write", { file_path: "package.json" })).toEqual({ kind: "in-scope" });
});

import { classifierMessage, parseReviewAnswer } from "../../src/sandbox/review/classifier.js";

it("independent classifier receives the same normalized object and refuses replacement authority", () => {
  const built = candidate("Write", { file_path: "/outside/reports/report.txt" });
  if (built.kind !== "proposal") throw new Error("Expected proposal");
  const message = classifierMessage({
    mode: "auto",
    kind: "write",
    text: "/outside/reports/report.txt",
    cwd: "/project",
    ruleHits: [],
    personMessages: "Create report",
    tag: "review-fixed",
    permissionCandidate: built.candidate,
  });
  expect(message).toContain(`<review-fixed>\n${JSON.stringify(built.candidate)}\n</review-fixed>`);
  expect(
    parseReviewAnswer(
      JSON.stringify({
        decision: "allow",
        reason: "Yes",
        permissionScope: { writeDirectories: ["/"] },
      }),
    ),
  ).toBeNull();
  expect(parseReviewAnswer('{"decision":"deny","reason":"No"}')).toEqual({
    decision: "deny",
    reason: "No",
  });
});

it("exact binding is required for expansion and exact evidence retries are immutable", async () => {
  const f = await fixture();
  await f.delegate({ directories: ["/outside/reports"] });
  const grants = k.app.get(PermissionCallGrants);
  let binding!: import("../../src/sandbox/permission-call-types.js").PermissionCallBinding;
  await orgKernelTransaction(k, f.orgId, async () => {
    const subject = {
      orgId: f.orgId,
      deviceId: f.deviceId,
      rootConversationId: f.conversationId,
    };
    await k.app.get(PermissionAuthorityLock).acquire(subject, { kind: "admit" });
    const root = await k.app
      .get(PermissionProfileStore)
      .readOwnedRoot(f.orgId, f.conversationId, f.accountId);
    const view = await k.app.get(PermissionFacts).view(f.orgId, f.accountId, root);
    const vector = authorityVectorFor(
      await k.app.get(PermissionAuthorityEpochStore).readLocked(subject),
      view.owner,
    );
    const { policy } = await k.app.get(PermissionFacts).readDevice(f.orgId, f.deviceId);
    const input = { file_path: "/outside/reports/report.txt" };
    // This second logged call is the actual input consumed by the trusted builder.
    await k.app.get(EventLog).appendIn(f.conversationId, [
      {
        type: "assistant_message",
        runId: f.runId,
        payload: {
          step: 2,
          stopReason: "tool_use",
          content: [{ type: "tool_call", id: "outside", name: "Write", input }],
        },
      },
    ]);
    if (!view.scopeRevision) throw new Error("expected scopeRevision");
    const { scopeRevision } = view;
    const result = buildPermissionCandidate(
      { toolKey: "Write", specHash: "write-spec", rawInput: input, validatedInput: input },
      {
        orgId: f.orgId,
        rootConversationId: f.conversationId,
        conversationId: f.conversationId,
        deviceId: f.deviceId,
        accountId: f.accountId,
        runId: f.runId,
        callId: "outside",
        profile: view.profile,
        profileRevision: view.revision,
        scopeRevision,
        authorityRevision: permissionScopeHash({ scopeRevision, vector }),
        baseWriteDirectories: ["/work"],
        baseHosts: [],
        workingRoot: "/work",
        projectRoot: "/work",
        outsideSandboxCeiling: view.outsideSandboxCeiling,
        unattended: false,
        fullConsent: false,
        availability: view.availability,
        policy,
      },
    );
    expect(result.kind).toBe("proposal");
    if (result.kind !== "proposal") throw new Error("Expected proposal");
    const c = result.candidate;
    binding = c.binding;
    const [e] = await k.app.get(EventLog).appendIn(f.conversationId, [
      {
        type: "permission_reviewed",
        runId: f.runId,
        payload: {
          ...c,
          outcome: "allow",
          reason: "The explicit directory is required.",
          decisionSource: "review-model",
        },
      },
    ]);
    if (!e) throw new Error("Missing review event");
    const decision = { source: "review-model" as const, reviewEventSeq: e.seq, decidedBy: null };
    const first = await grants.issueLocked(c, decision);
    expect(await grants.issueLocked(c, decision)).toEqual(first);
    const [otherEvidence] = await k.app.get(EventLog).appendIn(f.conversationId, [
      {
        type: "permission_reviewed",
        runId: f.runId,
        payload: {
          ...c,
          outcome: "allow",
          reason: "Another evidence locator",
          decisionSource: "review-model",
        },
      },
    ]);
    if (!otherEvidence) throw new Error("Missing second evidence event");
    await expect(
      grants.issueLocked(c, { ...decision, reviewEventSeq: otherEvidence.seq }),
    ).rejects.toThrow("different immutable permission evidence");
    expect(await grants.findForAdmission(c.binding)).toEqual({
      id: first.id,
      expansion: c.permissionScope,
      scopeKind: "directories-and-hosts",
      source: "review-model",
    });
    for (const key of Object.keys(c.binding)) {
      const value = c.binding[key as keyof typeof c.binding];
      expect(
        await grants.findForAdmission({
          ...c.binding,
          [key]: typeof value === "number" ? value + 1 : `${value}-changed`,
        }),
      ).toBeNull();
    }
    expect(await f.db.selectFrom("permission_call_grants").selectAll().execute()).toHaveLength(0);
  });
  expect(await f.db.selectFrom("permission_call_grants").selectAll().execute()).toHaveLength(1);
  await orgKernelTransaction(k, f.orgId, async () => {
    const subject = { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: f.conversationId };
    await k.app.get(PermissionAuthorityLock).acquire(subject, { kind: "write", level: "device" });
    const epochs = k.app.get(PermissionAuthorityEpochStore),
      current = await epochs.readLocked({ orgId: f.orgId, deviceId: f.deviceId });
    if (current.device == null) throw new Error("expected device authority epoch");
    await epochs.bumpLocked("device", f.deviceId, current.device);
  });
  await orgKernelTransaction(k, f.orgId, async () => {
    await k.app
      .get(PermissionAuthorityLock)
      .acquire(
        { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: f.conversationId },
        { kind: "admit" },
      );
    await expect(grants.findForAdmission(binding)).rejects.toThrow("Permissions changed");
  });
});

it("distinguishes an execution without grants from missing or malformed provenance", () => {
  const grant = {
    hosts: ["registry.npmjs.org"],
    source: { kind: "task", id: "original-task", accountId: "original-decider" },
  };
  const recorded = { version: 1, grants: grant };
  expect(parseStartingExecutionGrants(recorded)).toEqual(recorded);
  expect(parseStartingExecutionGrants({ version: 1, grants: null }).grants).toBeNull();
  for (const invalid of [
    null,
    {},
    { ...recorded, version: 2 },
    { ...recorded, grants: { ...grant, hosts: ["*.example.org"] } },
    { ...recorded, grants: { ...grant, source: { ...grant.source, accountId: "" } } },
  ])
    expect(() => parseStartingExecutionGrants(invalid)).toThrow();
});

import {
  approverForCrossing,
  crossingOfCandidate,
  isCredentialConsentRule,
} from "../../src/sandbox/review/permission-candidate.js";

// approval-only profiles design, "Profiles": a profile only chooses who approves a crossing
describe("who approves a crossing", () => {
  it.each([
    ["request-approval", "directory", false, "person"],
    ["request-approval", "outside-sandbox", true, "person"],
    ["approve-for-me", "host", false, "review-model"],
    ["approve-for-me", "outside-sandbox", true, "review-model"],
    ["full-access", "directory", false, "none"],
    ["full-access", "host", true, "none"],
    ["full-access", "sensitive", true, "none"],
    ["full-access", "outside-sandbox", false, "none"],
    // a sub-agent's escalation is never auto-granted
    ["full-access", "outside-sandbox", true, "review-model"],
  ] as const)("%s, %s, sub-agent %s: %s", (profile, crossing, subAgent, approver) => {
    expect(approverForCrossing({ profile, crossing, subAgent })).toBe(approver);
  });

  // maintainer ruling 2026-11-19: a Full access escalation that touches credentials is reviewed
  it.each([
    ["full-access", "outside-sandbox", true, "review-model"],
    ["full-access", "directory", true, "none"],
    ["full-access", "sensitive", true, "none"],
    ["approve-for-me", "outside-sandbox", true, "review-model"],
    ["request-approval", "outside-sandbox", true, "person"],
  ] as const)("%s, %s, credential consent %s: %s", (profile, crossing, credential, approver) => {
    expect(
      approverForCrossing({ profile, crossing, subAgent: false, credentialConsent: credential }),
    ).toBe(approver);
  });

  it("credential consents: ask.credential-*, ask.ssh, ask.secret-file; not sudo or persistence", () => {
    for (const rule of [
      "ask.credential-print",
      "ask.credential-link",
      "ask.ssh",
      "ask.secret-file",
    ])
      expect(isCredentialConsentRule(rule), rule).toBe(true);
    for (const rule of ["ask.sudo", "ask.persistence", "ask.shell-config", "unsure.inline-code"])
      expect(isCredentialConsentRule(rule), rule).toBe(false);
  });

  it("a candidate's crossing: escalation, directory (also with hosts), host", () => {
    const scope = (dirs: string[], hosts: string[]) => ({ writeDirectories: dirs, hosts });
    expect(
      crossingOfCandidate({ scopeKind: "sandbox-escalation", permissionScope: scope([], []) }),
    ).toBe("outside-sandbox");
    expect(
      crossingOfCandidate({
        scopeKind: "directories-and-hosts",
        permissionScope: scope(["/x"], ["a.example"]),
      }),
    ).toBe("directory");
    expect(
      crossingOfCandidate({
        scopeKind: "directories-and-hosts",
        permissionScope: scope([], ["a.example"]),
      }),
    ).toBe("host");
  });
});

describe("candidate building under every profile", () => {
  const profiles = ["request-approval", "approve-for-me", "full-access"] as const;
  const build = (toolKey: string, input: unknown, f: PermissionReviewSnapshot) =>
    buildPermissionCandidate(
      { toolKey, specHash: "spec", rawInput: input, validatedInput: input },
      f,
      ["/home/u"],
    );

  it.each(
    profiles.flatMap((profile) =>
      [
        ["Write", { file_path: "/home/u/.zshrc" }],
        ["Write", { file_path: "/home/u/.zlogin" }],
        ["Write", { file_path: "/home/u/.xprofile" }],
        ["Write", { file_path: "/home/u/Library/LaunchAgents/evil.plist" }],
        ["Edit", { file_path: "/home/u/.config/systemd/user/evil.service" }],
        ["Write", { file_path: "/home/u/.local/share/systemd/user/evil.service" }],
        ["Write", { file_path: "/home/u/.config/environment.d/evil.conf" }],
        ["Write", { file_path: "/home/u/.config/autostart/evil.desktop" }],
        ["Write", { file_path: "/outside/repo/.git/hooks/pre-commit" }],
        ["Bash", { command: "cd /home/u/Library/LaunchAgents && ls" }],
        // the PATH-shim directories a later shell runs programs from
        ["Write", { file_path: "/home/u/.local/bin/ls" }],
        ["Write", { file_path: "/home/u/.cargo/bin/cargo-x" }],
        ["Write", { file_path: "/home/u/bin/git" }],
        ["Bash", { command: "cd /home/u/.local/bin && ls" }],
        ["Bash", { command: "cd /home/u/bin && ls" }],
      ].map(([tool, input]) => [profile, tool, input] as const),
    ),
  )("%s: a protected location (%s %j) is unsupported before any review", (profile, tool, input) => {
    const result = build(tool as string, input, { ...facts, profile });
    expect(result).toMatchObject({ kind: "unsupported", code: "protected-path" });
    // it names the only way there: one call outside the sandbox, never a profile switch
    const message = (result as { message: string }).message;
    expect(message).toMatch(/sandbox: "escalated"/);
    expect(message).not.toMatch(/choose Full access/);
  });

  // R3 final review M1: a socket another process made in a write root reaches outside the sandbox
  it.each([
    ["Write", { file_path: "/tmp/notes.txt" }, "/tmp"],
    ["Write", { file_path: "/private/tmp/notes.txt" }, "/private/tmp"],
    ["Bash", { command: "cd /tmp && ls" }, "/tmp"],
    ["Write", { file_path: "/tmp/.X11-unix/X1" }, "/tmp/.x11-unix"],
    ["Write", { file_path: "/tmp/tmux-1000/default" }, "/tmp/tmux-1000"],
    ["Write", { file_path: "/run/user/1000/bus" }, "/run"],
    ["Bash", { command: "cd /var/run && ls" }, "/var/run"],
    ["Write", { file_path: "/private/var/run/x" }, "/private/var/run"],
    ["Write", { file_path: "/dev/shm/x" }, "/dev"],
    ["Bash", { command: "cd /proc/self && ls" }, "/proc"],
    ["Bash", { command: "cd /sys/fs && ls" }, "/sys"],
    ["Bash", { command: "cd /var && ls" }, "/var/run"],
  ] as const)(
    "a runtime or socket directory (%s %j) is never proposed as a write root",
    (tool, input, hit) => {
      const result = build(tool, input, facts);
      expect(result).toMatchObject({ kind: "unsupported", code: "protected-path" });
      const message = (result as { message: string }).message;
      expect(message).toContain(`system runtime or socket directory (${hit})`);
      expect(message).toMatch(/a directory of its own such as \/tmp\/<name>\//);
    },
  );

  it("a directory of its own under /tmp is still proposed; reading a runtime directory is no write", () => {
    expect(build("Write", { file_path: "/tmp/build/out.txt" }, facts)).toMatchObject({
      kind: "proposal",
      candidate: { permissionScope: { writeDirectories: ["/tmp/build"] } },
    });
    // a read proposes nothing: the provider's read rule decides it
    expect(build("Read", { file_path: "/run/user/1000/x" }, facts)).toEqual({ kind: "in-scope" });
  });

  it("a protected location where escalation is refused says why instead", () => {
    const result = build(
      "Write",
      { file_path: "/home/u/.zshrc" },
      { ...facts, escalationRefusal: "running commands outside the sandbox is not allowed" },
    );
    expect((result as { message: string }).message).toMatch(/not possible here/);
  });

  it.each(profiles)("%s: an escalation is a proposal (Full access no longer skips it)", (p) => {
    const input = { command: "npm run dev", sandbox: "escalated", justification: "Must listen." };
    expect(build("Bash", input, { ...facts, profile: p })).toMatchObject({
      kind: "proposal",
      candidate: { scopeKind: "sandbox-escalation", escalation: { justification: "Must listen." } },
    });
  });

  it.each(profiles)("%s: an escalation without the outside-sandbox ceiling is refused", (p) => {
    const input = { command: "npm run dev", sandbox: "escalated", justification: "Must listen." };
    expect(
      build("Bash", input, { ...facts, profile: p, escalationRefusal: "not allowed here" }),
    ).toMatchObject({ kind: "unsupported", code: "escalation-unavailable" });
  });

  // T5 review ruling: a host beyond the allowlist ceiling is unavailable under every profile, never
  // proposed and so never auto-granted by Full access
  it.each(profiles)("%s: a host beyond the allowlist ceiling is unavailable, not proposed", (p) => {
    const result = build(
      "Bash",
      { command: "curl https://evil.test/x" },
      { ...allowlistFacts, profile: p },
    );
    expect(result).toMatchObject({ kind: "unsupported", code: "unbounded-scope" });
  });

  it("a host is a crossing only while the network is an allowlist; private names never are", () => {
    const curl = (url: string) => ({ command: `curl ${url}` });
    expect(build("Bash", curl("https://api.example.com/x"), facts)).toEqual({ kind: "in-scope" });
    expect(build("Bash", curl("https://api.example.com/x"), allowlistFacts)).toMatchObject({
      kind: "proposal",
      candidate: { permissionScope: { hosts: ["api.example.com"] } },
    });
    for (const url of ["http://localhost:3000/", "http://app.localhost/", "http://10.0.0.1/"])
      expect(build("Bash", curl(url), allowlistFacts), url).toEqual({ kind: "in-scope" });
  });
});

import { sql } from "kysely";

describe("public hosts in permission candidates", () => {
  const profiles = ["request-approval", "approve-for-me", "full-access"] as const;
  const build = (host: string, f: PermissionReviewSnapshot) =>
    candidate("Bash", { command: `curl https://${host}/x` }, f);

  it.each(profiles)("%s cannot extend the effective allowlist with a per-call grant", (profile) => {
    const f: PermissionReviewSnapshot = {
      ...allowlistFacts,
      profile,
      baseHosts: ["*.example.com"],
      hostCeiling: { kind: "hosts", hosts: [] },
    };
    expect(build("api.example.com", f)).toEqual({ kind: "in-scope" });
    for (const host of ["example.com", "evil.test"])
      expect(build(host, f)).toMatchObject({ kind: "unsupported", code: "unbounded-scope" });
    expect(
      build("evil.test", { ...facts, profile, hostCeiling: { kind: "hosts", hosts: [] } }),
    ).toEqual({ kind: "in-scope" });
  });

  it.each(profiles)(
    "%s retains the exact historical host limits when reconstructing a proposal",
    (profile) => {
      const f: PermissionReviewSnapshot = {
        ...allowlistFacts,
        profile,
        hostCeiling: { kind: "any", excluded: ["bad.test", "*.example.com"] },
      };
      for (const host of ["bad.test", "api.example.com", "deep.api.example.com"])
        expect(build(host, f)).toMatchObject({ kind: "unsupported" });
      for (const host of ["example.com", "other.test"])
        expect(build(host, f)).toMatchObject({
          kind: "proposal",
          candidate: { permissionScope: { hosts: [host] } },
        });
      const limited: PermissionReviewSnapshot = {
        ...f,
        hostCeiling: { kind: "hosts", hosts: ["example.com"] },
      };
      expect(build("other.test", limited)).toMatchObject({ kind: "unsupported" });
      expect(build("example.com", limited)).toMatchObject({ kind: "proposal" });
    },
  );

  it("issuance refuses a stale per-call host proposal on an owner device even under an org allowlist", async () => {
    const f = await fixture("Bash", { command: "curl https://evil.test/x" });
    await sql`UPDATE capybara.orgs SET settings = settings || ${JSON.stringify({
      deviceNetwork: { hosts: ["example.com"] },
    })}::jsonb WHERE id = ${f.orgId}`.execute(raw);
    const grants = k.app.get(PermissionCallGrants);
    await orgKernelTransaction(k, f.orgId, async () => {
      const subject = {
        orgId: f.orgId,
        deviceId: f.deviceId,
        rootConversationId: f.conversationId,
      };
      await k.app.get(PermissionAuthorityLock).acquire(subject, { kind: "admit" });
      const root = await k.app
        .get(PermissionProfileStore)
        .readOwnedRoot(f.orgId, f.conversationId, f.accountId);
      const view = await k.app.get(PermissionFacts).view(f.orgId, f.accountId, root);
      const vector = authorityVectorFor(
        await k.app.get(PermissionAuthorityEpochStore).readLocked(subject),
        view.owner,
      );
      const { policy } = await k.app.get(PermissionFacts).readDevice(f.orgId, f.deviceId);
      const input = { command: "curl https://evil.test/x" };
      await k.app.get(EventLog).appendIn(f.conversationId, [
        {
          type: "assistant_message",
          runId: f.runId,
          payload: {
            step: 2,
            stopReason: "tool_use",
            content: [{ type: "tool_call", id: "host", name: "Bash", input }],
          },
        },
      ]);
      // stale facts that still allowed any host: issuance reads the live ceiling
      const result = buildPermissionCandidate(
        { toolKey: "Bash", specHash: "bash-spec", rawInput: input, validatedInput: input },
        {
          orgId: f.orgId,
          rootConversationId: f.conversationId,
          conversationId: f.conversationId,
          deviceId: f.deviceId,
          accountId: f.accountId,
          runId: f.runId,
          callId: "host",
          profile: view.profile,
          profileRevision: view.revision,
          scopeRevision: view.scopeRevision ?? "",
          authorityRevision: permissionScopeHash({ scopeRevision: view.scopeRevision, vector }),
          baseWriteDirectories: ["/work"],
          baseHosts: [],
          workingRoot: "/work",
          projectRoot: "/work",
          network: "allowlist",
          outsideSandboxCeiling: view.outsideSandboxCeiling,
          unattended: false,
          fullConsent: false,
          availability: view.availability,
          policy,
          hostCeiling: { kind: "any", excluded: [] },
        },
      );
      if (result.kind !== "proposal")
        throw new Error(`Expected proposal: ${JSON.stringify(result)}`);
      await expect(
        grants.issueLocked(result.candidate, {
          source: "human",
          approvalId: randomUUID(),
          decidedBy: f.accountId,
        }),
      ).rejects.toThrow("evil.test needs no public network grant on this device");
    });
    expect(
      await f.db
        .selectFrom("permission_call_grants")
        .select("id")
        .where("run_id", "=", f.runId)
        .execute(),
    ).toEqual([]);
  });
});

it("rejects pre-migration evidence and a changed command, directory or environment", async () => {
  const enrollment = { machineId: randomUUID(), epoch: randomUUID(), ceilingRevision: 1 };
  const outsideExec = {
    command: "printf hello",
    cwd: "/work",
    env: { LANG: "C" },
    timeoutMs: 1000,
  };
  const outsideSubject = await outsideExecSubject(outsideExec);
  const approved = { ...enrollment, sessionConfirmed: true, outsideExec, outsideSubject };
  expect(await confirmedOwnerCall(approved, true, outsideSubject)).toEqual(enrollment);
  await expect(
    confirmedOwnerCall({ ...approved, sessionConfirmed: false }, true, outsideSubject),
  ).rejects.toMatchObject({ code: "forbidden" });
  for (const change of [
    { command: "printf changed" },
    { cwd: "/other" },
    { env: { LANG: "en" } },
    { timeoutMs: 2000 },
  ]) {
    const altered = { ...outsideExec, ...change };
    await expect(
      confirmedOwnerCall({ ...approved, outsideExec: altered }, true, outsideSubject),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      confirmedOwnerCall(approved, true, await outsideExecSubject(altered)),
    ).rejects.toMatchObject({ code: "forbidden" });
  }
});

import {
  readAuthoritySnapshot,
  readSubjectFor,
  readWorkingRootFor,
} from "../../src/sandbox/operation-authority/base-scope.js";

const deniedRoot = { id: "root", device_policy: "none" };
const refusal = { details: [expect.objectContaining({ reason: "device_policy_none" })] };
it.each(["subject", "working", "initial", "locked"])(
  "boundary authority %s refuses before reading device facts",
  async (kind) => {
    const owned = vi.fn().mockResolvedValue(deniedRoot);
    if (kind === "locked") owned.mockResolvedValueOnce({ ...deniedRoot, device_policy: "auto" });
    const profiles = {
      readOwnedRoot: owned,
      readRoot: async () => deniedRoot,
    } as unknown as PermissionProfileStore;
    const ctx = {
      ...facts,
      holderConversationId: "root",
      actor: { accountId: "owner", conversationId: "root" },
    } as unknown as Parameters<typeof readSubjectFor>[1];
    const view = vi.fn(async () => ({ deviceId: "device" }));
    const host = {
      profiles,
      facts: { view },
      locks: { acquire: async () => {} },
      isActiveMember: async () => true,
      publication: { assertCurrent: async () => {} },
    };
    if (kind === "subject")
      await expect(readSubjectFor(profiles, ctx)).rejects.toMatchObject(refusal);
    else if (kind === "working")
      await expect(readWorkingRootFor(profiles, {} as never, facts)).rejects.toMatchObject(refusal);
    else
      await expect(
        readAuthoritySnapshot(host as never, ctx, {} as never, new AbortController().signal),
      ).rejects.toMatchObject(refusal);
    expect(view).toHaveBeenCalledTimes(kind === "locked" ? 1 : 0);
  },
);

it.each(["current", "issue", "directories"])(
  "boundary permission grant %s rereads the root before device access",
  async (kind) => {
    const grants = k.app.get(PermissionCallGrants);
    const built = candidate("Write", { file_path: "/outside/reports/report.txt" });
    if (built.kind !== "proposal") throw new Error("expected a proposal");
    const c = built.candidate;
    vi.spyOn(k.app.get(PermissionAuthorityLock), "assertHeld").mockImplementation(() => {});
    vi.spyOn(k.app.get(PermissionProfileStore), "readOwnedRoot").mockResolvedValue(
      deniedRoot as never,
    );
    const view = vi
      .spyOn(k.app.get(PermissionFacts), "view")
      .mockRejectedValue(new Error("unexpected device read"));
    if (kind !== "current") vi.spyOn(grants, "assertCurrent").mockResolvedValue({});
    const decision = { source: "human" as const, approvalId: "approval", decidedBy: "owner" };
    const check = async () => {
      if (kind === "current") return grants.assertCurrent(c.binding);
      if (kind === "issue") return grants.issueLocked(c, decision);
      return grants.grantDirectoriesLocked(c, decision);
    };
    await expect(grants.txHost.run(check)).rejects.toMatchObject(refusal);
    expect(view).not.toHaveBeenCalled();
  },
);
