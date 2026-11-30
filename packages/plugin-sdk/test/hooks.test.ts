import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type AvailableHook,
  type ExtensionContext,
  HOOK_MOUNT_POINTS,
  HOOKS_AVAILABLE,
  type HookHandler,
  type HookMediaPlaceholder,
  type HookPayloads,
  type HookVerdict,
  type ImageRequestHookPayload,
  type ImageResponseHookPayload,
  LIFECYCLE_HOOKS,
  type ModelCallRequestHookPayload,
  type ModelRequestHookPayload,
  type ModelResponseHookPayload,
  POLICY_HOOKS,
  type ToolPreHookPayload,
  type UnscopedModelCallRequestHookPayload,
  validatePermissions,
} from "../src/index.js";

describe("hook mount points", () => {
  it("the registrable mount points are a subset of the manifest mount points", () => {
    expect([...HOOKS_AVAILABLE]).toEqual([
      "model.request",
      "model.response",
      "tool.preExecute",
      "tool.postExecute",
      "usage.report",
      "org.member_removed",
      "agent.deleted",
      "org.deleted",
      "run.lifecycle",
    ]);
    for (const h of HOOKS_AVAILABLE) expect(HOOK_MOUNT_POINTS).toContain(h);
  });

  it("session.* and agent.preStep stay reserved: valid in a manifest, not registrable", () => {
    for (const h of ["session.start", "session.end", "agent.preStep"]) {
      expect(HOOKS_AVAILABLE as readonly string[]).not.toContain(h);
      expect(validatePermissions("p", { hooks: [h] })).toEqual([]);
    }
  });

  it("only model.request and tool.preExecute accept policy hooks", () => {
    expect([...POLICY_HOOKS]).toEqual(["model.request", "tool.preExecute"]);
    for (const h of POLICY_HOOKS) expect(HOOKS_AVAILABLE).toContain(h);
  });

  it("permissions.policyHooks: only policy mount points, each also in permissions.hooks", () => {
    expect(
      validatePermissions("p", {
        hooks: ["model.request", "tool.preExecute"],
        policyHooks: ["model.request", "tool.preExecute"],
      }),
    ).toEqual([]);
    expect(
      validatePermissions("p", { hooks: ["model.response"], policyHooks: ["model.response"] }),
    ).toEqual([
      'permissions.policyHooks has "model.response", which takes no policy hooks (allowed: model.request, tool.preExecute)',
    ]);
    expect(validatePermissions("p", { hooks: [], policyHooks: ["model.request"] })).toEqual([
      'permissions.policyHooks has "model.request", which is missing from permissions.hooks',
    ]);
    expect(validatePermissions("p", { policyHooks: "model.request" })).toEqual([
      "permissions.policyHooks must be an array",
    ]);
  });

  it("lifecycle mounts are registrable observe hooks and never policy hooks", () => {
    for (const h of ["org.member_removed", "agent.deleted", "org.deleted"]) {
      expect(HOOKS_AVAILABLE as readonly string[]).toContain(h);
      expect(HOOK_MOUNT_POINTS as readonly string[]).toContain(h);
      expect(POLICY_HOOKS as readonly string[]).not.toContain(h);
      expect(validatePermissions("p", { hooks: [h] })).toEqual([]);
      expect(validatePermissions("p", { hooks: [h], policyHooks: [h] })).toEqual([
        `permissions.policyHooks has "${h}", which takes no policy hooks (allowed: model.request, tool.preExecute)`,
      ]);
    }
    expect([...LIFECYCLE_HOOKS]).toEqual(["org.member_removed", "agent.deleted", "org.deleted"]);
  });

  it("run.lifecycle is a registrable observe hook (not a deletion lifecycle mount)", () => {
    expect(HOOKS_AVAILABLE as readonly string[]).toContain("run.lifecycle");
    expect(HOOK_MOUNT_POINTS as readonly string[]).toContain("run.lifecycle");
    expect(POLICY_HOOKS as readonly string[]).not.toContain("run.lifecycle");
    expect(LIFECYCLE_HOOKS as readonly string[]).not.toContain("run.lifecycle");
    expect(validatePermissions("p", { hooks: ["run.lifecycle"] })).toEqual([]);
  });

  it("model.request payloads carry media placeholders, never media sources (I-3)", () => {
    type Block = ModelCallRequestHookPayload["request"]["messages"][number]["content"];
    expectTypeOf<Extract<Exclude<Block, string>[number], { type: "image" }>>().toBeNever();
    expectTypeOf<
      Extract<Exclude<Block, string>[number], { type: "media_omitted" }>
    >().toEqualTypeOf<HookMediaPlaceholder>();
  });

  it("model.request payloads of embedding calls carry texts and no conversation fields", () => {
    type Embedding = Extract<ModelRequestHookPayload, { purpose: "embedding" }>;
    expectTypeOf<Embedding["input"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<Embedding["extension"]>().toEqualTypeOf<string>();
    expectTypeOf<Embedding["conversationId"]>().toEqualTypeOf<undefined>();
    expectTypeOf<Embedding["runId"]>().toEqualTypeOf<undefined>();
    // a handler reading conversation fields off the union must handle their absence
    expectTypeOf<ModelRequestHookPayload["conversationId"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<
      Exclude<ModelRequestHookPayload, Embedding | ImageRequestHookPayload>
    >().toEqualTypeOf<ModelCallRequestHookPayload | UnscopedModelCallRequestHookPayload>();
  });

  it("purpose image narrows the model hook payloads to the image ones", () => {
    expectTypeOf<
      Extract<ModelRequestHookPayload, { purpose: "image" }>
    >().toEqualTypeOf<ImageRequestHookPayload>();
    expectTypeOf<
      Extract<HookPayloads["model.response"], { purpose: "image" }>
    >().toEqualTypeOf<ImageResponseHookPayload>();
    expectTypeOf<
      Exclude<HookPayloads["model.response"], ImageResponseHookPayload>
    >().toEqualTypeOf<ModelResponseHookPayload>();
  });

  it("ctx.hooks.on types the payload by mount point", () => {
    expectTypeOf<
      Parameters<HookHandler<"tool.preExecute">>[0]
    >().toEqualTypeOf<ToolPreHookPayload>();
    expectTypeOf<ReturnType<HookHandler<AvailableHook>>>().toEqualTypeOf<
      Promise<HookVerdict> | HookVerdict
    >();
    expectTypeOf<ExtensionContext["hooks"]["on"]>().toBeFunction();
  });
});
