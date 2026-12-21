import type { core, z } from "zod";
import { configFields } from "../config/fields.js";

/** 校验失败的单条原因：只含路径与按 issue 类型生成的说明，不回显字段值。 */
export interface ConfigIssue {
  /** The path joined with dots (`""` = the root); ambiguous when a key contains a dot. */
  path: string;
  /** The zod path unjoined (record keys such as endpoint names may contain dots). */
  segments: (string | number)[];
  message: string;
  /**
   * A custom issue whose `params.ui` names a key of the schema's root `x-ui.messages`: the form
   * shows that localized message (spec §4.4). Never zod's own custom text.
   */
  messageKey?: string;
}

/** Check before schema parsing, which may strip unknown keys or apply public defaults. */
export function extensionFileIssues(
  files: readonly string[],
  plugin: string,
  fields: readonly { path: string; secret: boolean }[],
): ConfigIssue[] {
  const prefix = plugin + ".";
  const issues: ConfigIssue[] = [];
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const path = file.slice(prefix.length);
    if (fields.some((field) => field.secret && field.path === path)) continue;
    issues.push({
      path,
      segments: path.split("."),
      message: `extensionConfig.${file} is supplied from a file but is not a secret field. Set it in configuration instead.`,
    });
  }
  return issues;
}

/** 由 issue 类型与结构字段生成说明；不用 zod 的 message（自定义消息可能拼入输入值）。 */
function issueMessage(i: core.$ZodIssue): string {
  switch (i.code) {
    case "invalid_type":
      return `expected ${i.expected}`;
    case "too_small":
      return `too small (minimum ${String(i.minimum)})`;
    case "too_big":
      return `too big (maximum ${String(i.maximum)})`;
    case "invalid_format":
      return `invalid ${i.format}`;
    case "not_multiple_of":
      return `not a multiple of ${String(i.divisor)}`;
    case "unrecognized_keys":
      return "unrecognized keys";
    case "invalid_union":
      return "no union member matched";
    case "invalid_key":
      return "invalid key";
    case "invalid_element":
      return "invalid element";
    default:
      return "invalid value";
  }
}

/** The `params.ui` of a custom issue when it names one of `messages` (own keys only). */
function messageKeyOf(i: core.$ZodIssue, messages?: Record<string, unknown>): string | undefined {
  if (i.code !== "custom" || messages === undefined) return undefined;
  const key = (i.params as { ui?: unknown } | undefined)?.ui;
  return typeof key === "string" && Object.hasOwn(messages, key) ? key : undefined;
}

/**
 * The issues of a failed config parse. `messages` is the root `x-ui.messages` of the schema's
 * form JSON Schema (`configMessages`): custom issues naming one of its keys get `messageKey`.
 */
export function toIssues(
  error: Pick<z.ZodError, "issues">,
  messages?: Record<string, unknown>,
): ConfigIssue[] {
  return error.issues.map((i) => {
    const segments = i.path.map((s) => (typeof s === "number" ? s : String(s)));
    const messageKey = messageKeyOf(i, messages);
    return {
      path: segments.join("."),
      segments,
      message: issueMessage(i),
      ...(messageKey !== undefined && { messageKey }),
    };
  });
}

/** The value at a path's segments; undefined when any step is missing. */
function valueAt(value: unknown, segments: readonly PropertyKey[]): unknown {
  let cur: unknown = value;
  for (const s of segments) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[s];
  }
  return cur;
}

/** The issue path and a touched path are the same field, or one lies inside the other. */
const related = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

const WRAPPERS = new Set(["optional", "default", "prefault", "nullable", "readonly", "catch"]);

/**
 * The root is an object under wrappers only (no pipe, no transform): its issue paths are paths of
 * the input, so "nothing at this path in the input" means the value is missing. A refinement on the
 * object adds no wrapper (zod 4 checks live on the object).
 */
function plainObjectRoot(schema: core.$ZodType): boolean {
  let node = schema;
  for (let depth = 0; depth < 16 && WRAPPERS.has(node._zod.def.type); depth++) {
    node = (node._zod.def as unknown as { innerType: core.$ZodType }).innerType;
  }
  return node._zod.def.type === "object";
}

/** Every declared input path: the leaf fields and the objects above them. */
function declaredPaths(schema: core.$ZodType): Set<string> {
  const out = new Set<string>();
  for (const f of configFields(schema)) {
    const parts = f.path.split(".");
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("."));
  }
  return out;
}

/** The joined paths of a parse's issues (`""` for the root). */
export function issuePaths(issues: readonly core.$ZodIssue[]): Set<string> {
  return new Set(issues.map((i) => i.path.map(String).join(".")));
}

/**
 * A save of some fields (one capability section) leaves the rest as they are: the issues it may
 * leave behind are the ones that only say a declared field is missing (`invalid_type` with nothing
 * at that input path) on a path the save did not touch and that `already` failed before the save
 * (`issuePaths` of the parse of the config as it was). So a save never makes a config that parsed
 * unparseable, and a sent value that is invalid, a cleared required value, a root issue and an
 * issue on a value present always count. A root with a pipe or a transform filters nothing (its
 * issue paths may be output paths). The issues returned are the save's errors.
 */
export function withoutUntouchedMissing(
  schema: core.$ZodType,
  issues: readonly core.$ZodIssue[],
  value: unknown,
  touched: readonly string[],
  already: ReadonlySet<string>,
): core.$ZodIssue[] {
  if (!plainObjectRoot(schema)) return [...issues];
  const declared = declaredPaths(schema);
  return issues.filter((i) => {
    const path = i.path.map(String).join(".");
    const missing =
      i.code === "invalid_type" &&
      path !== "" &&
      declared.has(path) &&
      valueAt(value, i.path) === undefined;
    return !(missing && already.has(path) && !touched.some((p) => related(path, p)));
  });
}
