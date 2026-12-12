import {
  isDeferredStatement,
  isRecordedStatement,
  parseSignedApproval,
  type SignedApproval,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { CONTROL_OR_HIDDEN_RE } from "../text.js";

export const STATEMENT_BYTES = 16_384;
export const SIGNED_OP_BYTES = 16_384;
export const APPROVAL_BYTES = 20_480;

/** PostgreSQL's JSONB text representation adds a space after each comma and colon. */
export function jsonbBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value)) + separatorCount(value);
}

function separatorCount(value: unknown): number {
  if (Array.isArray(value))
    return Math.max(0, value.length - 1) + value.reduce((n, child) => n + separatorCount(child), 0);
  if (value === null || typeof value !== "object") return 0;
  const children = Object.values(value);
  return (
    children.length +
    Math.max(0, children.length - 1) +
    children.reduce<number>((n, child) => n + separatorCount(child), 0)
  );
}

const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);
const clientName = z
  .string()
  .trim()
  .min(1)
  .refine(
    (name) => Buffer.byteLength(name) <= 200 && !CONTROL_OR_HIDDEN_RE.test(name),
    "Use a visible name of at most 200 bytes",
  );
const registrationResponse = z
  .object({
    id: base64url(1366),
    rawId: base64url(1366),
    type: z.literal("public-key"),
    response: z
      .object({
        clientDataJSON: base64url(8192),
        attestationObject: base64url(32_768),
      })
      .strip(),
    clientExtensionResults: z.object({}).strip(),
  })
  .strip();

export const RegistrationBody = z.object({ clientName, response: registrationResponse }).strict();

export const SignedApprovalBody = z.unknown().transform((value, ctx): SignedApproval => {
  try {
    const approval = parseSignedApproval(value);
    if (
      !approval.rememberOnly &&
      jsonbBytes(approval) <= APPROVAL_BYTES &&
      jsonbBytes(approval.statement) <= STATEMENT_BYTES &&
      (approval.statement.kind !== "delegation" ||
        jsonbBytes({ keyId: approval.keyId, signature: approval.signature }) <= 2048) &&
      (!isDeferredStatement(approval.statement) ||
        jsonbBytes({ type: "remember", approval }) <= SIGNED_OP_BYTES) &&
      (!isRecordedStatement(approval.statement) ||
        jsonbBytes({ type: "record", approval }) <= SIGNED_OP_BYTES)
    )
      return approval;
  } catch {
    // Use the same validation response for a malformed or oversized envelope.
  }
  ctx.addIssue({ code: "custom", message: "Invalid or oversized signed approval" });
  return z.NEVER;
});

export const RemoveKeyBody = z.object({ approvals: z.array(SignedApprovalBody).max(32) }).strict();

export class RegistrationBodyDto extends createZodDto(
  RegistrationBody,
  "SigningKeyRegistrationBody",
) {}
export class SignedApprovalBodyDto extends createZodDto(SignedApprovalBody, "SignedApprovalBody") {}
export class RemoveKeyBodyDto extends createZodDto(RemoveKeyBody, "RemoveSigningKeyBody") {}

export class SigningIdParamsDto extends createZodDto(
  z.object({ id: z.uuid() }),
  "SigningIdParams",
) {}
export class SigningKeyParamsDto extends createZodDto(
  z.object({ keyId: z.uuid() }),
  "SigningKeyParams",
) {}

export const DelegationInput = z
  .object({
    conversationId: z.uuid().optional(),
    taskId: z.uuid().optional(),
    kinds: z
      .array(z.enum(["directory", "private-host", "host-service", "outside-sandbox"]))
      .min(1)
      .max(4),
    directories: z.array(z.string()).max(64).optional(),
    hosts: z.array(z.string()).max(256).optional(),
    services: z.array(z.string()).max(64).optional(),
    serviceScopes: z.record(z.string(), z.json()).optional(),
    expiresAt: z.number().int().positive().optional(),
  })
  .strict()
  .refine((x) => Boolean(x.conversationId) !== Boolean(x.taskId));
export class DelegationInputDto extends createZodDto(DelegationInput, "DelegationInput") {}
export class DelegationParamsDto extends createZodDto(
  z.object({ id: z.uuid(), delegationId: z.uuid() }),
  "DelegationParams",
) {}
