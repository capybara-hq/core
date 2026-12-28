import type { Connector, ConnectorTemplateSpec, LocalizedName } from "@capybara-hq/plugin-sdk";
import type { StorageService } from "../../storage/storage.service.js";
import { endpointCredentialIssues } from "../../tools/endpoint.js";
import type { PermissionsMismatch } from "../catalog.service.js";
import { schemaHasPath } from "../schema-path.js";

/**
 * The object storage prefix of one import (relative to `deployment/`):
 * `directory/<itemId>/<version>/<importId>/`. Each import gets a new `importId`, so the losing one of
 * two concurrent imports of the same version never overwrites the committed version's files; reads
 * always go through the `object_prefix` stored on the version row. Build metadata's `+` is written
 * as `_` (a `+` in a key can turn into a space through URL query encoding).
 */
export const catalogObjectPrefix = (itemId: string, version: string, importId: string) =>
  `directory/${itemId}/${version.replace(/\+/g, "_")}/${importId}/`;

const PUT_CONCURRENCY = 8;

/**
 * Checks a connector template against the loaded connector `c` (problem paths start with `at`): the
 * endpoint matches its `endpointSchema` and carries no credential-like headers / query / URL user
 * info (the same rule as connector installs); every `editableEndpoint` path exists in the endpoint
 * schema.
 */
export function templateProblems(c: Connector, t: ConnectorTemplateSpec, at: string): string[] {
  const problems: string[] = [];
  const r = c.endpointSchema.safeParse(t.endpoint);
  if (!r.success) {
    for (const i of r.error.issues as { path: PropertyKey[]; message: string }[]) {
      problems.push(`${[`${at}.endpoint`, ...i.path.map(String)].join(".")}: ${i.message}`);
    }
  } else {
    for (const leak of endpointCredentialIssues(r.data)) {
      problems.push(`${at}.${leak.path}: ${leak.message}`);
    }
  }
  for (const p of t.editableEndpoint ?? []) {
    if (!schemaHasPath(c.endpointSchema, p.split("."))) {
      problems.push(
        `${at}.editableEndpoint "${p}" is not a field of the ${t.connector} connector's endpoint`,
      );
    }
  }
  return problems;
}

/** Writes the files to `deployment/<prefix><path>` ({@link PUT_CONCURRENCY} at a time). */
export async function putCatalogFiles(
  storage: StorageService,
  prefix: string,
  files: { path: string; size: number; data: Uint8Array }[],
): Promise<void> {
  const store = storage.deployment();
  const queue = [...files];
  await Promise.all(
    Array.from({ length: Math.min(PUT_CONCURRENCY, queue.length) }, async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        await store.put(`${prefix}${f.path}`, f.data, {
          contentType: "application/octet-stream",
          size: f.size,
        });
      }
    }),
  );
}

/** Compares the marketplace's permission summary with the computed keys ({@link PermissionsMismatch}). */
export function permissionsMismatch(
  declared: string[] | undefined,
  actual: string[] | undefined,
): PermissionsMismatch {
  if (declared === undefined || actual === undefined) return null;
  const want = new Set(declared);
  const have = new Set(actual);
  const missing = [...have].filter((k) => !want.has(k)).sort();
  const extra = [...want].filter((k) => !have.has(k)).sort();
  return missing.length > 0 || extra.length > 0 ? { missing, extra } : null;
}

/** The fields the list shows (the item's publisher / description / displayName). */
export interface CatalogListing {
  publisher: string;
  description: string;
  displayName: LocalizedName | null;
}

/**
 * A stored manifest with `suggestedAppearance.replacements` back in plugin.json order: `order` is
 * the version's `appearance_order` (the jsonb column does not keep key order); keys it does not
 * name follow in stored order. Anything else is returned as is.
 */
export function inAuthorOrder(manifest: unknown, order: readonly string[] | null): unknown {
  const m = manifest as { suggestedAppearance?: { replacements?: unknown } } | null;
  const r = m?.suggestedAppearance?.replacements;
  if (order === null || r === null || typeof r !== "object" || Array.isArray(r)) return manifest;
  const map = r as Record<string, unknown>;
  const keys = new Set([...order.filter((k) => Object.hasOwn(map, k)), ...Object.keys(map)]);
  return {
    ...m,
    suggestedAppearance: {
      ...m?.suggestedAppearance,
      replacements: Object.fromEntries([...keys].map((k) => [k, map[k]])),
    },
  };
}
