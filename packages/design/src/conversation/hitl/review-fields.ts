import type { DesignKey } from "../../i18n";
import { fillCopy } from "../tool-copy";
import type { ApprovalBlockProps } from "./approval-types";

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
function parse(text: string) {
  try {
    JSON.parse(text);
  } catch {
    return;
  }
  const root: Field = { name: "", offset: 0, value: "", children: [] };
  const fields: Field[] = [];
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
    fields.push(field);
    if (raw === "[" || raw === "{") {
      field.array = raw === "[";
      field.children = [];
      stack.push(field);
    }
  }
  return { doc: fields[0], fields };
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

function unique(field: Field | undefined, name: string) {
  const matches = field?.children?.filter((f) => f.name === name);
  return matches?.length === 1 ? matches[0] : undefined;
}

function object(field: Field | undefined) {
  return field?.children && !field.array ? field : undefined;
}

function networkOf(doc: Field | undefined) {
  return (
    object(unique(doc, "networkApproval")) ??
    object(unique(unique(doc, "input"), "networkApprovalContext"))
  );
}

function titleKind(doc: Field | undefined, title: string) {
  const input = child(doc, "input");
  if (networkOf(doc)) return "network";
  if (child(input, "command") || child(input, "argv") || child(doc, "command")) return "run";
  if (child(input, "fileChanges") || child(doc, "fileChanges")) return "edit";
  const tool = unique(doc, "tool")?.value ?? child(input, "kind")?.value;
  return (
    operation(tool ?? "") ??
    operation(title) ??
    operation(/^Allow (.+)\?$/.exec(title)?.[1] ?? "") ??
    "ask"
  );
}

// Codex app-server v2 approval params. Only command execution has a
// separate callback ID. The registered driver determines the namespace.
const codexMethods = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);
const tracking = new Set(["itemId", "threadId", "turnId"]);
const networkNote =
  "Port is not provided by the network approval context; pending requests to the same target may be approved together.";

type Action = NonNullable<ApprovalBlockProps["actions"]>[number];

// A session label cannot describe a persistent or ambiguous destination. Inspect
// the ordered fields, including repeated keys, before choosing any buttons.
function sessionOnly(fields: Field[]) {
  return fields.every((field) => {
    if (field.name !== "appliedSessionPermissions") return true;
    return (
      field.array &&
      field.children?.every((change) => unique(change, "destination")?.value === "session")
    );
  });
}

function matchesNetworkEffect(doc: Field, scope: string, effect: string) {
  const network = object(unique(doc, "networkApproval"));
  const host = unique(network, "host");
  const protocol = unique(network, "protocol");
  const port = unique(network, "port");
  if (
    !host?.quoted ||
    !protocol?.quoted ||
    port?.quoted ||
    port?.value !== "null" ||
    unique(network, "note")?.value !== networkNote
  )
    return false;
  const target = `host ${host.value} (protocol: ${protocol.value}, port not provided)`;
  if (scope !== "turn" && scope !== "session") return false;
  const duration = scope === "turn" ? "turn" : "entire session";
  const decision = scope === "turn" ? "accept" : "acceptForSession";
  return (
    effect ===
    `Allow network access to ${target} for this ${duration} (decision: ${decision}; pending requests to the same target may be approved together)`
  );
}

function matchesEffect(doc: Field, action: Action, effect: string) {
  const tool = unique(doc, "tool");
  if (action.kind === "reject") return action.deny && effect === "Deny this tool request";
  if (networkOf(doc)) return matchesNetworkEffect(doc, action.kind, effect);
  if (action.kind === "once") {
    return (
      effect === "Approve this action once (decision: accept)" ||
      effect === "Approve this action once (decision: approved)" ||
      (tool?.quoted && effect === `Allow ${tool.value} once with the exact captured input`)
    );
  }
  if (action.kind === "session") {
    return (
      effect === "Approve similar actions for this session (decision: acceptForSession)" ||
      effect === "Approve similar actions for this session (decision: approved_for_session)" ||
      (tool?.quoted &&
        unique(doc, "appliedSessionPermissions")?.array &&
        effect === `Allow ${tool.value} and apply appliedSessionPermissions for this session`)
    );
  }
  return false;
}

