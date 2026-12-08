import {
  PUSH_PROJECT_PLACEHOLDER,
  PUSH_TOKEN_PLACEHOLDER,
  type PushDeliveryEndpoint,
  pushPointer,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { prepareAuthorization, replaceJsonSlot } from "../../ctx/credential-placement.js";
import { IsolatedRpcError } from "./rpc-frame.js";

export const PUSH_BODY_BYTES = 64 * 1024;
export const PUSH_HEADER_BYTES = 8 * 1024;
const PUSH_PATH_BYTES = 2 * 1024;
const PLACEHOLDERS = [PUSH_TOKEN_PLACEHOLDER, PUSH_PROJECT_PLACEHOLDER];
const refusedHeaders =
  /^(?:authorization|www-authenticate|proxy-.+|cookie2?|set-cookie2?|host|forwarded|x-forwarded(?:-.+)?|x-real-ip|via|x-(?:http-)?method(?:-override)?|x-(?:original|rewrite)-(?:host|url)|connection|keep-alive|transfer-encoding|upgrade|te|trailer|content-length|content-encoding|expect)$/i;

const schema = z.strictObject({
  endpointId: z.string().max(40),
  origin: z.string().max(512),
  method: z.literal("POST"),
  path: z.string().max(PUSH_PATH_BYTES),
  headers: z
    .array(z.tuple([z.string().max(64), z.string().max(PUSH_HEADER_BYTES)]))
    .max(32)
    .optional(),
  body: z.json(),
});

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

interface PreparedPushTemplate {
  endpoint: PushDeliveryEndpoint;
  request(
    token: string,
    credential: string,
    project?: string,
  ): {
    url: string;
    init: RequestInit;
    reflected: string[];
  };
}

export function preparePushTemplate(
  value: unknown,
  endpoints: ReadonlyMap<string, PushDeliveryEndpoint>,
): PreparedPushTemplate {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return refuse();
  const { endpointId, origin, method, path, headers: supplied = [], body } = parsed.data;
  const endpoint = endpoints.get(endpointId);
  if (
    !endpoint ||
    endpoint.origin !== origin ||
    endpoint.method !== method ||
    endpoint.path !== path
  )
    return refuse();
  if (Buffer.byteLength(JSON.stringify(supplied)) > PUSH_HEADER_BYTES) return refuse();
  const headers = new Headers();
  for (const [name, content] of supplied) {
    if (
      refusedHeaders.test(name) ||
      headers.has(name) ||
      PLACEHOLDERS.some((marker) => name.includes(marker) || content.includes(marker))
    )
      return refuse();
    headers.set(name, content);
  }
  const contentType = headers.get("content-type");
  if (contentType !== null && contentType.trim().toLowerCase() !== "application/json")
    return refuse();
  headers.set("content-type", "application/json");
  const bodyJson = JSON.stringify(body);
  const inBody = bodyJson.split(PUSH_TOKEN_PLACEHOLDER).length - 1;
  if (
    Buffer.byteLength(bodyJson) > PUSH_BODY_BYTES ||
    bodyJson.includes(PUSH_PROJECT_PLACEHOLDER) ||
    inBody !== (endpoint.token.kind === "body-field" ? 1 : 0)
  )
    return refuse();
  const fillBody =
    endpoint.token.kind === "body-field"
      ? replaceJsonSlot(body, pushPointer(endpoint.token.pointer), PUSH_TOKEN_PLACEHOLDER)
      : undefined;
  const auth = endpoint.credential.scheme === "basic" ? "Basic" : "Bearer";
  const apply = prepareAuthorization({ headers, method }, auth);
  return {
    endpoint,
    request(token: string, credential: string, project?: string) {
      const pathPart = encodeURIComponent(token).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      if (fillBody) fillBody(token);
      else if (pathPart === "." || pathPart === "..") return refuse();
      const pathname = path
        .split("/")
        .map((part) => {
          if (part === PUSH_TOKEN_PLACEHOLDER) return pathPart;
          if (part === PUSH_PROJECT_PLACEHOLDER) {
            if (project === undefined || !/^[a-z][a-z0-9-]{0,62}$/.test(project)) return refuse();
            return project;
          }
          return part;
        })
        .join("/");
      const outgoingBody = JSON.stringify(body);
      const authenticated = apply(credential);
      const outgoingHeaders = new Headers(authenticated.headers);
      if (
        Buffer.byteLength(pathname) > PUSH_PATH_BYTES ||
        Buffer.byteLength(outgoingBody) > PUSH_BODY_BYTES ||
        Buffer.byteLength(JSON.stringify([...outgoingHeaders])) > PUSH_HEADER_BYTES
      )
        return refuse();
      return {
        url: origin + pathname,
        init: { ...authenticated, headers: outgoingHeaders, body: outgoingBody },
        reflected: [
          token,
          pathPart,
          pathPart.replace(/%[0-9A-F]{2}/g, (encoded) => encoded.toLowerCase()),
          credential,
          `${auth} ${credential}`,
        ],
      };
    },
  };
}
