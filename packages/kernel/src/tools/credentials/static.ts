import { z } from "zod";
import { ApiError } from "../../errors.js";
import {
  type AuthInjection,
  type ConnectorAuth,
  CredentialMissing,
  type CredentialOwner,
  isOAuth,
  type StaticSecret,
} from "./types.js";

const nonEmpty = z.string().min(1);
const secretSchemas = {
  token: z.strictObject({ token: nonEmpty }),
  basic: z.strictObject({ username: nonEmpty, password: nonEmpty }),
};

/**
 * Validates static credential shape and ownership for the given auth method.
 * Validation errors carry only paths and English messages, never echoed values.
 */
export function validateStaticCredential(
  auth: ConnectorAuth,
  owner: CredentialOwner,
  value: unknown,
): asserts value is StaticSecret {
  const fail = (issues: { path: string; message: string }[]) =>
    new ApiError("validation_failed", "Invalid credential", issues);
  if (auth.type === "none") {
    throw fail([{ path: "", message: "Auth type none takes no credential" }]);
  }
  if (isOAuth(auth)) {
    throw fail([
      {
        path: "",
        message:
          "OAuth connectors get their tokens through the connect flow; credentials cannot be set directly",
      },
    ]);
  }
  const want = auth.ownership === "org" ? "org" : "user";
  if (owner.kind !== want) {
    throw fail([
      {
        path: "owner",
        message: `Credential owner must be ${want} for ${auth.ownership} ownership`,
      },
    ]);
  }
  const schema = staticSecretSchema(auth);
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw fail(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
}

function staticSecretSchema(
  auth: Exclude<
    ConnectorAuth,
    { type: "none" } | { type: "oauth_code" } | { type: "oauth_client" }
  >,
): z.ZodType {
  if (auth.type === "bearer" || auth.type === "api_key") return secretSchemas.token;
  if (auth.type === "basic") return secretSchemas.basic;
  const names = auth.names;
  return z.strictObject({ headers: z.record(z.string(), nonEmpty) }).superRefine((v, ctx) => {
    for (const n of names) {
      if (!(n in v.headers)) {
        ctx.addIssue({
          code: "custom",
          path: ["headers", n],
          message: "Required header is missing",
        });
      }
    }
    for (const n of Object.keys(v.headers)) {
      if (!names.includes(n)) {
        ctx.addIssue({ code: "custom", path: ["headers", n], message: "Unexpected header" });
      }
    }
  });
}

/** Builds HTTP headers / query injection from a credential value; throws CredentialMissing on missing fields. */
export function buildAuthInjection(
  connectorId: string,
  auth: ConnectorAuth,
  secret: StaticSecret,
): AuthInjection {
  if (auth.type === "none") return { headers: {} };
  if (isOAuth(auth)) {
    const token = (secret as { token?: unknown }).token;
    if (typeof token !== "string" || token === "") {
      throw new CredentialMissing(connectorId, auth.ownership);
    }
    return { headers: { Authorization: `Bearer ${token}` } };
  }
  const missing = () => new CredentialMissing(connectorId, auth.ownership);
  if (typeof secret !== "object" || secret === null) throw missing();
  const value = secret as Partial<{
    token: string;
    username: string;
    password: string;
    headers: Record<string, string>;
  }>;
  switch (auth.type) {
    case "bearer": {
      if (!value.token) throw missing();
      return { headers: { Authorization: `Bearer ${value.token}` } };
    }
    case "api_key": {
      if (!value.token) throw missing();
      return auth.in === "header"
        ? { headers: { [auth.name]: value.token } }
        : { headers: {}, query: { [auth.name]: value.token } };
    }
    case "basic": {
      if (value.username === undefined || value.password === undefined) throw missing();
      const encoded = Buffer.from(`${value.username}:${value.password}`).toString("base64");
      return { headers: { Authorization: `Basic ${encoded}` } };
    }
    case "headers": {
      const provided = new Map(Object.entries(value.headers ?? {}));
      const entries: [string, string][] = [];
      for (const name of auth.names) {
        const v = provided.get(name);
        if (v === undefined) throw missing();
        entries.push([name, v]);
      }
      return { headers: Object.fromEntries(entries) };
    }
  }
}