// The adapter's normalized options carry the same ID as the offered button.
// Raw ACP options do not guarantee that mapping. Keep them and all ambiguous entries.
function representedOption(doc: Field, option: Field, actions: readonly Action[]) {
  const id = unique(option, "id");
  const matches = actions.filter((a) => a.id === id?.value);
  const action = matches[0];
  if (!id?.quoted || matches.length !== 1 || !action || action.kind === "other") return false;
  const values = new Map<string, string>([["id", action.id]]);
  if (action.kind === "reject") {
    values.set("decision", action.deny ? "deny" : "cancel");
  } else {
    values.set("decision", action.kind === "session" ? "allow-session" : "allow");
    values.set("scope", action.kind);
  }
  return option.children?.every((f) => {
    if (!f.quoted || unique(option, f.name) !== f) return false;
    return f.name === "effect"
      ? matchesEffect(doc, action, f.value)
      : values.get(f.name) === f.value;
  });
}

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

function sameMissing(field: Field, missing: readonly string[] | undefined) {
  return (
    field.array &&
    field.children?.length === missing?.length &&
    field.children?.every((f, i) => f.quoted && f.value === missing?.[i])
  );
}

function protocolMetadata(
  doc: Field,
  method: string,
  network: Field | undefined,
  hidden: Set<Field>,
) {
  const input = object(unique(doc, "input"));
  for (const f of input?.children ?? []) {
    const callback = method === "item/commandExecution/requestApproval" && f.name === "approvalId";
    if ((tracking.has(f.name) || callback) && f.quoted && unique(input, f.name) === f)
      hidden.add(f);
  }
  const context = object(unique(input, "networkApprovalContext"));
  if (
    context?.children?.length === 2 &&
    ["host", "protocol"].every((name) => {
      const supplied = unique(context, name);
      const shown = unique(network, name);
      return supplied?.quoted && shown?.quoted && supplied.value === shown.value;
    })
  )
    hidden.add(context);
}

function metadata(
  doc: Field,
  t: Translate,
  kind: string,
  actions: readonly Action[],
  local?: ApprovalBlockProps["local"],
) {
  const hidden = new Set<Field>();
  const translated = new Map<Field, string>();
  const tool = unique(doc, "tool");
  if (tool && operation(tool.value) === kind) hidden.add(tool);
  const network = object(unique(doc, "networkApproval"));
  if (local?.targetKey === "codex" && tool?.quoted && codexMethods.has(tool.value))
    protocolMetadata(doc, tool.value, network, hidden);
  for (const field of doc.children ?? []) {
    const { name } = field;
    if (name === "missing" && field === unique(doc, name) && sameMissing(field, local?.missing))
      hidden.add(field);
    if (name === "permissionSuggestions" || name === "appliedSessionPermissions")
      permissionMetadata(field, t, translated);
    if (name === "options" && field.array && field === unique(doc, name)) {
      for (const option of field.children ?? [])
        if (representedOption(doc, option, actions)) hidden.add(option);
    }
  }
  const note = unique(network, "note");
  if (note?.value === networkNote) translated.set(note, t("local.batch"));
  const launch = unique(unique(doc, "launchCwd"), "note");
  if (launch?.value === "Launch working directory (not the execution working directory)")
    hidden.add(launch);
  return { hidden, translated };
}

export type ReviewRow = {
  offset: number;
  label: string;
  value: string;
  depth: number;
  prose?: boolean;
  scalar?: boolean;
};

const bodyFields = new Set(["command", "path", "diff", "content"]);

function literalValue(field: Field) {
  const { name, value } = field;
  if (!field.quoted) return value;
  if (!value.trim()) return `"${value}"`;
  if (bodyFields.has(lookup(labels, name) ?? "")) return value;
  if (/^(?:true|false|null|-?\d+(?:\.\d+)?)$/u.test(value)) return `"${value}"`;
  return value;
}

