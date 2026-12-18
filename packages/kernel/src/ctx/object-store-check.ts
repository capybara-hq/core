import type { ObjectStore } from "@capybara-hq/plugin-sdk";

const REQUIRED_FUNCTIONS = [
  "put",
  "get",
  "head",
  "delete",
  "deletePrefix",
  "list",
  "presignGet",
  "presignPut",
] as const;

/**
 * The provider an extension registers for `object-store@1` through `ctx.provide`, refused at
 * registration (so its setup fails) unless it is a plain `ObjectStore`. A brokered store
 * (`{ transport: "s3", execute }`) runs only on the isolated tier, where the child registers it
 * with the host; the kernel then provides an `ObjectStore` adapter through this same check.
 */
export function checkObjectStoreProvider(name: string, impl: unknown): ObjectStore {
  if (typeof impl !== "object" || impl === null) {
    throw new Error(`plugin ${name}: object-store@1 must provide an object store`);
  }
  const record = impl as Record<string, unknown>;
  if ("transport" in record || typeof record.execute === "function") {
    throw new Error(
      `plugin ${name}: provides a brokered object store, which runs only on the isolated tier; configure extensionHost.isolation (docs/development.md#isolated-extension-host)`,
    );
  }
  const missing = REQUIRED_FUNCTIONS.filter((key) => typeof record[key] !== "function");
  if (missing.length > 0) {
    throw new Error(
      `plugin ${name}: object-store@1 provider is missing ${missing.join(", ")}; it must implement ObjectStore`,
    );
  }
  return impl as ObjectStore;
}
