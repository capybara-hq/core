import type { AdminExtension } from "../../src/lib/admin-extensions";

export function modelServiceExtension(
  name: string,
  overrides: Partial<AdminExtension> = {},
): AdminExtension {
  const sha256 = "a".repeat(64);
  return {
    name,
    version: "1.0.0",
    source: "install",
    installSource: "file",
    required: false,
    sha256,
    status: "enabled",
    desired: { version: "1.0.0", sha256, state: "enabled" },
    replicas: [],
    serving: "unknown",
    permissions: [
      { category: "provides", sensitive: false, entries: [], items: ["model-provider@2"] },
    ],
    added: [],
    addedItems: [],
    removed: [],
    reviewHash: "review",
    sensitive: false,
    warnings: [],
    provides: ["model-provider@2"],
    configurable: true,
    configValid: true,
    removable: true,
    uiDropped: [],
    ...overrides,
  };
}
