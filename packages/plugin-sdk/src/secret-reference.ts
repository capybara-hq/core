import type { PermissionPurpose } from "./permissions.js";

declare const secretReference: unique symbol;

/** A one-use reference bound to the current isolated invocation and its scope. */
export type SecretReference = string & { readonly [secretReference]: true };

/** A reviewed destination and credential use. The destination is a canonical HTTPS origin. */
export interface SecretReferenceUse {
  origin: string;
  use: "bearer";
}

/** Allows one named org secret to authenticate to one destination. */
export interface SecretReferenceDeclaration extends SecretReferenceUse {
  name: string;
  purpose: PermissionPurpose;
}

/** Allows plaintext access to one named secret in the current verified org. */
export interface SecretRawReadDeclaration {
  name: string;
  scope: "org";
  purpose: PermissionPurpose;
}

/** Scoped secret names are exact key names, never prefixes or patterns. */
export const SCOPED_SECRET_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** A revision may declare at most this many entries for each scoped secret capability. */
export const SCOPED_SECRET_DECLARATIONS_MAX = 64;

/** Tests the serialized origin itself, so the reviewed key and broker identity agree exactly. */
export function isCanonicalSecretOrigin(value: string): boolean {
  if (value.length > 256 || value.includes("*")) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}
