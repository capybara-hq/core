import type { AdminExtension, ExtensionStatus } from "../../../../../lib/admin-extensions";
import type { CatalogItem } from "../../../../../lib/catalog";
import {
  type Capability,
  capabilitiesOf,
  capabilityOfPoint,
  matchesSearch,
} from "../../../../../lib/extension-capabilities";
import { extensionLabel } from "../../../../../lib/extension-label";
import { extensionSourceIds } from "../../../../../lib/platform-extension-sources";

export type InventoryExtension = Pick<
  AdminExtension,
  | "name"
  | "displayName"
  | "icon"
  | "status"
  | "sourceItemIds"
  | "canonicalItemId"
  | "replicas"
  | "provides"
  | "permissions"
>;

type InventoryPackage = Pick<CatalogItem, "id" | "name" | "displayName">;
export type InventoryFilters = {
  q: string;
  state: ExtensionStatus | null;
  capability: string | null;
};

const blockedStates: readonly ExtensionStatus[] = [
  "failed",
  "degraded",
  "dependency",
  "conflict",
  "bootstrap_pin_moved",
  "pending_approval",
];

function statusRank(status: ExtensionStatus, reason: ExtensionStatus | null): number {
  if (blockedStates.includes(status)) return 0;
  return reason === "pending_config" ? 1 : 2;
}

/** Render a known status category, independent of raw loader errors or replica details. */
function diagnostic(extension: InventoryExtension): ExtensionStatus | null {
  return extension.status === "enabled" || extension.status === "disabled"
    ? null
    : extension.status;
}

export function extensionInventory(
  extensions: readonly InventoryExtension[],
  packages: readonly InventoryPackage[],
  locale: "en" | "zh",
) {
  const byId = new Map(packages.map((item) => [item.id, item]));
  return extensions
    .map((extension) => {
      const reason = diagnostic(extension);
      const status = extension.status;
      return {
        name: extension.name,
        label: extensionLabel(extension, locale),
        icon: extension.icon ?? null,
        status,
        diagnostic: reason,
        rank: statusRank(status, reason),
        packages: [...new Set(extensionSourceIds(extension))].map((id) => {
          const item = byId.get(id);
          return {
            id,
            name: item?.name ?? id,
            label: item === undefined ? null : extensionLabel(item, locale),
          };
        }),
        capabilities: [
          ...new Set([
            ...extension.provides.map(capabilityOfPoint),
            ...capabilitiesOf(extension.permissions).map(({ capability }) => capability),
          ]),
        ],
        runningVersions: [
          ...new Set(
            extension.replicas.flatMap((replica) => {
              const version =
                replica.servingVersion ?? (replica.state === "loaded" ? replica.version : null);
              return version === null ? [] : [version];
            }),
          ),
        ].sort(),
      };
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.label.localeCompare(b.label, locale, { sensitivity: "base" }) ||
        a.name.localeCompare(b.name, "en"),
    );
}

export type InventoryRow = ReturnType<typeof extensionInventory>[number];

export function filterExtensionInventory(
  rows: readonly InventoryRow[],
  { q, state, capability }: InventoryFilters,
  label: (capability: Capability) => string,
) {
  return rows.filter(
    (row) =>
      (state === null || state === row.status) &&
      (capability === null || row.capabilities.some((point) => point === capability)) &&
      matchesSearch(
        q,
        row.name,
        row.label,
        ...row.packages.flatMap((item) => [item.name, item.label ?? ""]),
        ...row.capabilities.flatMap((point) => [point, label(point)]),
      ),
  );
}
