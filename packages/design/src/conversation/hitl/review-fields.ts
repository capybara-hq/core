import type { DesignKey } from "../../i18n";
import { fillCopy } from "../tool-copy";

type Translate = (key: DesignKey) => string;
type Field = {
  name: string;
  offset: number;
  value: string;
  children?: Field[];
  array?: boolean;
  quoted?: boolean;
};

// Validate the grammar first, then read tokens in source order. Object iteration would
// lose repeated names and round numbers. An explicit stack also handles deeply nested inputs.
function parse(text: string): Field | undefined {
  try {
    JSON.parse(text);
  } catch {
    return;
  }
  const root: Field = { name: "", offset: 0, value: "", children: [] };
  const stack = [root];
  let name = "";
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s,:{}[\]"]+/gu)) {
    const raw = token[0];
    if (raw === "}" || raw === "]") {
      stack.pop();
      continue;
    }
    const parent = stack.at(-1);
    if (!parent?.children) return;
    if (raw.startsWith('"') && /^\s*:/.test(text.slice(token.index + raw.length))) {
      name = JSON.parse(raw);
      continue;
    }
    const field: Field = {
      offset: token.index,
      name: parent.array ? String(parent.children.length + 1) : name,
      quoted: raw.startsWith('"'),
      value: raw.startsWith('"') ? JSON.parse(raw) : raw,
    };
    name = "";
    parent.children.push(field);
    if (raw === "[" || raw === "{") {
      field.array = raw === "[";
      field.children = [];
      stack.push(field);
    }
  }
  return root.children?.[0];
}

const labels = {
  command: "command",
  cmd: "command",
  argv: "arguments",
  args: "arguments",
  cwd: "cwd",
  workdir: "cwd",
  working_directory: "cwd",
  launchCwd: "launch",
  path: "path",
  file_path: "path",
  target_file: "path",
  notebook_path: "path",
  paths: "paths",
  grantRoot: "root",
  target: "target",
  destination: "destination",
  move_path: "destination",
  fileChanges: "changes",
  changes: "changes",
  edits: "changes",
  diff: "diff",
  patch: "diff",
  unified_diff: "diff",
  unifiedDiff: "diff",
  oldText: "before",
  old_string: "before",
  newText: "after",
  new_string: "after",
  new_source: "after",
  replacement: "after",
  new_content: "after",
  replace_all: "replaceAll",
  content: "content",
  text: "content",
  reason: "reason",
  description: "description",
  summary: "description",
  message: "description",
  title: "description",
  name: "name",
  tool: "tool",
  kind: "type",
  type: "type",
  permissionSuggestions: "suggestions",
  appliedSessionPermissions: "sessionPermissions",
  permissions: "permissions",
  grantedPermissions: "grant",
  additionalPermissions: "permissions",
  network: "network",
  networkApproval: "network",
  networkApprovalContext: "network",
  fileSystem: "files",
  read: "read",
  write: "write",
  enabled: "enabled",
  url: "url",
  uri: "url",
  endpoint: "url",
  host: "host",
  hostname: "host",
  protocol: "protocol",
  port: "port",
  pattern: "pattern",
  query: "query",
  locations: "locations",
  line: "line",
  input: "input",
  rawInput: "input",
  request: "request",
  note: "note",
  effect: "effect",
  rules: "rules",
  ruleContent: "rule",
  toolName: "tool",
  behavior: "behavior",
  commandActions: "actions",
  timeout: "timeout",
  flags: "flags",
  sandbox: "sandbox",
  add: "add",
  update: "edit",
  delete: "delete",
  movePath: "destination",
  targetPath: "path",
  filePath: "path",
  oldString: "before",
  newString: "after",
  diffText: "diff",
  networkAccess: "network",
  network_access: "network",
  availableDecisions: "flags",
  optionId: "flags",
  scope: "scope",
  decision: "effect",
  permission_suggestions: "suggestions",
  tool_name: "tool",
  directories: "paths",
  mode: "mode",
  missing: "missing",
  options: "flags",
  rawOptions: "flags",
} as const;

const operations = {
  "item/commandexecution/requestapproval": "run",
  execcommandapproval: "run",
  bash: "run",
  shell: "run",
  execute: "run",
  terminal: "run",
  run_command: "run",
  "item/filechange/requestapproval": "edit",
  applypatchapproval: "edit",
  edit: "edit",
  multiedit: "edit",
  fileedit: "edit",
  replace: "edit",
  notebookedit: "edit",
  write: "write",
  filewrite: "write",
  read: "read",
  notebookread: "read",
  delete: "delete",
  move: "move",
  glob: "search",
  grep: "search",
  ls: "search",
  search: "search",
  webfetch: "network",
  websearch: "network",
  fetch: "network",
  "item/permissions/requestapproval": "permissions",
  "allow this command?": "run",
  "allow this network request?": "network",
  "allow these file changes?": "edit",
  "allow these extra permissions?": "permissions",
} as const;

