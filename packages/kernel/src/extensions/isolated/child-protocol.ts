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

export const childInitSchema = z.strictObject({
  entry: z.string().refine(isSafePackagePath),
  nonce: boundedId,
  mode: z.enum(["registration", "org", "deployment", "setupCheck"]),
  orgId: boundedId.optional(),
  db: z.strictObject({ login: boundedId, url: z.string().min(1).max(8192) }).optional(),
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
