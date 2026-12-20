import {
  type EmbedRequest,
  type EmbedResult,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelEmbeddingInfo,
  type ModelProvider,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { estimateTextTokens } from "../../../runtime/context/tokens.js";
import type { ExtensionPackageSection } from "../../package.js";
import { assertIsolatedSection, type IsolatedSectionGrant } from "../admission.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { resultRequest } from "./model-request.js";
import { REVIEWED_SHA512 } from "./model-transfer.js";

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

export { modelProviderRegistration } from "../child-model.js";

interface ModelTransport {
  /** The archive digest the revision's lanes were started for. */
  readonly sha512: string;
  list: ModelProvider["listModels"];
  chat: ModelProvider["stream"];
  image: NonNullable<ModelProvider["generateImage"]>;
  /**
   * The host-resolved embedding facts of the request's model and the call's dispatch; throws
   * before anything is sent when the resolution has no valid facts.
   */
  embedding: (
    request: EmbedRequest,
    options: Parameters<NonNullable<ModelProvider["embed"]>>[1],
  ) => { info: ModelEmbeddingInfo; dispatch: Parameters<typeof resultRequest>[2] };
}

/**
 * The kernel's provider for an isolated revision's model registration. The revision is the
 * reviewed one (`sha512` is the archive digest its grant is bound to) and its lanes run that
 * archive; the descriptor only says which optional methods the child registered. Token counts of
 * embedding inputs come from the kernel's own estimator against the host-resolved listing, never
 * from a child descriptor, a model id alone or reported usage.
 */
export function bindModelProvider(
  revision: { sha512: string; review: { section: ExtensionPackageSection } },
  grant: IsolatedSectionGrant | undefined,
  declarations: unknown,
  transport: ModelTransport,
): ModelProvider {
  const { section } = revision.review;
  if (
    !REVIEWED_SHA512.test(revision.sha512) ||
    section.manifest.name !== section.name ||
    section.manifest.version !== section.version ||
    transport.sha512 !== revision.sha512
  )
    refuse();
  assertIsolatedSection(section, grant);
  const parsed = z.tuple([descriptor]).safeParse(declarations);
  if (!parsed.success) refuse();
  const [methods] = parsed.data;
  const embed: NonNullable<ModelProvider["embed"]> = async (request, opts) => {
    const { info, dispatch } = transport.embedding(request, opts);
    return (await resultRequest(
      { method: "embed", request, info },
      (_model, text) => estimateTextTokens(text),
      dispatch,
    )) as EmbedResult;
  };
  return Object.freeze({
    listModels: transport.list,
    stream: transport.chat,
    ...(methods.embed && { embed }),
    ...(methods.generateImage && { generateImage: transport.image }),
  });
}