function lookup<T extends Record<string, string>>(map: T, key: string) {
  return Object.hasOwn(map, key) ? map[key as keyof T] : undefined;
}
function operation(tool: string) {
  return lookup(operations, tool.toLowerCase());
}

function child(f: Field | undefined, name: string) {
  return f?.children?.find((c) => c.name === name);
}

function titleKind(doc: Field | undefined, title: string) {
  const input = child(doc, "input");
  if (child(doc, "networkApproval") || child(input, "networkApprovalContext")?.children)
    return "network";
  const tool = child(doc, "tool")?.value ?? child(input, "kind")?.value;
  if (child(input, "command") || child(input, "argv") || child(doc, "command")) return "run";
  if (child(input, "fileChanges") || child(doc, "fileChanges")) return "edit";
  return (
    operation(tool ?? "") ??
    operation(title) ??
    operation(/^Allow (.+)\?$/.exec(title)?.[1] ?? "") ??
    "ask"
  );
}

const tracking = new Set([
  "itemId",
  "threadId",
  "turnId",
  "approvalId",
  "callId",
  "toolCallId",
  "conversationId",
]);
// These template effects are represented by the actual buttons, the permission
// details and the network notice. Keep any additional effect as supplied.
const effects = [
  /^(?:Approve (?:this action once|similar actions for this session)|Decline and (?:continue|stop) the turn) \(decision: \w+\)$/u,
  /^Allow network access to .* for this (?:turn|entire session) \(decision: \w+; pending requests to the same target may be approved together\)$/u,
  /^Allow .* (?:once with the exact captured input|and apply appliedSessionPermissions for this session)$/u,
  /^(?:Allow this action once|Allow similar actions for this session|Deny this action|Cancel this action) \(ACP optionId: .*\)$/u,
  /^Grant grantedPermissions for this entire (?:turn|session) \(scope: (?:turn|session)\)$/u,
  /^(?:Deny this tool request|Deny extra permissions \(grant empty permissions\))$/u,
];
const decisions = new Set([
  "accept",
  "approved",
  "acceptForSession",
  "approved_for_session",
  "decline",
  "denied",
  "abort",
  "cancel",
]);
const networkNote =
  "Port is not provided by the network approval context; pending requests to the same target may be approved together.";

const permissions = {
  addRules: "addRules",
  replaceRules: "replaceRules",
  removeRules: "removeRules",
  setMode: "setMode",
  addDirectories: "addDirectories",
  removeDirectories: "removeDirectories",
  userSettings: "userSettings",
  projectSettings: "projectSettings",
  localSettings: "localSettings",
  session: "session",
  allow: "allow",
  deny: "deny",
  ask: "ask",
} as const;

function permissionMetadata(field: Field, t: Translate, translated: Map<Field, string>) {
  for (const change of field.children ?? []) {
    for (const entry of change.children ?? []) {
      if (!["type", "destination", "behavior"].includes(entry.name)) continue;
      const key = lookup(permissions, entry.value);
      if (key) translated.set(entry, t(`local.permission.${key}`));
    }
  }
}

function optionMetadata(field: Field, hidden: Set<Field>) {
  for (const option of field.children ?? []) {
    for (const detail of option.children ?? []) {
      const identity = ["id", "decision", "scope", "optionId", "kind"].includes(detail.name);
      if (identity && !detail.children) hidden.add(detail);
      if (detail.name === "effect" && effects.some((pattern) => pattern.test(detail.value)))
        hidden.add(detail);
    }
  }
}

function inputMetadata(input: Field | undefined, network: Field | undefined, hidden: Set<Field>) {
  for (const f of input?.children ?? []) {
    if (tracking.has(f.name) && !f.children) hidden.add(f);
    if (f.name === "availableDecisions" && f.array) {
      for (const d of f.children ?? []) if (decisions.has(d.value)) hidden.add(d);
      if (f.children?.every((d) => hidden.has(d))) hidden.add(f);
    }
    if (
      network &&
      f.name === "networkApprovalContext" &&
      f.children?.every(
        (c) =>
          (c.name === "host" || c.name === "protocol") &&
          c.value === child(network, c.name)?.value &&
          !c.children,
      )
    )
      hidden.add(f);
  }
}

// The adapter repeats these facts in the localized title, omission notice and buttons.
// Only remove recognized protocol fields at their original locations.
function metadata(doc: Field, t: Translate) {
  const hidden = new Set<Field>();
  const translated = new Map<Field, string>();
  const input = child(doc, "input");
  const network = child(doc, "networkApproval");
  for (const field of doc.children ?? []) {
    const { name, value } = field;
    if (name === "tool" && (operation(value) || value === "acp_tool")) hidden.add(field);
    if (name === "missing" && field.array && field.children?.every((c) => c.quoted))
      hidden.add(field);
    if (name === "permissionSuggestions" || name === "appliedSessionPermissions")
      permissionMetadata(field, t, translated);
    if (name === "options" || name === "rawOptions") optionMetadata(field, hidden);
  }
  inputMetadata(input, network, hidden);
  const note = child(network, "note");
  if (note?.value === networkNote) translated.set(note, t("local.batch"));
  const launch = child(child(doc, "launchCwd"), "note");
  if (launch?.value === "Launch working directory (not the execution working directory)")
    hidden.add(launch);
  return { hidden, translated };
}

