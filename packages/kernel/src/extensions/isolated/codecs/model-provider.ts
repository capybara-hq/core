import {
  type EmbedResult,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelProvider,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { KernelIsolationTestSeams } from "../../../lifecycle/tokens.js";
import { modelFixtureFor, testSectionGrantFor } from "../../isolation-test-seam.js";
import type { ExtensionPackageSection } from "../../package.js";
import { assertIsolatedSection } from "../admission.js";
import type { ServingRole } from "../lanes.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { modelError } from "./model-events.js";
import { resultRequest } from "./model-request.js";

const descriptor = z.strictObject({
  point: z.literal(MODEL_PROVIDER_EXTENSION_POINT_V2),
  listModels: z.literal(true),
  stream: z.literal(true),
  embed: z.boolean(),
  generateImage: z.boolean(),
});

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

export { modelFixtureRegistration } from "../child-model.js";

interface FixtureTransport {
  readonly role: ServingRole;
  readonly sha512: string;
  list: ModelProvider["listModels"];
  chat: ModelProvider["stream"];
  image: NonNullable<ModelProvider["generateImage"]>;
  embedding: (
    options: Parameters<NonNullable<ModelProvider["embed"]>>[1],
  ) => Parameters<typeof resultRequest>[2];
}

/** A private test proxy. Its transport stays behind the registry and the existing request hooks.
 * Never infer a tokenizer from a child descriptor, a model id alone or reported usage. */
export function bindModelFixture(
  options: KernelIsolationTestSeams,
  archive: { sha512: string; review: { section: ExtensionPackageSection } },
  declarations: unknown,
  transport: FixtureTransport,
  callerRole: ServingRole,
): ModelProvider {
  const { section } = archive.review;
  const { name, version } = section;
  const pin = modelFixtureFor(options, { plugin: name, version, sha512: archive.sha512 });
  if (
    !pin ||
    section.manifest.name !== name ||
    section.manifest.version !== version ||
    transport.sha512 !== pin.sha512 ||
    transport.role !== callerRole ||
    !["worker", "api", "gateway"].includes(callerRole)
  )
    refuse();
  assertIsolatedSection(
    section,
    testSectionGrantFor(options, name, { section, sha512: archive.sha512 }),
  );
  const parsed = z.tuple([descriptor]).safeParse(declarations);
  if (!parsed.success) refuse();
  const [methods] = parsed.data;
  const embed: NonNullable<ModelProvider["embed"]> = async (request, opts) => {
    if (request.model !== pin.embeddingModel) throw modelError("invalid_request");
    // Fixed by the pinned test archive's script.ts and its emb-1 declaration.
    return (await resultRequest(
      {
        method: "embed",
        request,
        info: { maxInputTokens: 512, maxBatch: 4, dimensions: [8, 16], defaultDimensions: 8 },
      },
      (_model, text) => Math.ceil(text.length / 4),
      transport.embedding(opts),
    )) as EmbedResult;
  };
  return Object.freeze({
    listModels: transport.list,
    stream: transport.chat,
    ...(methods.embed && { embed }),
    ...(methods.generateImage && { generateImage: transport.image }),
  });
}
