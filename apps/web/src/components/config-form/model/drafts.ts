import { isObj, nodeId } from "./shared";
import type {
  ArrayNode,
  ConfigNode,
  Draft,
  FromDraftOptions,
  NodeProblem,
  Obj,
  ObjectNode,
  ProblemKind,
  RecordNode,
  ScalarNode,
  SecretNode,
  Segment,
} from "./types";

let seq = 0;
/** A fresh item key. */
export const newItemKey = (): string => `item-${++seq}`;

function toText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : String(v);
}

function scalarToDraft(node: ScalarNode, v: unknown): Draft {
  if (node.type === "boolean" && node.options === undefined) {
    return { t: "bool", value: typeof v === "boolean" ? v : undefined };
  }
  if (node.options !== undefined) {
    const o = v === undefined ? undefined : node.options.find((x) => x.value === v);
    return { t: "text", text: o?.token ?? "" };
  }
  return { t: "text", text: toText(v) };
}

function objectToDraft(node: ObjectNode, v: unknown): Draft {
  const obj = isObj(v) ? v : {};
  const fields: Record<string, Draft> = {};
  for (const c of node.children) {
    if (c.kind === "itemSecret") {
      const k = obj[c.keyBy];
      fields[c.key] = {
        t: "itemSecret",
        op: "keep",
        text: "",
        origKey: typeof k === "string" && k !== "" ? k : undefined,
      };
    } else {
      fields[c.key] = toDraft(c, obj[c.key]);
    }
  }
  return { t: "object", fields };
}

function arrayToDraft(node: ArrayNode, v: unknown): Draft {
  const list = Array.isArray(v) ? v : [];
  if (node.item.kind === "scalar") return { t: "text", text: list.map(toText).join("\n") };
  return {
    t: "array",
    items: list.map((x) => ({ key: newItemKey(), draft: toDraft(node.item, x) })),
  };
}

function secretToDraft(node: SecretNode, value: unknown): Draft {
  // A secret never comes back from the kernel: a value here is one typed and not saved yet
  // (a wizard step drawn again), so it starts as that new value.
  if (typeof value === "string" || typeof value === "number") {
    return { t: "secret", op: "set", text: String(value), rows: [] };
  }
  if (isObj(value) && node.shape === "record") {
    return {
      t: "secret",
      op: "set",
      text: "",
      rows: Object.entries(value).map(([k, x]): [string, string] => [k, toText(x)]),
    };
  }
  if (value !== undefined && value !== null && node.shape === "json") {
    return { t: "secret", op: "set", text: JSON.stringify(value, null, 2), rows: [] };
  }
  return { t: "secret", op: "keep", text: "", rows: [] };
}

/** A value → the draft the inputs hold (secrets always start as "keep"). */
export function toDraft(node: ConfigNode, value: unknown): Draft {
  const v = value === undefined ? node.default : value;
  switch (node.kind) {
    case "scalar":
      return scalarToDraft(node, v);
    case "object":
      return objectToDraft(node, v);
    case "array":
      return arrayToDraft(node, v);
    case "record":
      return {
        t: "record",
        rows: Object.entries(isObj(v) ? v : {}).map(([k, x]): [string, string] => [k, toText(x)]),
      };
    case "secret":
      return secretToDraft(node, value);
    case "itemSecret":
      return { t: "itemSecret", op: "keep", text: "", origKey: undefined };
    case "json":
      return { t: "text", text: v === undefined ? "" : JSON.stringify(v, null, 2) };
  }
}

/** The draft of a new array item: prefilled from a preset's values; its secrets are new keys. */
export function newItemDraft(node: ArrayNode, values?: Record<string, unknown>): Draft {
  const draft = toDraft(node.item, values);
  if (draft.t !== "object") return draft;
  const fields: Record<string, Draft> = {};
  for (const [k, d] of Object.entries(draft.fields)) {
    fields[k] = d.t === "itemSecret" ? { ...d, origKey: undefined } : d;
  }
  return { t: "object", fields };
}

type Result = { value: unknown; problems: NodeProblem[] };

const none = (): Result => ({ value: undefined, problems: [] });

function problem(
  node: ConfigNode,
  segments: Segment[],
  kind: ProblemKind,
  limit?: number,
): NodeProblem {
  return {
    id: nodeId(segments),
    segments,
    kind,
    label: node.label,
    ...(limit !== undefined && { limit }),
  };
}

