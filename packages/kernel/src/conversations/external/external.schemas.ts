import {
  EXTERNAL_EVENT_ID_RE,
  EXTERNAL_OPTION_ID_RE,
  type JsonValue,
  SIGNING_TEXT_ID_RE,
  scopeIssue,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * The schemas of external conversations (local agents spec Part 2): the routes' params and bodies,
 * and what a `conversation-target@1` provider's `targets()` must return to be listed.
 */

/** A target's key (`ConversationTargetInfo.key`). */
export const TARGET_KEY_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The target a first message starts an external conversation with. */
export const ExternalTargetRef = z
  .object({
    extension: z.string().min(1).max(100),
    targetKey: z.string().regex(TARGET_KEY_RE, "targetKey must be a target key"),
  })
  .strict();

/** A target's option id (a model, effort or mode the target lists). */
export const TargetOptionId = z.string().min(1).max(200);

/** `POST …/conversations/:id/external-requests/:requestId`: the route params. */
export const ExternalRequestParams = z.object({
  id: z.string().min(1).max(100),
  requestId: z.string().regex(EXTERNAL_EVENT_ID_RE, "requestId is not a request id"),
});

/** `POST …/conversations/:id/external-requests/:requestId`: the chosen option. */
export const ExternalAnswerBody = z
  .object({
    signingRequestId: z.string().uuid().optional(),
    optionId: z.string().regex(EXTERNAL_OPTION_ID_RE, "optionId is not an option id"),
  })
  .strict();

const LocalizedNameSchema = z.object({ zh: z.string().max(200), en: z.string().max(200) });
const TargetOptionSchema = z.object({ id: TargetOptionId, label: LocalizedNameSchema });
export const TargetSigningSchema = z
  .object({
    scope: z.custom<JsonValue>((value) => scopeIssue(value as JsonValue) === null, {
      message: "Expected a canonical JSON scope of at most 4 KiB with integers only",
    }),
    text: z.string().regex(SIGNING_TEXT_ID_RE),
  })
  .strict();
const TargetModeSchema = TargetOptionSchema.extend({ signing: TargetSigningSchema.optional() });

/**
 * One target as a provider's `targets()` returns it (`ConversationTargetInfo`); a target that does
 * not parse is left out of the list (logged).
 */
export const ConversationTargetInfoSchema = z.object({
  key: z.string().regex(TARGET_KEY_RE),
  label: LocalizedNameSchema,
  description: LocalizedNameSchema.optional(),
  icon: z.string().max(2000).optional(),
  devices: z
    .array(
      z.object({
        deviceId: z.string().min(1).max(100),
        ready: z.boolean().nullable(),
        models: z.array(TargetOptionSchema).max(200),
        efforts: z.array(z.string().max(200)).max(50),
        modes: z.array(TargetModeSchema).max(50),
        defaults: z.object({
          model: z.string().max(200).optional(),
          effort: z.string().max(200).optional(),
          mode: z.string().max(200).optional(),
        }),
      }),
    )
    .max(50),
});
