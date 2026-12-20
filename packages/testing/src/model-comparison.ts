import {
  type EmbedRequest,
  type EmbedResult,
  type ImageGenerateRequest,
  type ImageGenerateResult,
  isModelError,
  type ModelErrorKind,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import { type ModelUpstream, openPackedModel, type PackedModel } from "./packed-model.js";

export type ModelCase =
  | { kind: "chat"; request: ModelRequest }
  | { kind: "embedding"; request: EmbedRequest }
  | { kind: "image_generation"; request: ImageGenerateRequest };

type Complete = Extract<ModelStreamEvent, { type: "message_complete" }>;
export type ModelObservation =
  | Complete
  | EmbedResult
  | ImageGenerateResult
  | { errorKind: ModelErrorKind | "unknown" | "redacted" };

async function invoke(provider: ModelProvider, input: ModelCase): Promise<ModelObservation> {
  const opts = { signal: new AbortController().signal };
  switch (input.kind) {
    case "embedding":
      if (provider.embed) return provider.embed(input.request, opts);
      break;
    case "image_generation":
      if (provider.generateImage) return provider.generateImage(input.request, opts);
      break;
    case "chat": {
      let terminal: Complete | undefined;
      for await (const event of provider.stream(input.request, opts)) {
        if (terminal) return { errorKind: "unknown" };
        if (event.type === "message_complete") terminal = event;
      }
      if (terminal) return terminal;
    }
  }
  return { errorKind: "unknown" };
}

/** Keep only data, never provider exceptions or a reference to a provider-owned object. */
export async function observeModelCase(
  provider: ModelProvider,
  input: ModelCase,
  secrets: readonly string[],
): Promise<ModelObservation> {
  try {
    const result = await invoke(provider, structuredClone(input));
    const json = JSON.stringify(result);
    if (secrets.some((key) => json.includes(JSON.stringify(key).slice(1, -1))))
      return { errorKind: "redacted" };
    return JSON.parse(json);
  } catch (error) {
    return { errorKind: isModelError(error) ? error.kind : "unknown" };
  }
}

/** Replay each request in order on both tiers of one trusted packed plugin. */
export async function compareModelProviderTiers(
  target: PackedModel & {
    /** Top-level deployment secret field to environment variable name. */
    credentialEnv: Record<string, string | Record<string, string>>;
    cases: readonly ModelCase[];
  },
  upstream?: ModelUpstream,
): Promise<{ inProcess: ModelObservation; isolated: ModelObservation }[]> {
  if (upstream && Object.keys(target.credentialEnv).length > 0) {
    throw new Error("A fake upstream takes no live credentials");
  }
  const secrets: string[] = [];
  const read = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error("Missing model credential environment variable");
    secrets.push(value);
    return value;
  };
  const credentials = Object.fromEntries(
    Object.entries(target.credentialEnv).map(([field, source]) => [
      field,
      typeof source === "string"
        ? read(source)
        : Object.fromEntries(
            Object.entries(source).map(([endpoint, name]) => [endpoint, read(name)]),
          ),
    ]),
  );
  try {
    const packed = await openPackedModel(target, upstream, upstream ? undefined : credentials);
    try {
      const control = await packed.inProcess();
      const rows = [];
      for (const input of target.cases) {
        rows.push({
          inProcess: await observeModelCase(control, input, secrets),
          isolated: await observeModelCase(packed.provider, input, secrets),
        });
      }
      return rows;
    } finally {
      await packed.teardown();
    }
  } catch {
    // Startup and teardown failures can carry parsed deployment configuration.
    throw new Error("Model tier comparison failed");
  }
}
