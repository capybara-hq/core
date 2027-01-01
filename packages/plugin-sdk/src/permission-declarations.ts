import type { ExtensionPointRef } from "./extension-point.js";
import { permissionKeys } from "./permission-catalog.js";
import {
  type ExtensionPermissions,
  PERMISSION_PURPOSE_MAX_CHARS,
  type PeopleField,
  type PermissionPurpose,
} from "./permissions/types.js";

/** A purpose on one declaration or on an explicit, finite list of declarations. */
export type PermissionDeclaration<T> =
  | T
  | { value: T; purpose: PermissionPurpose }
  | { covers: T[]; purpose: PermissionPurpose };

type WithPurpose<T> = T & { purpose?: PermissionPurpose };
/** A declared capability flag with optional inline purpose text. */
export type PermissionFlagDeclaration = boolean | { purpose: PermissionPurpose };

/** Author-facing inline declarations. The SDK normalizes these before running extension code. */
export interface ExtensionPermissionDeclarations
  extends Omit<
      ExtensionPermissions,
      | keyof DeclaredLists
      | keyof DeclaredFlags
      | "ui"
      | "deviceAccess"
      | "triggers"
      | "dialIn"
      | "agents"
      | "people"
      | "conversations"
    >,
    DeclaredLists,
    DeclaredFlags {
  ui?: {
    views?: PermissionDeclaration<string>[];
    embeds?: PermissionDeclaration<string>[];
    components?: PermissionDeclaration<string>[];
    queries?: PermissionDeclaration<string>[];
    actions?: PermissionDeclaration<string>[];
  };
  deviceAccess?: {
    services: PermissionDeclaration<string>[];
    hostServices?: PermissionDeclaration<string>[];
    loopbackPorts?: PermissionFlagDeclaration;
    siteAccess?: PermissionFlagDeclaration;
  };
  triggers?: { emit: PermissionDeclaration<string>[] };
  dialIn?: WithPurpose<{ protocol: string }>;
  agents?: WithPurpose<{ read: true }>;
  people?: WithPurpose<{ read: true; fields?: PermissionDeclaration<PeopleField>[] }>;
  conversations?: WithPurpose<{ subjects: true }>;
}

interface DeclaredLists {
  tools?: PermissionDeclaration<string>[];
  silentTools?: PermissionDeclaration<string>[];
  hooks?: PermissionDeclaration<NonNullable<ExtensionPermissions["hooks"]>[number]>[];
  policyHooks?: PermissionDeclaration<NonNullable<ExtensionPermissions["policyHooks"]>[number]>[];
  network?: PermissionDeclaration<string>[];
  setupChecks?: PermissionDeclaration<string>[];
  http?: PermissionDeclaration<WithPurpose<NonNullable<ExtensionPermissions["http"]>[number]>>[];
  models?: PermissionDeclaration<NonNullable<ExtensionPermissions["models"]>[number]>[];
}

interface DeclaredFlags {
  secrets?: PermissionFlagDeclaration;
  storage?: PermissionFlagDeclaration;
  client?: PermissionFlagDeclaration;
  inbox?: PermissionFlagDeclaration;
  kv?: PermissionFlagDeclaration;
  lock?: PermissionFlagDeclaration;
  bus?: PermissionFlagDeclaration;
  queue?: PermissionFlagDeclaration;
  outbox?: PermissionFlagDeclaration;
  personalCredentials?: PermissionFlagDeclaration;
}

export type ExtensionPointDeclarations = PermissionDeclaration<ExtensionPointRef>[];

/** Read point names from a validated inline declaration list. */
export function extensionPointRefs(
  declarations: readonly PermissionDeclaration<string>[],
): string[] {
  return declarations.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    return "covers" in entry ? entry.covers : [entry.value];
  });
}

type UnknownRecord = Record<string, unknown>;
export const isPermissionRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Both languages must contain text. Retain the exact strings for revision review. */
export function validPermissionPurpose(value: unknown): value is PermissionPurpose {
  return (
    isPermissionRecord(value) &&
    Object.keys(value).every((key) => key === "zh" || key === "en") &&
    [value.zh, value.en].every(
      (text) =>
        typeof text === "string" &&
        Boolean(text.trim()) &&
        text.length <= PERMISSION_PURPOSE_MAX_CHARS,
    )
  );
}

type Capture = (value: unknown, purpose: PermissionPurpose) => void;

/** Expand an inline list and report malformed authoring rows. Legacy bare values are accepted. */
export function expandPermissionList(
  value: unknown,
  label: string,
  errors: string[],
  capture?: Capture,
): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((row: unknown) => {
    if (!isPermissionRecord(row) || (!Object.hasOwn(row, "value") && !Object.hasOwn(row, "covers")))
      return [row];
    const hasValue = Object.hasOwn(row, "value");
    const hasCovers = Object.hasOwn(row, "covers");
    const members = hasValue ? [row.value] : row.covers;
    if (
      hasValue === hasCovers ||
      !Array.isArray(members) ||
      members.length === 0 ||
      Object.keys(row).some((key) => key !== "value" && key !== "covers" && key !== "purpose") ||
      !validPermissionPurpose(row.purpose)
    ) {
      errors.push(
        `${label}: an inline purpose needs value or nonempty covers, plus nonempty zh/en text`,
      );
      return [];
    }
    const purpose = row.purpose;
    for (const member of members) {
      if (
        isPermissionRecord(member) &&
        (Object.hasOwn(member, "value") ||
          Object.hasOwn(member, "covers") ||
          (Object.hasOwn(member, "purpose") && typeof member.purpose !== "string"))
      ) {
        errors.push(`${label}: covered declarations cannot carry a second purpose`);
      } else capture?.(member, purpose);
    }
    return members;
  });
}

