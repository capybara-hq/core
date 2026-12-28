import type { ConfigIssue } from "../../../lib/json-schema";
import { allItemSecretPaths, isObj, nodeId, within } from "./shared";
import type { ConfigNode, IssueText, ObjectNode, ScalarNode, Segment } from "./types";

/** Finds the item secret of record `path` whose item's `keyBy` is `key`. */
function findItemSecret(
  node: ConfigNode,
  value: unknown,
  path: string,
  key: string,
  segs: Segment[],
): string | null {
  if (node.kind === "object") {
    const obj = isObj(value) ? value : {};
    for (const c of node.children) {
      if (c.kind === "itemSecret") {
        if (c.path === path && obj[c.keyBy] === key) return nodeId([...segs, c.key]);
        continue;
      }
      const hit = findItemSecret(c, obj[c.key], path, key, [...segs, c.key]);
      if (hit !== null) return hit;
    }
  } else if (node.kind === "array" && Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findItemSecret(node.item, value[i], path, key, [...segs, i]);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function parseArrayIndex(s: Segment): number {
  if (typeof s === "number") return s;
  return /^\d+$/.test(s) ? Number(s) : -1;
}

/** The node an issue path lands on; null = the form itself. */
function locate(
  node: ConfigNode,
  value: unknown,
  segs: readonly Segment[],
  at: Segment[],
): { id: string; node: ConfigNode } | null {
  const [s, ...rest] = segs;
  if (s === undefined) return at.length === 0 ? null : { id: nodeId(at), node };
  switch (node.kind) {
    case "object": {
      const child =
        typeof s === "string"
          ? node.children.find((c) => c.kind !== "itemSecret" && c.key === s)
          : undefined;
      if (child === undefined) return null;
      return locate(child, isObj(value) ? value[s as string] : undefined, rest, [...at, s]);
    }
    case "array": {
      // A dotted path (no segments) carries indexes as text.
      const i = parseArrayIndex(s);
      if (node.item.kind === "object" && Array.isArray(value) && i >= 0 && i < value.length) {
        return locate(node.item, value[i], rest, [...at, i]);
      }
      return { id: nodeId(at), node };
    }
    default:
      return { id: nodeId(at), node };
  }
}

/** The value at `segs` (objects and arrays), `undefined` when the path leaves the value. */
function valueAtSegs(value: unknown, segs: readonly Segment[]): unknown {
  let at = value;
  for (const s of segs) {
    if (Array.isArray(at)) at = at[typeof s === "number" ? s : Number(s)];
    else if (isObj(at)) at = at[String(s)];
    else return undefined;
  }
  return at;
}

/** Nothing there yet: no value, an empty string, an empty list or record. */
const isEmptyValue = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  v === "" ||
  (Array.isArray(v) && v.length === 0) ||
  (isObj(v) && Object.keys(v).length === 0);

const segmentsOf = (issue: ConfigIssue): Segment[] =>
  issue.segments ?? (issue.path === "" ? [] : issue.path.split("."));

function parseLimit(message: string, re: RegExp): number | undefined {
  const m = re.exec(message);
  const n = m?.[1] === undefined ? Number.NaN : Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function minLimitIssueText(
  min: number,
  listy: boolean,
  scalarType: ScalarNode["type"] | null,
  missing: boolean,
): IssueText {
  if (listy) return min <= 1 ? { key: "addOne" } : { key: "minItems", limit: min };
  if (scalarType === "string") {
    return missing ? { key: "required" } : { key: "minLength", limit: min };
  }
  if (scalarType === "number" || scalarType === "integer") return { key: "min", limit: min };
  return { key: "invalid" };
}

function maxLimitIssueText(
  max: number,
  listy: boolean,
  scalarType: ScalarNode["type"] | null,
): IssueText {
  if (listy) return { key: "maxItems", limit: max };
  if (scalarType === "string") return { key: "maxLength", limit: max };
  if (scalarType === "number" || scalarType === "integer") return { key: "max", limit: max };
  return { key: "invalid" };
}

export function issueText(
  message: string,
  node: Pick<ConfigNode, "kind"> | null,
  missing: boolean,
): IssueText {
  const kind = node?.kind;
  const listy = kind === "array" || kind === "record";
  const scalarType = node !== null && node.kind === "scalar" ? (node as ScalarNode).type : null;
  const expected = /^expected (\w+)/.exec(message);
  if (expected !== null || /^required$/i.test(message.trim())) {
    if (expected !== null && !missing) return { key: "invalid" };
    return { key: expected?.[1] === "array" || kind === "array" ? "addOne" : "required" };
  }
  const min = parseLimit(message, /^too small \(minimum (-?[\d.]+)\)/);
  if (min !== undefined) return minLimitIssueText(min, listy, scalarType, missing);
  const max = parseLimit(message, /^too big \(maximum (-?[\d.]+)\)/);
  if (max !== undefined) return maxLimitIssueText(max, listy, scalarType);
  return { key: "invalid" };
}

/** A server issue that only says a value is missing (the pending-config notice names these). */
export function isMissingIssue(issue: ConfigIssue, value: unknown): boolean {
  if (issue.messageKey !== undefined) return false;
  if (!isEmptyValue(valueAtSegs(value, segmentsOf(issue)))) return false;
  const { key } = issueText(issue.message, null, true);
  return key === "addOne" || key === "required" || /^too small/.test(issue.message);
}

/**
 * Server issues of a saved or effective config that belong on fields: drops "missing" issues
 * (the notice and the form's own checks handle empty required fields and lists).
 */
export function nonMissingIssues(issues: readonly ConfigIssue[], value: unknown): ConfigIssue[] {
  return issues.filter((i) => !isMissingIssue(i, value));
}

/**
 * Whether `id` (or its ancestor or descendant) has been edited since the server issues arrived.
 * Editing a container clears issues on its children; editing a child clears container-level issues.
 */
export function isEditedPath(id: string, edited: ReadonlySet<string>): boolean {
  for (const e of edited) {
    if (e !== "" && (within(id, e) || within(e, id))) return true;
  }
  return false;
}

type IssueTarget = { id: string | null; node: Pick<ConfigNode, "kind"> | null };

function findItemSecretTarget(
  root: ObjectNode,
  value: unknown,
  segs: readonly Segment[],
  recordPaths: ReadonlySet<string>,
): IssueTarget | null {
  let at: IssueTarget | null = null;
  for (const p of recordPaths) {
    const ps = p.split(".");
    const key = segs[ps.length];
    if (segs.length === ps.length + 1 && ps.every((x, i) => segs[i] === x) && key !== undefined) {
      at = { id: findItemSecret(root, value, p, String(key), []), node: { kind: "itemSecret" } };
    }
  }
  return at;
}

function formatIssueMessage(
  root: ObjectNode,
  value: unknown,
  issue: ConfigIssue,
  segs: readonly Segment[],
  node: Pick<ConfigNode, "kind"> | null,
  render?: (text: IssueText) => string,
): string {
  const own = issue.messageKey !== undefined ? root.messages[issue.messageKey] : undefined;
  if (own !== undefined) return own;
  if (render === undefined) return issue.message;
  return render(issueText(issue.message, node, isEmptyValue(valueAtSegs(value, segs))));
}

/**
 * Server issues → messages per node id (`byNode`), and the ones no node takes (`form`).
 * `endpoints.0.models.1.documents` lands on that checkbox; `apiKeys.<name>` on the key input of
 * the item named `<name>`; an array-level issue on the repeater. `messageKey` picks the hint
 * message (root `x-ui.messages`, already localized in the tree).
 */
export function mapIssues(
  root: ObjectNode,
  value: unknown,
  issues: readonly ConfigIssue[],
  /** Words for an issue the schema has no message for (default: the kernel's text). */
  render?: (text: IssueText) => string,
): { byNode: Map<string, string>; form: string[] } {
  const byNode = new Map<string, string>();
  const form: string[] = [];
  const recordPaths = allItemSecretPaths(root);
  for (const issue of issues) {
    const segs = segmentsOf(issue);
    let at = findItemSecretTarget(root, value, segs, recordPaths);
    if (at === null || at.id === null) at = locate(root, value, segs, []);
    const message = formatIssueMessage(root, value, issue, segs, at?.node ?? null, render);
    const id = at?.id ?? null;
    if (id === null) form.push(issue.path === "" ? message : `${issue.path}: ${message}`);
    else if (!byNode.has(id)) byNode.set(id, message);
  }
  return { byNode, form };
}

/**
 * The label of the field a server issue names: the deepest object property its path reaches
 * (`directory.teamId` reads Team ID); the path itself when the schema has no such property.
 */
export function issueLabel(root: ObjectNode, issue: ConfigIssue): string {
  let node: ConfigNode = root;
  let label: string | null = null;
  for (const seg of segmentsOf(issue)) {
    if (node.kind !== "object") break;
    const next: ConfigNode | undefined = node.children.find((c) => c.key === String(seg));
    if (next === undefined) break;
    node = next;
    label = next.label;
  }
  return label ?? issue.path;
}
