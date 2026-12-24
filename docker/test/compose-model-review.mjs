// Only the disposable Compose smoke deployment may confirm this exact keyless route.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const plugin = "openai-compatible";
const version = "0.1.0-rc.23";
const integrity =
  "sha512-U/VoPWcmUcTXRcvLIZ607g0nXZXgqSZSQAGS+f3MRT3fQBsjom19/6WvrH6kEnpnovDq/chHwn8lPiVSQltOqQ==";
const sha512 = Buffer.from(integrity.slice(7), "base64").toString("hex");
const keys = [
  "config.deployment.secret:apiKeys",
  "config.deployment:endpoints",
  "permissions.net.bearer:bearer:chat:ef8d569d2864a36b8f2d88232f2e951c359ef1a17a4cdbd5eb785cf48fb1838a",
  "permissions.net.privateendpoints:llm-gateway",
  "provides:model-provider@2",
];
const route = [plugin, "llm-gateway", "smoke", "https://smoke-model:8080", "/v1"];
const key =
  "permissions.net.credential-exchange:model-route-v1:" +
  createHash("sha256").update(JSON.stringify(route)).digest("hex");

function check(ok, field) {
  if (!ok) throw new Error(`Smoke model mismatch: ${field}`);
}
function exact(actual, expected) {
  return actual.length === expected.length && expected.every((item) => actual.includes(item));
}
function scope(value) {
  return value.mode === "optional" && value.orgs.length === 0;
}
function identity(value) {
  return value.version === version && value.sha512 === sha512;
}
function read(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function main() {
  const [mode, file, path] = process.argv.slice(2);
  if (mode === "warnings") {
    // Only the current worker cohort, scoped to this fixture org. No raw log output.
    const reasons = new Set([
      "source",
      "snapshot",
      "operation",
      "binding",
      "generation",
      "consent",
      "placement",
      "headers",
      "transport",
      "dispatch",
      "direct",
      "refused",
    ]);
    const seen = new Set();
    for (const line of readFileSync(0, "utf8").split("\n")) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        row?.msg === "Model request refused" &&
        row.level === "warn" &&
        row.plugin === plugin &&
        row.orgId === file &&
        reasons.has(row.reason)
      ) {
        seen.add(row.reason);
      }
    }
    console.log("worker refusal reasons:", [...seen].join(",") || "unavailable");
    return;
  }
  const value = read(file);
  if (mode === "suggestions-off") {
    check(value.settings?.promptSuggestions === "off", "org suggestions");
    return;
  }
  if (mode === "manual-title") {
    const conversation = value.conversation;
    check(
      path &&
        process.argv[5] &&
        conversation?.id === path &&
        conversation.orgId === process.argv[5],
      "conversation identity",
    );
    check(
      conversation.titleSource === "manual" && conversation.title === "Compose Echo",
      "manual title",
    );
    return;
  }
  if (mode === "terminal" || mode === "denied") {
    const calls = value.events.filter((e) => e.type === "model_call");
    const provider = calls.filter((e) => e.payload?.provider === plugin);
    const matched = provider.filter((e) => e.payload?.model === "smoke/echo");
    const failures = value.events.filter((e) => e.type === "run_failed");
    const code = failures.length === 1 ? failures[0].payload?.error?.code : undefined;
    const known = [
      "model.auth",
      "model.invalid_request",
      "model.network",
      "model.timeout",
      "model.rate_limited",
      "model.overloaded",
      "model.server",
      "model.refusal",
      "model.context_overflow",
      "model.unconfigured",
      "run.provider_error",
      "run.provider_unavailable",
      "run.model_unavailable",
    ];
    const safeCode = known.includes(code) ? code : "unavailable";
    if (mode === "terminal") {
      console.log(
        "calls, openai-compatible, smoke/echo matches, failures, code:",
        calls.length,
        provider.length,
        matched.length,
        failures.length,
        safeCode,
      );
      return;
    }
    // Only the page used for the assertions. Never print event payloads or identifiers.
    const single = calls.length === 1 ? calls[0].payload : undefined;
    console.error(
      "denied event page",
      JSON.stringify({
        events: value.events.length,
        calls: calls.length,
        providersMatched: provider.length,
        pairsMatched: matched.length,
        providerMatch: typeof single?.provider === "string" ? single.provider === plugin : null,
        modelMatch: typeof single?.model === "string" ? single.model === "smoke/echo" : null,
        failures: failures.length,
        finished: value.events.filter((e) => e.type === "run_finished").length,
        aborted: value.events.filter((e) => e.type === "run_aborted").length,
        assistant: value.events.filter((e) => e.type === "assistant_message").length,
        code: safeCode,
      }),
    );
    // Echo has no fallback. The main model gets at most one retry (core #2534).
    check(calls.length >= 1 && calls.length <= 2, "attempt count");
    check(provider.length === calls.length, "provider");
    check(matched.length === calls.length, "model");
    check(
      calls.every((e) => e.payload.fallback === false),
      "fallback",
    );
    check(failures.length === 1 && (code === "model.auth" || code === "model.network"), "refusal");
    check(
      !value.events.some((e) =>
        ["assistant_message", "run_finished", "run_aborted"].includes(e.type),
      ),
      "turn",
    );
    return;
  }
  if (mode === "missing") {
    check(value.error.code === "plugin.full_access_ack_invalid", "missing acknowledgement");
    return;
  }
  const g = read(path);
  check(Number.isSafeInteger(g.generation) && g.generation > 0, "generation");
  check(identity(g) && g.approval_scope === "optional", "grant identity");
  check(g.state === "approved" && !g.disabled_keys.length && !g.retired_keys.length, "live grant");
  check(!Object.keys(g.realms).length, "grant realms");
  check(value.plugin === plugin && identity(value.revision), "revision");
  if (mode === "confirmed") {
    check(g.source === "review" && g.authority === "super_admin", "approval source");
    check(exact(g.keys, [...keys, key]), "approved keys");
    check(value.grant.status === "granted" && value.grant.generation === g.generation, "grant");
    check(g.generation === Number(process.argv[5]) + 1, "replacement");
    check(g.review_hash === process.argv[6], "hash");
    return;
  }
  check(mode === "omit" || mode === "confirm", "mode");
  check(g.source === "operator_config" && g.authority === "operator", "preseed");
  check(exact(g.keys, keys), "original keys");
  const { review, isolation } = value;
  const { display: d, hash } = review;
  check(isolation === "available" && d.execution.server === "isolated", "isolation");
  check(review.consent.kind === "review" && !review.blocked && !value.restoration, "review");
  check(d.authority === "super_admin" && d.execution.confirmable, "authority");
  check(scope(d.approvalScope) && scope(d.previous.approvalScope), "scope");
  check(identity(d.previous.revision) && d.previous.revision.plugin === plugin, "previous");
  check(d.previous.generation === g.generation && d.previous.reviewHash === g.review_hash, "base");
  check(!review.acknowledge.length && !Object.keys(d.execution.realms).length, "realms");
  check(!d.unknownKeys.length && !d.missingPurposes.length && !d.removed.length, "purposes");
  check(
    exact(
      d.rows.map((r) => r.key),
      [...keys, key],
    ),
    "permission set",
  );
  for (const row of d.rows) {
    if (row.key === key) check(row.platformCredential && row.change === "added", "route");
    else check(!row.platformCredential && row.change === "retained", "other permission");
  }
  check(/^review:v1:[a-f0-9]{64}$/.test(hash), "review hash");
  const body = {
    revision: { version, sha512 },
    reviewHash: hash,
    fullAccessAcknowledgement: {
      reviewHash: hash,
      realms: [],
      ...(mode === "confirm" && { platformCredentialKeys: [key] }),
    },
  };
  console.log(JSON.stringify(body));
}

try {
  main();
} catch (error) {
  console.error(
    error.message?.startsWith("Smoke model mismatch:")
      ? error.message
      : "Invalid smoke review data",
  );
  process.exitCode = 1;
}
