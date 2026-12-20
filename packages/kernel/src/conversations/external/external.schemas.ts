import {
  EXTERNAL_EVENT_ID_RE,
  EXTERNAL_OPTION_ID_RE,
  localAgentModePolicy,
  parseTargetLaunch,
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
    optionId: z.string().regex(EXTERNAL_OPTION_ID_RE, "optionId is not an option id"),
  })
  .strict();

const LocalizedNameSchema = z.object({ zh: z.string().max(200), en: z.string().max(200) });
const TargetOptionSchema = z.object({ id: TargetOptionId, label: LocalizedNameSchema });
const TargetModeSchema = TargetOptionSchema.extend({
  launch: z
    .unknown()
    .transform((value, ctx) => {
      try {
        return parseTargetLaunch(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "Invalid agent mode" });
        return z.NEVER;
      }
    })
    .optional(),
}).strict();

// Target avatars are image sources only. Check the original header for inline SVG,
// then use URL parsing to recognize other data schemes after browser normalization.
const TargetIconSchema = z
  .string()
  .max(8192)
  .refine((icon) => {
    if (/^data:image\/svg\+xml(?:;charset=utf-8)?(?:;base64)?,./i.test(icon)) return true;
    if (icon.length > 2000) return false;
    try {
      return new URL(icon, "https://example.invalid").protocol !== "data:";
    } catch {
      return false;
    }
  });

/**
 * One target as a provider's `targets()` returns it (`ConversationTargetInfo`); a target that does
 * not parse is left out of the list (logged).
 */
export const ConversationTargetInfoSchema = z.object({
  key: z.string().regex(TARGET_KEY_RE),
  label: LocalizedNameSchema,
  description: LocalizedNameSchema.optional(),
  icon: TargetIconSchema.optional(),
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

/** An empty provider defaults bag selects only the SDK's human default. */
export function selectedLocalMode(agent: string, explicit?: string, configured?: string) {
  return explicit ?? configured ?? localAgentModePolicy(agent, "person").mode;
}
