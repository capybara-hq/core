import { join, relative, sep } from "node:path";
import {
  isAsExpression,
  isBindingElement,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isInterfaceDeclaration,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isTypeAssertion,
  isVariableDeclaration,
  type Node,
  NodeFlags,
} from "typescript/unstable/ast";
import { API, type Project, SymbolFlags, type Symbol as TsSymbol } from "typescript/unstable/sync";
import type { Finding } from "./source.js";

const METHODS = new Set(["stream", "embed", "generateImage"]);
const BOUNDARY = "runtime/providers.ts";

function isProviderMethod(project: Project, symbol: TsSymbol | undefined): boolean {
  return (
    symbol?.declarations.some((ref) => {
      const owner = ref.resolve(project)?.parent;
      return (
        owner !== undefined &&
        isInterfaceDeclaration(owner) &&
        (owner.name.text === "ModelProvider" || owner.name.text === "BoundProvider")
      );
    }) ?? false
  );
}

/** Follows syntax wrappers and immutable aliases that can hide a key or erase a receiver's type. */
function* expressions(project: Project, node: Node): Generator<Node> {
  const seen = new Set<Node>();
  let current = node;
  while (!seen.has(current)) {
    seen.add(current);
    yield current;
    if (
      isParenthesizedExpression(current) ||
      isAsExpression(current) ||
      isTypeAssertion(current) ||
      isNonNullExpression(current) ||
      isSatisfiesExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    if (!isIdentifier(current)) return;
    const { checker } = project;
    const symbol = checker.getSymbolAtLocation(current);
    const binding =
      symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const decl = binding?.valueDeclaration?.resolve(project);
    if (
      !decl ||
      !isVariableDeclaration(decl) ||
      !decl.initializer ||
      !(decl.parent.flags & NodeFlags.Const)
    ) {
      return;
    }
    current = decl.initializer;
  }
}

function keyNames(project: Project, key: Node): string[] {
  for (const expression of expressions(project, key)) {
    if (isStringLiteral(expression) || isNoSubstitutionTemplateLiteral(expression)) {
      return [expression.text];
    }
    const type = project.checker.getTypeAtLocation(expression);
    if (!type) continue;
    const names = (type.isUnionType() ? type.getTypes() : [type]).flatMap((part) =>
      part.isStringLiteralType() ? [part.value] : [],
    );
    if (names.length) return names;
  }
  return [];
}

function providerMethod(project: Project, receiver: Node, name: string): boolean {
  const { checker } = project;
  for (const expression of expressions(project, receiver)) {
    const type = checker.getTypeAtLocation(expression);
    const types = type?.isUnionType() ? type.getTypes() : [type];
    if (
      types.some((part) => part && isProviderMethod(project, checker.getPropertyOfType(part, name)))
    ) {
      return true;
    }
  }
  return false;
}

function getAccess(project: Project, node: Node): { receiver: Node; names: string[] } | undefined {
  if (isPropertyAccessExpression(node)) {
    return { receiver: node.expression, names: [node.name.text] };
  }
  if (isElementAccessExpression(node)) {
    return { receiver: node.expression, names: keyNames(project, node.argumentExpression) };
  }
  return undefined;
}

function methodAccess(
  project: Project,
  node: Node,
): { receiver: Node; names: string[] } | undefined {
  if (isCallExpression(node)) {
    const member = getAccess(project, node.expression);
    const [receiver, key] = node.arguments;
    if (
      receiver &&
      key &&
      member &&
      isIdentifier(member.receiver) &&
      member.receiver.text === "Reflect" &&
      member.names.includes("get")
    ) {
      return { receiver, names: keyNames(project, key) };
    }
  }
  if (isBindingElement(node) && isObjectBindingPattern(node.parent)) {
    const name = node.propertyName ?? node.name;
    if (name && (isIdentifier(name) || isStringLiteral(name))) {
      return { receiver: node.parent, names: [name.text] };
    }
  }
  return getAccess(project, node);
}

/** All calls to the model-provider contract must remain behind request hooks. */
export function checkModelProviderCalls(root: string): Finding[] {
  const src = join(root, "packages/kernel/src");
  const tsconfig = join(root, "packages/kernel/tsconfig.json");
  const api = new API({ cwd: root });
  try {
    const project = api.updateSnapshot({ openProjects: [tsconfig] }).getProject(tsconfig);
    if (!project) throw new Error(`Could not open ${tsconfig}`);
    const findings: Finding[] = [];
    for (const file of [...project.program.getSourceFileNames()].sort()) {
      const path = relative(src, file).split(sep).join("/");
      if (path.startsWith("..") || path === BOUNDARY) continue;
      const sf = project.program.getSourceFile(file);
      if (!sf) continue;
      const visit = (node: Node): void => {
        const access = methodAccess(project, node);
        const method = access?.names.find(
          (name) => METHODS.has(name) && providerMethod(project, access.receiver, name),
        );
        if (method) {
          findings.push({
            file: relative(root, file),
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            rule: "model-provider-call",
            message: `Use the model request boundary in ${BOUNDARY} to call ${method}`,
          });
        }
        node.forEachChild(visit);
      };
      visit(sf);
    }
    return findings;
  } finally {
    api.close();
  }
}
