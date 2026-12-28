import { type Finding, memberName, type Node, type ParsedFile, walk } from "../source.js";
import {
  buildDecls,
  DYNAMIC_PERMISSION_MARKER,
  findMarker,
  importedHelper,
  isFn,
  propName,
  type SourceLookup,
  unwrap,
} from "./ast.js";
import {
  type Manifest,
  REVOCABLE_CAPABILITIES,
  type ToolRegistration,
  visitManifests,
} from "./manifest.js";
import { checkCtxCall, checkCtxMember, type ScanHelpers } from "./scan-checks.js";

interface Scope {
  file: ParsedFile;
  decls: Map<string, Node>;
  fn: Node;
  names: Set<string>;
  legacyChecks: boolean;
}

function enqueueCallTargets(
  scope: Scope,
  callee: Node,
  args: Node[],
  isCtx: (node: unknown) => boolean,
  originFile: ParsedFile,
  lookup: SourceLookup | undefined,
  enqueue: (file: ParsedFile, fn: Node, param: Node | undefined, legacyChecks: boolean) => void,
): void {
  if (callee.type !== "Identifier" || !args.some(isCtx)) return;
  const name = callee.name as string;
  const local = scope.decls.get(name);
  const target = local
    ? { file: scope.file, fn: unwrap(local) }
    : lookup && importedHelper(scope.file, name, lookup);
  if (!target || !isFn(target.fn)) return;
  args.forEach((arg, i) => {
    if (isCtx(arg)) {
      enqueue(
        target.file,
        target.fn,
        (target.fn.params as Node[])[i],
        scope.legacyChecks && target.file === originFile,
      );
    }
  });
}

function scanContext(
  f: ParsedFile,
  m: Manifest,
  decls: Map<string, Node>,
  onTool?: (r: ToolRegistration) => void,
  onCall?: (area: string, method: string | undefined) => void,
  lookup?: SourceLookup,
): Finding[] {
  const out: Finding[] = [];
  /** Definite violation: exemption comments do not apply. */
  const add = (at: Node, rule: string, message: string): void => {
    out.push({ file: f.file, line: f.lineOf(at.start), rule, message });
  };
  /** Cannot statically confirm: only this class can be exempted by a comment (reason required). */
  const dynamic = (at: Node, rule: string, what: string): void => {
    const marker = findMarker(f, at);
    if (marker?.reason) return;
    add(
      at,
      rule,
      marker
        ? `// ${DYNAMIC_PERMISSION_MARKER} must be followed by a reason (not empty)`
        : `Cannot statically confirm ${what}. Use a string literal (or a same-file const), or add // ${DYNAMIC_PERMISSION_MARKER} <reason>`,
    );
  };
  const helpers: ScanHelpers = { file: f, decls, manifest: m, add, dynamic, onTool, onCall };

  const reportedCapabilities = new Set<string>();
  const checkCapability = (file: ParsedFile, at: Node, name: string | undefined): void => {
    if (
      name === undefined ||
      !REVOCABLE_CAPABILITIES.some((capability) => capability === name) ||
      m.revocable.has(name)
    ) {
      return;
    }
    const key = `${file.file}:${at.start}:${name}`;
    if (reportedCapabilities.has(key)) return;
    reportedCapabilities.add(key);
    out.push({
      file: file.file,
      line: file.lineOf(at.start),
      rule: "capability-undeclared",
      message: `ctx.${name} is used but not declared; set permissions.${name} to true or add a bilingual purpose declaration in the extension manifest`,
    });
  };
  const checkPattern = (file: ParsedFile, pattern: Node): void => {
    if (pattern.type !== "ObjectPattern") return;
    for (const property of pattern.properties as Node[]) {
      checkCapability(file, property, propName(property));
    }
  };

  const queue: Scope[] = [];
  const seen = new Set<string>();
  const declarations = new Map([[f, decls]]);
  const enqueue = (
    file: ParsedFile,
    fn: Node,
    param: Node | undefined,
    legacyChecks: boolean,
  ): void => {
    const binding = param?.type === "AssignmentPattern" ? (param.left as Node) : param;
    if (!binding) return;
    if (binding.type === "ObjectPattern") {
      checkPattern(file, binding);
      return;
    }
    if (binding.type !== "Identifier") return;
    const key = `${file.file}:${fn.start}:${binding.name as string}:${legacyChecks}`;
    if (seen.has(key)) return;
    seen.add(key);
    let fileDecls = declarations.get(file);
    if (!fileDecls) {
      fileDecls = buildDecls(file);
      declarations.set(file, fileDecls);
    }
    queue.push({
      file,
      decls: fileDecls,
      fn,
      names: new Set([binding.name as string]),
      legacyChecks,
    });
  };

  const entries: readonly [Node | undefined, boolean][] = [
    [m.setup, true],
    [m.dispose, false],
  ];
  for (const [fn, isSetup] of entries) {
    const first = (fn?.params as Node[] | undefined)?.[0];
    if (!fn || !first) continue;
    enqueue(f, fn, first, isSetup);
    const binding = first.type === "AssignmentPattern" ? (first.left as Node) : first;
    if (isSetup && binding.type === "ObjectPattern") {
      dynamic(binding, "perm-reserved", "platform access through a destructured setup parameter");
    }
  }

  while (queue.length > 0) {
    const scope = queue.shift() as Scope;
    const { file, fn, names, legacyChecks } = scope;
    const isCtx = (n: unknown): boolean => {
      const e = n ? unwrap(n as Node) : undefined;
      return e?.type === "Identifier" && names.has(e.name as string);
    };
    // Collect simple context aliases before checking member accesses.
    walk(fn.body, (n) => {
      if (n.type !== "VariableDeclarator" || !n.init || !isCtx(n.init)) return;
      const id = n.id as Node;
      if (id.type === "Identifier") {
        names.add(id.name as string);
      } else {
        checkPattern(file, id);
        if (legacyChecks) dynamic(n, "perm-reserved", "platform access through a destructured ctx");
      }
    });
    walk(fn.body, (n, parent) => {
      if (n.type === "CallExpression") {
        const callee = unwrap(n.callee as Node);
        const args = n.arguments as Node[];
        enqueueCallTargets(scope, callee, args, isCtx, f, lookup, enqueue);
        if (legacyChecks) checkCtxCall(helpers, n, callee, args, isCtx);
      } else if (n.type === "MemberExpression" && isCtx(n.object)) {
        const name = memberName(n);
        checkCapability(file, n, name);
        if (legacyChecks) checkCtxMember(helpers, n, parent, name);
      }
    });
  }
  return out;
}

export function scanFile(
  f: ParsedFile,
  onTool?: (r: ToolRegistration) => void,
  onCall?: (area: string, method: string | undefined) => void,
  lookup?: SourceLookup,
): Finding[] {
  const out: Finding[] = [];
  visitManifests(f, (manifest, decls) => {
    out.push(...scanContext(f, manifest, decls, onTool, onCall, lookup));
  });
  return out;
}