export type ReviewRow = { offset: number; label: string; value: string; depth: number };

const bodyFields = new Set(["command", "path", "diff", "content"]);

function literalValue(field: Field) {
  const { name, value } = field;
  if (!field.quoted || (value && bodyFields.has(lookup(labels, name) ?? ""))) return value;
  if (!value.trim() || /^(?:true|false|null|-?\d+(?:\.\d+)?)$/u.test(value)) return `"${value}"`;
  return value;
}

function fieldValue(field: Field, t: Translate) {
  const { name, value, children } = field;
  if (children?.length) return "";
  if (children) return t(field.array ? "local.emptyList" : "local.emptyObject");
  if (!field.quoted && value === "null" && name === "port") return t("local.noPort");
  if (name === "kind" || name === "type") {
    const op = operation(value);
    if (op) return t(`local.field.${op}`);
    if (value === "diff" || value === "content" || value === "text")
      return t(value === "diff" ? "local.field.diff" : "local.field.content");
    if (value === "add" || value === "update")
      return t(value === "add" ? "local.field.add" : "local.field.edit");
  }
  return literalValue(field);
}

function labelOf(field: Field, parent: Field, t: Translate) {
  if (parent.array) return `#${field.name}`;
  if (parent.name === "fileChanges" || parent.name === "changes") return field.name || '""';
  const label = lookup(labels, field.name);
  return label
    ? t(`local.field.${label}`)
    : fillCopy(t("local.other"), { name: field.name || '""' });
}

// Only compare the explicit working directory with the bound project on this
// computer. A matching basename, a launch directory or a nested path proves nothing.
function mainField(doc: Field, hidden: Set<Field>, projectPath?: string) {
  const input = child(doc, "input");
  const request = child(doc, "request");
  const subjects: Field[] = [];
  for (const source of [doc, input, child(input, "rawInput"), request]) {
    for (const field of source?.children ?? []) {
      if (!field.quoted) continue;
      const name = lookup(labels, field.name);
      if (name === "cwd" && projectPath && field.value === projectPath) hidden.add(field);
      if (name && bodyFields.has(name)) subjects.push(field);
    }
  }
  if (request?.children?.length && request.children.every((f) => hidden.has(f)))
    hidden.add(request);
  return subjects.length === 1 ? subjects[0] : undefined;
}

function rowsOf(doc: Field, t: Translate, projectPath?: string) {
  const { hidden, translated } = metadata(doc, t);
  const main = mainField(doc, hidden, projectPath);
  const rows: ReviewRow[] = [];
  const stack = [{ field: doc, parent: doc, depth: 0 }];
  while (stack.length) {
    const next = stack.pop();
    if (!next || hidden.has(next.field)) continue;
    const { field, parent, depth } = next;
    const { children, offset } = field;
    const wrapper = field === doc || isWrapper(doc, field, parent);
    if (!wrapper) {
      rows.push({
        label: field === main ? "" : labelOf(field, parent, t),
        value: translated.get(field) ?? fieldValue(field, t),
        offset,
        depth,
      });
    }
    const level = wrapper ? depth : Math.min(depth + 1, 4);
    for (const nested of children?.toReversed() ?? []) {
      stack.push({ field: nested, parent: field, depth: level });
    }
  }
  return rows;
}

function isWrapper(doc: Field, field: Field, parent: Field) {
  if (!field.children) return false;
  if (parent === doc && (field.name === "options" || field.name === "rawOptions")) return true;
  if (parent.array && (parent === child(doc, "options") || parent === child(doc, "rawOptions")))
    return true;
  return (
    !!field.children.length &&
    ((parent === doc && field.name === "input") ||
      (parent === child(doc, "input") && field.name === "rawInput"))
  );
}

export function reviewFields(
  text: string,
  title: string,
  agent: string,
  t: Translate,
  projectPath?: string,
) {
  const doc = parse(text);
  const kind = titleKind(doc, title);
  const rows = doc ? rowsOf(doc, t, projectPath) : undefined;
  if (doc && !doc.children?.length)
    rows?.push({ offset: 0, label: "", value: fieldValue(doc, t), depth: 0 });
  const network =
    child(doc, "networkApproval") ?? child(child(doc, "input"), "networkApprovalContext");
  if (network?.children && !child(network, "port"))
    rows?.push({ offset: -1, label: t("local.field.port"), value: t("local.noPort"), depth: 1 });
  return {
    title: fillCopy(t(`local.title.${kind}`), { agent }),
    rows,
  };
}
