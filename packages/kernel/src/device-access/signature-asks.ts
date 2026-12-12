import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type DeviceAccessCtx,
  DeviceAccessError,
  type DeviceServiceSpec,
  delegationAdmits,
  delegationSubject,
  deviceServiceId,
  hostCallSubject,
  hostServiceArgsDigest,
  hostServiceStartSubject,
  type JsonValue,
  parseDelegationBody,
  renderSigningText,
  type SignedApproval,
  type SignedStatement,
  type SigningTextTemplate,
  scopeIssue,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { SignedApprovalBody } from "../signing/dto.js";
import { type DeviceSigner, liveDelegation } from "../signing/live-delegation.js";
import { signingOrigin } from "../signing/signing-keys.service.js";
import { SigningRequests } from "../signing/signing-requests.service.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import { callScopeOf } from "../tools/call-scope.js";
import { canonicalJson } from "../tools/canonical-json.js";
import type { DeviceAccessCaller } from "./device-access.service.js";

type At = DeviceSigner & { call: ToolCallContext | null };
type Claims = Pick<SignedStatement, "kind" | "service" | "scope" | "subject" | "text" | "lifetime">;
const invalid = (message: string) => new DeviceAccessError("invalid_request", message);
const CALL_MS = 900_000;
export function checkedApprovals(approvals?: SignedApproval[]) {
  if (approvals === undefined) return;
  try {
    if (!Array.isArray(approvals) || approvals.length > 32) throw invalid("Invalid approvals");
    return approvals.map((a) => SignedApprovalBody.parse(a));
  } catch {
    throw invalid("Supply at most 32 signed approvals.");
  }
}
export function renderClaims(
  template: SigningTextTemplate | undefined,
  raw: JsonValue,
  conversationId: string,
  deviceId: string,
  path: string | null,
) {
  if (!template) throw invalid("Choose a declared signing text.");
  function expand(v: JsonValue): JsonValue {
    if (v === "$project") return path ?? `~/.capybara/workspace/${deviceId}`;
    if (v === "$conversationId") return conversationId;
    if (Array.isArray(v)) return v.map(expand);
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
    return v;
  }
  try {
    if (scopeIssue(raw)) throw invalid("Invalid signing scope");
    const scope = expand(raw);
    if (scopeIssue(scope)) throw invalid("Invalid expanded signing scope");
    return {
      scope,
      text: {
        zh: renderSigningText(template, scope, "zh"),
        en: renderSigningText(template, scope, "en"),
      },
    };
  } catch (e) {
    throw invalid(e instanceof Error ? e.message : "Invalid signing scope");
  }
}
function signingError(e: unknown): never {
  if (e instanceof ApiError && e.code === "signature_unavailable")
    throw new DeviceAccessError(e.code, e.message);
  if (e instanceof ApiError && e.code === "validation_failed") throw invalid(e.message);
  throw e;
}

// A mixed grant is an opaque handle to the original assertion. Both the subject and
// the review text can contain other services' private claims.
function serviceView(approval: SignedApproval, service: string): SignedApproval {
  const body = parseDelegationBody(approval.statement.subject);
  if (body.services?.length === 1 && body.kinds.length === 1) return approval;
  const { text: _text, ...statement } = approval.statement;
  const scope = body.serviceScopes?.[service];
  const subject = delegationSubject({
    deviceId: body.deviceId,
    notBefore: body.notBefore,
    expiresAt: body.expiresAt,
    ...(body.conversationId && { conversationId: body.conversationId }),
    ...(body.taskId && { taskId: body.taskId }),
    kinds: ["host-service"],
    services: [service],
    ...(scope !== undefined && { serviceScopes: { [service]: scope } }),
  });
  return { ...approval, statement: { ...statement, subject } };
}

