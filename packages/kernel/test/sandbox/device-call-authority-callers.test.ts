import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Who may mint an authority that acts for a device's owner (the #2272 review, H1). An acting
 * account is minted only where a request carries its person; each narrow owner entry only in its
 * one kernel module; every kernel job passes the worker. Only the reviewed facades enter an
 * isolated device point with a principal (`invokeIsolatedDevice`). A new caller fails here until
 * it is reviewed and listed.
 */

const SRC = join(import.meta.dirname, "../../src");

/**
 * The request-borne entries: each file mints the account of the request it serves only through its
 * named helper(s), each called exactly this many times. A new call, even in a job of the same file,
 * changes a count and fails until it is reviewed.
 */
const ACCOUNT_ENTRIES: Record<string, Record<string, number>> = {
  // a run's tool calls and reviews (the run's execution claim)
  "tools/pipeline.ts": { toolCallAuthority: 4 },
  "tools/builtins/sandbox/common.ts": { toolCallAuthority: 1 },
  "sandbox/sandbox-file-reader.ts": { toolReadAuthority: 1 },
  // the run's own display read and the run start's project read
  "runtime/write-base.service.ts": { runReadAuthority: 1 },
  "runtime/project/knowledge.service.ts": { runStartAuthority: 1 },
  // the owner's projects routes
  "devices/device-projects.service.ts": { projectsRouteAuthority: 1 },
  "devices/device-project-files.service.ts": { projectsRouteAuthority: 1 },
  // an extension's live tool call (`ctx.deviceAccess`) and the owner's panel refresh
  "device-access/device-access.service.ts": { toolCallAuthority: 1, panelRefreshAuthority: 1 },
  // a host service call's live tool call scope
  "device-access/host-services.ts": { hostCallAuthority: 1 },
  // a UI action or query handler's person (the route's guard)
  "ui/views.ts": { uiHandlerAuthority: 2 },
  // the conversation targets and create routes
  "conversations/external/external-conversations.service.ts": { targetRouteAuthority: 2 },
  // a viewer's bound isolated stream: the account of the ticket its binding was minted for
  "sandbox/sandbox.service.ts": { streamViewerAuthority: 1 },
};

/** Each narrow owner entry and the one module that mints it. */
const NARROW_ENTRIES: Record<string, string> = {
  deletionNoticeAuthority: "device-access/conversation-notice-delivery.ts",
  loopbackRefreshAuthority: "sandbox/loopback-grants.ts",
  networkDeliveryAuthority: "sandbox/service-network-delivery.ts",
  grantRotationAuthority: "device-access/host-services.ts",
  hostIntentAuthority: "device-access/host-services.ts",
  conversationTargetAuthority: "conversations/external/external-conversations.service.ts",
  operationReconcileAuthority: "sandbox/operation-reconcile.job.ts",
};

const DEFINITION = "sandbox/device-call-authority.ts";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

/** The code of a file without its comments, so a doc mention is not a call. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const files = sources(SRC).map((f) => ({ path: relative(SRC, f), text: code(f) }));
const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;
/** Per file: how often each helper is called (its own definition excluded), and how often the
 * minter is called (once inside each helper). */
function mints(text: string, helpers: string[]) {
  return {
    minter: count(text, /\baccountAuthority\(/g),
    calls: Object.fromEntries(
      helpers.map((h) => [
        h,
        count(text, new RegExp(`\\b${h}\\(`, "g")) -
          count(text, new RegExp(`function ${h}\\(`, "g")),
      ]),
    ),
  };
}
const using = (name: string, definition = DEFINITION) =>
  files
    .filter((f) => f.path !== definition && new RegExp(`\\b${name}\\b`).test(f.text))
    .map((f) => f.path)
    .sort();

describe("device call authority callers", () => {
  it("mints an acting account only at the request-borne entries", () => {
    expect(using("accountAuthority")).toEqual(Object.keys(ACCOUNT_ENTRIES).sort());
  });

  it.each(Object.entries(ACCOUNT_ENTRIES))(
    "%s mints only through its named helpers, each at its pinned call sites",
    (path, helpers) => {
      const file = files.find((f) => f.path === path);
      expect(file).toBeDefined();
      expect(mints(file?.text ?? "", Object.keys(helpers))).toEqual({
        minter: Object.keys(helpers).length,
        calls: helpers,
      });
    },
  );

  it.each(Object.entries(NARROW_ENTRIES))("mints %s only in %s", (name, module) => {
    expect(using(name)).toEqual([module]);
  });

  it("pins the isolated device facades and their call sites", () => {
    expect(using("invokeIsolatedDevice", "extensions/isolated/revision.ts")).toEqual([
      "sandbox/docker-dispatch.ts",
      "sandbox/e2b-dispatch.ts",
      "sandbox/isolated-device-calls.ts",
      "sandbox/kubernetes-dispatch.ts",
    ]);
    // Docker checks authority, lease and revision before both report and work.
    // Count the lazy revision import wrapper separately from these two calls.
    const docker = files.find((f) => f.path === "sandbox/docker-dispatch.ts")?.text ?? "";
    expect(count(docker, /\brevision\.invokeIsolatedDevice\(/g)).toBe(1);
    expect(count(docker, /(?<![.\w])invokeIsolatedDevice\(/g)).toBe(3);
    // Kubernetes checks the bound authority, lease and serving revision before report and work.
    const kubernetes = files.find((f) => f.path === "sandbox/kubernetes-dispatch.ts")?.text ?? "";
    expect(count(kubernetes, /\binvokeIsolatedDevice\(/g)).toBe(2);
    // E2B enters only for bound work. Reports stay in the host.
    const e2b = files.find((f) => f.path === "sandbox/e2b-dispatch.ts")?.text ?? "";
    expect(count(e2b, /\binvokeIsolatedDevice\(/g)).toBe(1);
    const local = files.find((f) => f.path === "sandbox/isolated-device-calls.ts")?.text ?? "";
    expect(count(local, /\binvokeIsolatedDevice\(/g)).toBe(1);
  });

  it("the check sees a caller it does not list", () => {
    // red proof: a file calling the minter outside the list is reported
    const extra = { path: "jobs/some-job.ts", text: "accountAuthority({ accountId })" };
    const found = [...files, extra]
      .filter((f) => f.path !== DEFINITION && /\baccountAuthority\b/.test(f.text))
      .map((f) => f.path)
      .sort();
    expect(found).not.toEqual(Object.keys(ACCOUNT_ENTRIES).sort());
    expect(found).toContain("jobs/some-job.ts");
  });

  it("the check sees a new mint inside a listed file", () => {
    // red proof: a job in host-services.ts calling the helper, or the minter itself
    const path = "device-access/host-services.ts";
    const text = files.find((f) => f.path === path)?.text ?? "";
    const helpers = Object.keys(ACCOUNT_ENTRIES[path] ?? {});
    const pinned = { minter: helpers.length, calls: ACCOUNT_ENTRIES[path] };
    expect(mints(text, helpers)).toEqual(pinned);
    expect(
      mints(`${text}\nhostCallAuthority({ accountId, conversationId: null });`, helpers),
    ).not.toEqual(pinned);
    expect(
      mints(`${text}\naccountAuthority({ accountId, conversationId: null });`, helpers),
    ).not.toEqual(pinned);
  });
});