const LIST_PATHS = [
  ["http"],
  ["tools"],
  ["silentTools"],
  ["hooks"],
  ["policyHooks"],
  ["models"],
  ["network"],
  ["setupChecks"],
  ["ui", "views"],
  ["ui", "embeds"],
  ["ui", "components"],
  ["ui", "queries"],
  ["ui", "actions"],
  ["deviceAccess", "services"],
  ["deviceAccess", "hostServices"],
  ["triggers", "emit"],
  ["people", "fields"],
] as const;
const FLAG_PATHS = [
  ["secrets"],
  ["storage"],
  ["client"],
  ["inbox"],
  ["kv"],
  ["lock"],
  ["bus"],
  ["queue"],
  ["outbox"],
  ["personalCredentials"],
  ["deviceAccess", "loopbackPorts"],
  ["deviceAccess", "siteAccess"],
] as const;
const OBJECT_PATHS = [["dialIn"], ["agents"], ["people"], ["conversations"]] as const;

function normalizeListDeclaration(
  field: string,
  value: unknown,
  label: string,
  errors: string[],
  capture: Capture,
): unknown {
  if (
    field === "silentTools" &&
    Array.isArray(value) &&
    value.some(
      (row: unknown) =>
        !isPermissionRecord(row) || (!Object.hasOwn(row, "value") && !Object.hasOwn(row, "covers")),
    )
  ) {
    errors.push(`${label} entries need value or covers with nonempty zh/en purpose text`);
  }
  const expanded = expandPermissionList(value, label, errors, (member, purpose) =>
    capture([member], purpose),
  );
  if (field !== "http" || !Array.isArray(expanded)) return expanded;
  return expanded.map((row: unknown) => {
    if (!isPermissionRecord(row) || !Object.hasOwn(row, "purpose")) return row;
    const { purpose, ...route } = row;
    if (!validPermissionPurpose(purpose)) {
      errors.push(`${label} needs nonempty zh/en purpose text`);
    } else capture([route], purpose);
    return route;
  });
}

function normalizeFlagOrObjectDeclaration(
  form: "flag" | "object",
  field: string,
  target: UnknownRecord,
  name: string,
  value: unknown,
  label: string,
  errors: string[],
  capture: Capture,
): void {
  if (!isPermissionRecord(value)) return;
  if (form !== "flag" && !Object.hasOwn(value, "purpose")) return;
  const { purpose, ...rest } = value;
  if (!validPermissionPurpose(purpose) || (form === "flag" && Object.keys(rest).length > 0)) {
    errors.push(`${label} needs an inline purpose with nonempty zh/en text`);
    return;
  }
  target[name] = form === "flag" ? true : rest;
  capture(field === "people" ? { read: rest.read } : target[name], purpose);
}

/** Normalize authoring forms without changing the runtime declaration types. */
export function normalizePermissionDeclarations(input: unknown): {
  permissions: unknown;
  errors: string[];
  annotated: boolean;
  purposes: () => Map<string, PermissionPurpose>;
} {
  const errors: string[] = [];
  const annotations: {
    field: string;
    fieldMember?: string;
    value: unknown;
    purpose: PermissionPurpose;
  }[] = [];
  const purposes = () => {
    const out = new Map<string, PermissionPurpose>();
    for (const { field, fieldMember, value, purpose } of annotations) {
      const keys = permissionKeys({
        permissions: { [field]: fieldMember === undefined ? value : { [fieldMember]: value } },
      });
      for (const key of keys) out.set(key, purpose);
    }
    return out;
  };
  if (!isPermissionRecord(input)) return { permissions: input, errors, annotated: false, purposes };
  const permissions = { ...input };
  for (const field of ["ui", "deviceAccess", "triggers", "people"]) {
    const value = permissions[field];
    if (isPermissionRecord(value)) permissions[field] = { ...value };
  }
  for (const [paths, form] of [
    [LIST_PATHS, "list"],
    [FLAG_PATHS, "flag"],
    [OBJECT_PATHS, "object"],
  ] as const) {
    for (const path of paths) {
      const [field, fieldMember] = path;
      const target = fieldMember === undefined ? permissions : permissions[field];
      if (!isPermissionRecord(target)) continue;
      const name = fieldMember ?? field;
      const value = target[name];
      const label = `permissions.${path.join(".")}`;
      const capture: Capture = (v, purpose) =>
        annotations.push({
          field,
          ...(fieldMember !== undefined && { fieldMember }),
          value: v,
          purpose,
        });
      if (form === "list") {
        if (value === undefined) continue;
        target[name] = normalizeListDeclaration(field, value, label, errors, capture);
      } else {
        normalizeFlagOrObjectDeclaration(form, field, target, name, value, label, errors, capture);
      }
    }
  }
  return { permissions, errors, annotated: annotations.length > 0, purposes };
}
