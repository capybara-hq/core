import {
  type AvailableHook,
  type HookOptions,
  isSafePackagePath,
  type JsonSchema,
  type SetupGuidePlace,
  type StaticExtensionManifest,
  type ToolSpec,
  type TriggerEventDeclaration,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { RpcByteChunk } from "./rpc.js";

export const ISOLATED_PACKAGE_ROOT = "/app/extension";
export const ISOLATED_STREAM_CHUNK = 64 * 1024;
export const ISOLATED_MODEL_RESULT_BYTES = 16 * 1024 * 1024;
export const ISOLATED_MAX_CALLBACKS = 256;

const boundedId = z.string().min(1).max(256);

/**
 * The child asks its org lane's PostgreSQL gate for a single-use connection token, sent as its
 * password to the gate. It is not a database credential: the child never holds one.
 */
export const ISOLATED_GATE_TOKEN = "gate.token";
export const ISOLATED_GATE_TOKEN_MAX = 128;

export const childInitSchema = z.strictObject({
  entry: z.string().refine(isSafePackagePath),
  nonce: boundedId,
  mode: z.enum(["registration", "org", "deployment", "setupCheck"]),
  orgId: boundedId.optional(),
  db: z
    .strictObject({
      login: boundedId,
      // the gate's endpoint, never a password (the gate authenticates upstream for the child)
      url: z
        .string()
        .min(1)
        .max(8192)
        .refine((url) => !URL.canParse(url) || new URL(url).password === ""),
    })
    .optional(),
  rls: z.enum(["off", "scoped", "enforce"]).optional(),
});

export type ChildInit = z.infer<typeof childInitSchema>;

export const childInvokeSchema = z.strictObject({
  callback: boundedId,
  invocation: boundedId,
  args: z.array(z.unknown()).max(8),
  config: z.unknown().optional(),
});

export type ChildInvoke = z.infer<typeof childInvokeSchema>;

export type ChildCallback =
  | { kind: "tool"; id: string; spec: ToolSpec; watchId?: string }
  | { kind: "ui.view" | "ui.action" | "ui.query"; id: string; target: string }
  | { kind: "setup.check"; id: string; target: string; place: SetupGuidePlace }
  | { kind: "queue"; id: string; name: string; concurrency?: number }
  | { kind: "hook.observe"; id: string; mount: AvailableHook; options: HookOptions }
  | {
      kind: "trigger-source";
      id: "trigger-source";
      events: TriggerEventDeclaration[];
      visibleId: "trigger-source.visible";
      subjectLinkId?: "trigger-source.subjectLink";
    }
  | { kind: "usage-counter"; id: "usage-counter.read" }
  | { kind: "bus"; id: string; topic: string };

export interface ChildRegistration {
  nonce: string;
  manifest: StaticExtensionManifest;
  configSchemas?: { deployment: JsonSchema };
  callbacks: ChildCallback[];
}

export type ChildBrokerCall = (
  method: string,
  payload: { invocation: string; args: unknown[] } | RpcByteChunk,
  options: { signal: AbortSignal },
) => Promise<unknown>;