function fieldValue(field: Field, t: Translate) {
  const { name, value, children } = field;
  if (children?.length) return "";
  if (children) return t(field.array ? "local.emptyList" : "local.emptyObject");
  if (!field.quoted && value === "null" && name === "port") return t("local.noPort");
  if (name === "type") {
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

function nonemptyCommand(field: Field) {
  if (field.name !== "command" && field.name !== "argv") return false;
  if (field.quoted) return field.value.trim() !== "";
  // An argument vector needs an executable. Later arguments can be empty.
  if (!field.array || !field.children?.[0]?.value.trim()) return false;
  return field.children.every((arg) => arg.quoted);
}

function omitRepeatedFields(doc: Field, fields: Field[], hidden: Set<Field>, projectPath?: string) {
  const input = object(unique(doc, "input"));
  const raw = object(unique(input, "rawInput"));
  const request = object(unique(doc, "request"));
  // Count conflicts everywhere, but only a visible sibling command in an
  // execution request distinguishes its working directory from a tool target.
  const directories = fields.filter((f) => lookup(labels, f.name) === "cwd");
  const [directory] = directories;
  if (
    directories.length === 1 &&
    directory?.quoted &&
    projectPath &&
    directory.value === projectPath &&
    [doc, input, raw, request].some(
      (source) =>
        source?.children?.includes(directory) &&
        source.children.some((f) => !hidden.has(f) && nonemptyCommand(f)),
    )
  )
    hidden.add(directory);
  // Only protocol wrappers can disappear with their contents. Option items
  // are checked against the actual buttons in metadata. Visit rawInput first.
  const options = unique(doc, "options");
  for (const field of [
    raw,
    input,
    request,
    object(unique(doc, "launchCwd")),
    options?.array ? options : undefined,
  ]) {
    if (field?.children?.length && field.children.every((f) => hidden.has(f))) hidden.add(field);
  }
}

function mainField(doc: Field) {
  const input = child(doc, "input");
  const request = child(doc, "request");
  const subjects: Field[] = [];
  for (const source of [doc, input, child(input, "rawInput"), request]) {
    for (const field of source?.children ?? []) {
      if (!field.quoted) continue;
      const name = lookup(labels, field.name);
      if (name && bodyFields.has(name)) subjects.push(field);
    }
  }
  return subjects.length === 1 ? subjects[0] : undefined;
}

function rowsOf(doc: Field, t: Translate, { hidden, translated }: ReturnType<typeof metadata>) {
  const main = mainField(doc);
  const rows: ReviewRow[] = [];
  const stack = [{ field: doc, parent: doc, depth: 0 }];
  while (stack.length) {
    const next = stack.pop();
    if (!next || hidden.has(next.field)) continue;
    const { field, parent, depth } = next;
    const { children, offset } = field;
    const wrapper = field === doc || isWrapper(doc, field, parent);
    if (!wrapper) {
      const value = translated.get(field) ?? fieldValue(field, t);
      rows.push({
        label: field === main ? "" : labelOf(field, parent, t),
        value,
        prose: !!children || value !== literalValue(field),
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
  if (!field.children?.length) return false;
  if (parent === doc && (field.name === "options" || field.name === "rawOptions"))
    return !!field.array;
  if (parent.array && (parent === child(doc, "options") || parent === child(doc, "rawOptions")))
    return true;
  return (
    (parent === doc && field.name === "input") ||
    (parent === child(doc, "input") && field.name === "rawInput")
  );
}

export function reviewFields(
  text: string,
  agent: string,
  t: Translate,
  offered: readonly Action[],
  local?: ApprovalBlockProps["local"],
) {
  const { doc, fields } = parse(text) ?? { fields: [] };
  const kind = titleKind(doc, local?.title ?? "");
  const actions = sessionOnly(fields)
    ? offered
    : offered.filter((a) => a.kind === "once" || a.kind === "reject");
  const title = fillCopy(t(`local.title.${kind}`), { agent });
  if (!doc) return { title, actions, rows: undefined };
  const facts = metadata(doc, t, kind, actions, local);
  omitRepeatedFields(doc, fields, facts.hidden, local?.place ? local.projectPath : undefined);
  let rows = rowsOf(doc, t, facts);
  if (!rows.some((row) => row.value !== "")) {
    // A title or a location alone cannot stand in for the entire request.
    facts.hidden.clear();
    rows = rowsOf(doc, t, facts);
    if (!rows.length)
      rows.push({
        offset: 0,
        label: "",
        value: fieldValue(doc, t),
        depth: 0,
        scalar: !!doc.quoted,
      });
  }
  const network = networkOf(doc);
  if (network && !child(network, "port"))
    rows.push({
      offset: -1,
      label: t("local.field.port"),
      value: t("local.noPort"),
      depth: 1,
      prose: true,
    });
  return { title, rows, actions };
}