const mustHave = (node: ConfigNode) => node.required && node.default === undefined;

function missingResult(node: ConfigNode, segments: Segment[]): Result {
  return mustHave(node)
    ? { value: undefined, problems: [problem(node, segments, "required")] }
    : none();
}

function parseNumericScalar(
  node: ScalarNode,
  text: string,
  segs: Segment[],
): { value?: unknown; problem?: NodeProblem } {
  const n = Number(text.trim());
  if (text.trim() === "" || !Number.isFinite(n)) return { problem: problem(node, segs, "number") };
  if (node.type === "integer" && !Number.isInteger(n)) {
    return { problem: problem(node, segs, "integer") };
  }
  if (node.minimum !== undefined && n < node.minimum) {
    return { problem: problem(node, segs, "min", node.minimum) };
  }
  if (node.exclusiveMinimum !== undefined && n <= node.exclusiveMinimum) {
    return { problem: problem(node, segs, "gt", node.exclusiveMinimum) };
  }
  if (node.maximum !== undefined && n > node.maximum) {
    return { problem: problem(node, segs, "max", node.maximum) };
  }
  if (node.exclusiveMaximum !== undefined && n >= node.exclusiveMaximum) {
    return { problem: problem(node, segs, "lt", node.exclusiveMaximum) };
  }
  return { value: n };
}

function parseScalar(
  node: ScalarNode,
  text: string,
  segs: Segment[],
): { value?: unknown; problem?: NodeProblem } {
  if (node.options !== undefined) {
    const o = node.options.find((x) => x.token === text);
    return o ? { value: o.value } : { value: text };
  }
  if (node.type === "number" || node.type === "integer") {
    return parseNumericScalar(node, text, segs);
  }
  if (node.type === "boolean") return { value: text === "true" };
  if (node.minLength !== undefined && text.length < node.minLength) {
    return { problem: problem(node, segs, "minLength", node.minLength) };
  }
  if (node.maxLength !== undefined && text.length > node.maxLength) {
    return { problem: problem(node, segs, "maxLength", node.maxLength) };
  }
  return { value: text };
}

function countProblems(node: ArrayNode, n: number, segments: Segment[]): NodeProblem[] {
  // An optional array left empty is absent, so minItems does not apply.
  if (!node.required && n === 0) return [];
  if (node.minItems !== undefined && n < node.minItems) {
    return [problem(node, segments, "minItems", node.minItems)];
  }
  if (node.maxItems !== undefined && n > node.maxItems) {
    return [problem(node, segments, "maxItems", node.maxItems)];
  }
  return [];
}

function scalarFromDraft(node: ScalarNode, draft: Draft, segments: Segment[]): Result {
  if (draft.t === "bool") {
    if (draft.value !== undefined) return { value: draft.value, problems: [] };
    return mustHave(node) ? { value: false, problems: [] } : none();
  }
  const text = draft.t === "text" ? draft.text : "";
  if (text === "" || (node.type !== "string" && text.trim() === "")) {
    return missingResult(node, segments);
  }
  const r = parseScalar(node, text, segments);
  return r.problem ? { value: undefined, problems: [r.problem] } : { value: r.value, problems: [] };
}

function objectFromDraft(
  node: ObjectNode,
  draft: Draft,
  opts: FromDraftOptions,
  segments: Segment[],
): Result {
  const fields = draft.t === "object" ? draft.fields : {};
  const out: Obj = {};
  const problems: NodeProblem[] = [];
  for (const c of node.children) {
    if (c.kind === "itemSecret") continue;
    const r = fromDraft(c, fields[c.key] ?? toDraft(c, undefined), opts, [...segments, c.key]);
    if (r.value !== undefined) out[c.key] = r.value;
    problems.push(...r.problems);
  }
  // An optional object left entirely empty is absent (its own required fields don't apply).
  if (segments.length > 0 && !node.required && Object.keys(out).length === 0) return none();
  return { value: out, problems };
}