@Injectable()
export class SignatureAsks {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(SigningRequests) private readonly requests: SigningRequests,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
  ) {}
  async live(a: At, service: string) {
    const grant = await this.current(a, service);
    return grant ? [serviceView(grant, service)] : [];
  }
  async forMachine(a: At, service: string, supplied: SignedApproval[] | undefined) {
    if (!supplied?.some((x) => x.statement.kind === "delegation")) return supplied;
    const live = await this.current(a, service);
    const view = live && serviceView(live, service);
    return supplied.map((x) => {
      if (x.statement.kind !== "delegation") return x;
      if (!live || (!isDeepStrictEqual(x, live) && !isDeepStrictEqual(x, view)))
        throw new DeviceAccessError(
          "approval_signature_invalid",
          "This delegation is not active for this call.",
        );
      return live;
    });
  }
  private async current(a: At, service: string) {
    const { orgId, deviceId, accountId, call } = a;
    // A page has no run lineage. Never lend it a conversation or automation grant.
    if (!call) return;
    const facts = callScopeOf(call)?.facts;
    if (!facts) return;
    const approval = await liveDelegation(this.db.db, {
      orgId,
      deviceId,
      accountId,
      rootConversationId: facts.rootConversationId,
      runId: facts.runId,
    });
    return approval &&
      delegationAdmits(
        parseDelegationBody(approval.statement.subject),
        { kind: "host-service", service },
        Date.now(),
      )
      ? approval
      : undefined;
  }
  async request(
    caller: DeviceAccessCaller,
    a: At,
    req: Parameters<DeviceAccessCtx["requestSignature"]>[1],
  ) {
    req = structuredClone(req);
    if (
      Object.keys(req).some(
        (key) => !["kind", "service", "scope", "text", "expiresInMs"].includes(key),
      )
    )
      throw invalid("Request a signature for one declared service only.");
    const { call, orgId, deviceId, accountId } = a;
    const facts = call && callScopeOf(call)?.facts;
    if (!facts || !call || !["host-call", "delegation"].includes(req.kind))
      throw invalid("Sign from an interactive tool call.");
    const conversationId = facts.rootConversationId;
    const conv = await this.db.db
      .selectFrom("conversations")
      .select(["project_path", "device_id"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where("account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirstOrThrow();
    const service = deviceServiceId(caller.extension, req.service);
    const templates = caller.signingTexts;
    const { scope, text } = renderClaims(
      templates && Object.hasOwn(templates, req.text) ? templates[req.text] : undefined,
      req.scope,
      conversationId,
      deviceId,
      conv.project_path,
    );
    const delegation = req.kind === "delegation";
    const max = delegation ? 86_400_000 : CALL_MS;
    const duration = req.expiresInMs ?? max;
    if (!Number.isSafeInteger(duration) || duration <= 0 || duration > max)
      throw invalid("Invalid signing lifetime.");
    const now = Date.now();
    if (delegation && conv.device_id !== deviceId)
      throw invalid("Delegate only on the conversation device.");
    const claims: Claims = delegation
      ? {
          kind: "delegation",
          text,
          lifetime: "conversation",
          subject: delegationSubject({
            deviceId,
            conversationId,
            notBefore: now,
            expiresAt: now + duration,
            kinds: ["host-service"],
            services: [service],
            serviceScopes: { [service]: scope },
          }),
        }
      : {
          kind: "host-call",
          text,
          lifetime: "call",
          service,
          scope,
          subject: await hostCallSubject(scope),
        };
    return this.ask(a, claims, now, duration, { service, scope, text, kind: req.kind }).catch(
      signingError,
    );
  }
  async start(
    a: At,
    service: string,
    spec: DeviceServiceSpec,
    digest: string,
    supplied: SignedApproval[] | undefined,
    offerCombined: () => Promise<{ id: string } | null>,
  ) {
    const { orgId, accountId, deviceId } = a;
    await this.requests.assertAvailable(orgId, accountId, deviceId).catch(signingError);
    const subject = await hostServiceStartSubject({
      filesDigest: digest,
      argsDigest: await hostServiceArgsDigest(spec.args),
    });
    supplied = await this.forMachine(a, service, supplied);
    if (!a.call || !callScopeOf(a.call)?.facts?.unattended) {
      const combined = await offerCombined();
      if (combined)
        throw new DeviceAccessError(
          "signature_required",
          "Allow the service on this computer to start it.",
          { details: { reason: "pending", signingRequestId: combined.id } },
        );
    }
    if (
      supplied?.some(
        ({ statement: s }) =>
          s.kind === "delegation" ||
          (s.kind === "host-service" &&
            s.deviceId === deviceId &&
            s.orgId === orgId &&
            s.service === service &&
            s.subject === subject),
      )
    )
      return supplied;
    const live = await this.current(a, service);
    const text = {
      en: `Start ${service} on this computer (${spec.entry}).`,
      zh: `在此电脑启动 ${service}（${spec.entry}）。`,
    };
    const claims: Claims = { kind: "host-service", subject, service, lifetime: "call", text };
    const approval =
      live ?? (await this.ask(a, claims, Date.now(), CALL_MS, claims).catch(signingError));
    return checkedApprovals([...(supplied ?? []), approval]);
  }
  private async ask(a: At, claims: Claims, issuedAt: number, duration: number, binding: unknown) {
    const { orgId, accountId, deviceId, call } = a;
    const scope = call && callScopeOf(call);
    const facts = scope?.facts;
    if (call && (!facts?.toolKey || facts.unattended || scope?.watch || scope?.signatureWait))
      throw invalid("Only an interactive tool call can ask for a signature.");
    const conversationId = facts?.rootConversationId;
    const expiresAt = issuedAt + duration;
    const statement = {
      v: 1 as const,
      origin: signingOrigin(this.config).origin,
      orgId,
      deviceId,
      ...claims,
      issuedAt,
      expiresAt,
      nonce: randomBytes(16).toString("base64url"),
      ...(conversationId && { conversationId }),
    };
    const specHash = createHash("sha256")
      .update(canonicalJson({ deviceId, binding, duration }))
      .digest("hex");
    const id = randomUUID();
    const input = {
      orgId,
      accountId,
      deviceId,
      statement,
      answerBy: Math.min(
        expiresAt,
        issuedAt + 600_000,
        issuedAt + this.config.get().tools.approvalTimeoutHours * 3_600_000,
      ),
      ...(conversationId && { conversationId }),
    };
    if (!call || !scope || !facts?.toolKey) {
      const page = await this.requests.pageStart(input, specHash);
      if ("approval" in page) return page.approval;
      throw new DeviceAccessError("signature_required", "Sign this start on the device page.", {
        details: { reason: "pending", signingRequestId: page.id },
      });
    }
    // The call may resume on another replica. Reuse the decision only for the same
    // service, scope, text and duration, never a replacement statement with a fresh nonce.
    const request = await this.requests.create({ ...input, approvalId: id });
    const ask = await this.approvals.request({
      orgId,
      conversationId: call.conversationId,
      requestedFor: accountId,
      approverRole: null,
      runId: facts.runId,
      callId: call.callId,
      toolKey: facts.toolKey,
      step: facts.step,
      connectorId: null,
      input: {},
      specHash,
      scopes: ["once"],
      signatureAsk: { id, request, callAttempt: facts.callAttempt ?? 1 },
      ...(claims.text && { summary: claims.text }),
    });
    if (ask.status === "pending") {
      scope.signatureWait = { id: ask.id, expiresAt: ask.expiresAt };
      throw new DeviceAccessError("signature_required", "Waiting for the person to sign.");
    }
    if (ask.status !== "approved")
      throw new DeviceAccessError(
        "approval_denied",
        "The signing request was declined or expired.",
      );
    const prior = ask.signingRequests?.[0];
    const approval = prior && (await this.requests.result(orgId, accountId, prior.id));
    if (!approval)
      throw new DeviceAccessError(
        "approval_signature_invalid",
        "The signature is no longer available.",
      );
    return approval;
  }
}
