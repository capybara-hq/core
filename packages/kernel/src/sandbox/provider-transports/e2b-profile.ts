import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * What a `device-e2b` create asks for (spec §5.1): the configured template alias, the template id
 * that alias names now, and the configured sandbox timeout. Its digest is the allocation's
 * `profile_digest`; `create` refuses unless the alias still names this template, so a template
 * re-pointed between the intent and the send refuses before any effect.
 */
export type E2bProfile = Readonly<{ alias: string; templateID: string; timeout: number }>;

/** Only an omitted field inherits the pinned domain. A supplied value cannot retarget envd. */
export function e2bResponseDomain(reviewed: string) {
  return z.literal(reviewed).default(reviewed);
}

export const e2bTemplateAlias = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/);
const templateID = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
/** `GET /templates/aliases/{alias}`: a public template refuses (spec §8 rule 2). */
export const e2bTemplateReply = z.object({
  templateID,
  public: z.literal(false),
  // E2B OpenAPI TemplateAliasResponse and fake-e2b return only templateID and public.
  // Creation proves the template was usable. Reject any explicit non-ready status.
  status: z.literal("ready").optional(),
});

/** The profile of a configured alias and its alias reply; undefined on any deviation. */
export function e2bProfile(
  config: { template: string; timeoutSeconds: number },
  reply: unknown,
): E2bProfile | undefined {
  const template = e2bTemplateReply.safeParse(reply);
  const timeout = config.timeoutSeconds;
  if (
    !template.success ||
    !e2bTemplateAlias.safeParse(config.template).success ||
    !Number.isSafeInteger(timeout) ||
    timeout < 60 ||
    timeout > 86_400
  )
    return undefined;
  return Object.freeze({ alias: config.template, templateID: template.data.templateID, timeout });
}

/** `profile_digest`: hex sha256 over the profile's canonical JSON (fixed key order). */
export function e2bProfileDigest(profile: E2bProfile): string {
  const canonical = JSON.stringify([profile.alias, profile.templateID, profile.timeout]);
  return createHash("sha256").update(`e2b-profile\0${canonical}`).digest("hex");
}

/**
 * `request_digest` (N6): sha256 over the canonical JSON of the create fields an inspection echoes,
 * so the reconcile adopts only a sandbox made by this exact request.
 */
export function e2bRequestDigest(fields: {
  templateID: string;
  domain: string;
  sandboxMarker: string;
  deploymentMarker: string;
}): Buffer {
  const canonical = JSON.stringify([
    fields.templateID,
    fields.domain,
    fields.sandboxMarker,
    fields.deploymentMarker,
  ]);
  return createHash("sha256").update(`e2b-request\0${canonical}`).digest();
}