function scalarArrayFromDraft(
  node: ArrayNode,
  item: ScalarNode,
  draft: Draft,
  segments: Segment[],
): Result {
  const lines = (draft.t === "text" ? draft.text : "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const values: unknown[] = [];
  const problems: NodeProblem[] = [];
  for (const l of lines) {
    const r = parseScalar(item, l, segments);
    if (r.problem) problems.push({ ...r.problem, label: node.label });
    else values.push(r.value);
  }
  problems.push(...countProblems(node, values.length, segments));
  if (values.length === 0 && !node.required && problems.length === 0) return none();
  return { value: values, problems };
}

function arrayFromDraft(
  node: ArrayNode,
  draft: Draft,
  opts: FromDraftOptions,
  segments: Segment[],
): Result {
  if (node.item.kind === "scalar") return scalarArrayFromDraft(node, node.item, draft, segments);
  const items = draft.t === "array" ? draft.items : [];
  const values: unknown[] = [];
  const problems: NodeProblem[] = [];
  items.forEach((it, i) => {
    const r = fromDraft(node.item, it.draft, opts, [...segments, i]);
    values.push(r.value ?? {});
    problems.push(...r.problems);
  });
  problems.push(...countProblems(node, values.length, segments));
  if (values.length === 0 && !node.required && problems.length === 0) return none();
  return { value: values, problems };
}

function recordFromDraft(node: RecordNode, draft: Draft, segments: Segment[]): Result {
  const rows = draft.t === "record" ? draft.rows : [];
  const out: Obj = {};
  const problems: NodeProblem[] = [];
  for (const [k, text] of rows) {
    if (k.trim() === "") continue;
    const r = parseScalar(node.value, text, [...segments, k]);
    if (r.problem) problems.push({ ...r.problem, id: nodeId(segments), label: node.label });
    else out[k] = r.value;
  }
  if (Object.keys(out).length === 0 && !node.required && problems.length === 0) return none();
  return { value: out, problems };
}

function parseSecretSet(
  node: SecretNode,
  draft: Extract<Draft, { t: "secret" }>,
  segments: Segment[],
): Result | null {
  if (node.shape === "record") {
    const out: Obj = {};
    for (const [k, v] of draft.rows) if (k.trim() !== "" && v !== "") out[k] = v;
    return Object.keys(out).length > 0 ? { value: out, problems: [] } : null;
  }
  if (draft.text === "") return null;
  if (node.shape === "string") return { value: draft.text, problems: [] };
  if (node.shape === "number") {
    const n = Number(draft.text);
    return Number.isFinite(n)
      ? { value: n, problems: [] }
      : { value: undefined, problems: [problem(node, segments, "number")] };
  }
  try {
    return { value: JSON.parse(draft.text), problems: [] };
  } catch {
    return { value: undefined, problems: [problem(node, segments, "json")] };
  }
}

function secretFromDraft(
  node: SecretNode,
  draft: Draft,
  opts: FromDraftOptions,
  segments: Segment[],
): Result {
  if (draft.t !== "secret") return none();
  const isSet = opts.secretSet?.(node.fieldPath) === true;
  if (draft.op === "clear") return { value: null, problems: [] };
  if (draft.op === "set") {
    const parsed = parseSecretSet(node, draft, segments);
    if (parsed !== null) return parsed;
  }
  return isSet ? none() : missingResult(node, segments);
}

function jsonFromDraft(node: ConfigNode, draft: Draft, segments: Segment[]): Result {
  const text = draft.t === "text" ? draft.text : "";
  if (text.trim() === "") return missingResult(node, segments);
  try {
    return { value: JSON.parse(text), problems: [] };
  } catch {
    return { value: undefined, problems: [problem(node, segments, "json")] };
  }
}

/** A draft → the value to save and the client-side problems (required, type, limits). */
export function fromDraft(
  node: ConfigNode,
  draft: Draft,
  opts: FromDraftOptions = {},
  segments: Segment[] = [],
): Result {
  switch (node.kind) {
    case "scalar":
      return scalarFromDraft(node, draft, segments);
    case "object":
      return objectFromDraft(node, draft, opts, segments);
    case "array":
      return arrayFromDraft(node, draft, opts, segments);
    case "record":
      return recordFromDraft(node, draft, segments);
    case "secret":
      return secretFromDraft(node, draft, opts, segments);
    case "itemSecret":
      return none();
    case "json":
      return jsonFromDraft(node, draft, segments);
  }
}
