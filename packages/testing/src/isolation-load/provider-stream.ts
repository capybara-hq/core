import { isIsolatedPoint, type ProviderRegistry, prepareModelStream } from "@capybara-hq/kernel";
import type { ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { ArmKind } from "./arm.js";
import { now } from "./clock.js";
import { WORKLOADS } from "./infra.js";
import type { FixtureObservation } from "./process-protocol.js";

/** Time logical deliveries on the replica. A terminal is tentative until iteration ends. */
export async function measureModelStream(
  events: AsyncIterable<ModelStreamEvent>,
  expected: number,
  clock = now,
): Promise<FixtureObservation> {
  let startedAt: number | undefined;
  let firstDeltaAt: number | undefined;
  let deltas = 0;

  for await (const event of events) {
    if (startedAt !== undefined) throw new Error("Event after model completion");
    if (event.type === "text_delta" && event.text === "token") {
      firstDeltaAt ??= clock();
      deltas++;
    } else if (
      event.type === "message_complete" &&
      event.stopReason === "end_turn" &&
      event.usage.outputTokens === expected &&
      event.content.length === 1 &&
      event.content[0]?.type === "text" &&
      event.content[0].text === "token".repeat(expected)
    ) {
      const marker = event.content[0].opaque;
      if (
        marker?.provider !== "isolation-load-model" ||
        marker.model !== "paced" ||
        typeof marker.data !== "number" ||
        !Number.isFinite(marker.data)
      )
        throw new Error("Missing model entry timestamp");
      startedAt = marker.data;
    } else throw new Error("Unexpected model event");
  }
  if (startedAt === undefined || firstDeltaAt === undefined || deltas !== expected)
    throw new Error("Incomplete model observation");
  return { startedAt, firstDeltaAt, finishedAt: clock(), deltas };
}

const profile = z.strictObject({
  url: z.string().min(1).max(512),
  deltas: z.number().int().min(1).max(10_000),
  intervalMs: z.number().int().min(0).max(60_000),
});

export async function runModelStream(
  registry: ProviderRegistry,
  orgId: string,
  input: unknown,
  signal: AbortSignal,
  kind: ArmKind,
) {
  const params = profile.parse(input);
  const ref = { provider: WORKLOADS.model.plugin, model: WORKLOADS.model.model };
  const { provider } = await registry.resolve(orgId, ref);
  if (isIsolatedPoint(provider) !== (kind === "isolated"))
    throw new Error("Model provider placement changed");
  const open = await prepareModelStream(
    provider,
    {
      model: ref.model,
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ type: "text", text: "Stream the requested tokens." }] },
      ],
      params,
      maxOutputTokens: params.deltas,
    },
    // Both arms use eval for a call outside a conversation with policy-only hook semantics.
    { ...ref, orgId, purpose: "eval", step: 0, attempt: 0, hooks: undefined },
    signal,
  );
  return measureModelStream(open(signal), params.deltas);
}
