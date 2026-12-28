import { type AgentTemplate, parseAgentTemplate } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";

/**
 * A connector's URL as a template may record it (ruling P4-11): userinfo, query and fragment
 * removed (they may carry credentials). Null when it is no absolute http(s) URL.
 */
export function sanitizeEndpoint(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  const out = u.toString();
  return out.length <= 2048 ? out : null;
}

/** The URL a hand-configured connector's endpoint names: MCP `url`, OpenAPI `specUrl` / `baseUrl`. */
export function endpointUrl(endpoint: unknown): string | null {
  if (endpoint === null || typeof endpoint !== "object" || Array.isArray(endpoint)) return null;
  const e = endpoint as Record<string, unknown>;
  for (const k of ["url", "specUrl", "baseUrl"]) {
    if (typeof e[k] === "string") return sanitizeEndpoint(e[k]);
  }
  return null;
}

/**
 * Validates a template definition the way an `agents/<name>.md` file is (the SDK parser, so the
 * two never drift): the definition minus `instructions` as the frontmatter (JSON is YAML), then
 * the instructions as the body. Problems -> 400 `validation_failed` naming each.
 */
export function parseTemplateDefinition(definition: Record<string, unknown>): AgentTemplate {
  const { instructions, ...front } = definition;
  if (typeof instructions !== "string") {
    throw new ApiError("validation_failed", "Invalid agent template: instructions is required", [
      { path: "definition.instructions", message: "instructions must be a string" },
    ]);
  }
  const parsed = parseAgentTemplate(`---\n${JSON.stringify(front)}\n---\n${instructions}`);
  if ("errors" in parsed) {
    throw new ApiError(
      "validation_failed",
      `Invalid agent template: ${parsed.errors[0] ?? "unknown problem"}`,
      parsed.errors.map((message) => ({ path: "definition", message })),
    );
  }
  return parsed.template;
}

/**
 * Ruling P4-11 on an edit: a `connectors[].needs.endpoint` that carries userinfo, a query or a
 * fragment, or is no http(s) URL of at most 2048 characters, is refused with 400
 * `validation_failed` naming the field and what it carries (an edit is never stripped silently).
 * One that differs only by normalization (a trailing slash, the host's case) is accepted:
 * returns the template with each such endpoint in its canonical {@link sanitizeEndpoint} form.
 */
export function canonicalEndpoints(template: AgentTemplate): AgentTemplate {
  const details: { path: string; message: string }[] = [];
  const connectors = (template.connectors ?? []).map((c, i) => {
    if (!("needs" in c)) return c;
    const raw = c.needs.endpoint;
    const clean = sanitizeEndpoint(raw);
    const path = `definition.connectors.${i}.needs.endpoint`;
    if (clean === null) {
      details.push({ path, message: "must be an http(s) URL of at most 2048 characters" });
      return c;
    }
    const u = new URL(raw);
    const carries = [
      ...(u.username !== "" || u.password !== "" ? ["userinfo"] : []),
      ...(u.search !== "" ? ["a query"] : []),
      ...(u.hash !== "" ? ["a fragment"] : []),
    ];
    if (carries.length > 0) {
      details.push({
        path,
        message: `must not carry ${carries.join(", ")} (they may hold credentials); use ${clean}`,
      });
      return c;
    }
    return clean === raw ? c : { ...c, needs: { ...c.needs, endpoint: clean } };
  });
  if (details.length > 0) {
    throw new ApiError(
      "validation_failed",
      "A connector endpoint in an agent template must be a plain http(s) URL (no userinfo, query or fragment)",
      details,
    );
  }
  return template.connectors === undefined ? template : { ...template, connectors };
}
