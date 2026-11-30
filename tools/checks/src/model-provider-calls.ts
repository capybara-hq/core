import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  isBindingElement,
  isElementAccessExpression,
  isIdentifier,
  isInterfaceDeclaration,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isStringLiteral,
  type Node,
} from "typescript/unstable/ast";
import { API, type Project, type Symbol as TsSymbol } from "typescript/unstable/sync";
import type { Finding } from "./source.js";

const METHODS = new Set(["stream", "embed", "generateImage"]);
const BOUNDARY = new Set(["runtime/providers.ts", "models/purposes.ts"]);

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

function accessedMethod(project: Project, node: Node): TsSymbol | undefined {
  const { checker } = project;
  if (isPropertyAccessExpression(node) && METHODS.has(node.name.text)) {
    return checker.getSymbolAtLocation(node.name);
  }
  if (
    isElementAccessExpression(node) &&
    isStringLiteral(node.argumentExpression) &&
    METHODS.has(node.argumentExpression.text)
  ) {
    const type = checker.getTypeAtLocation(node.expression);
    return type && checker.getPropertyOfType(type, node.argumentExpression.text);
  }
  if (isBindingElement(node) && isObjectBindingPattern(node.parent)) {
    const name = node.propertyName ?? node.name;
    if (name && (isIdentifier(name) || isStringLiteral(name)) && METHODS.has(name.text)) {
      const type = checker.getTypeAtLocation(node.parent);
      return type && checker.getPropertyOfType(type, name.text);
    }
  }
  return undefined;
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
      if (path.startsWith("..") || BOUNDARY.has(path)) continue;
      if (!/\b(?:stream|embed|generateImage)\b/.test(readFileSync(file, "utf8"))) continue;
      const sf = project.program.getSourceFile(file);
      if (!sf) continue;
      const visit = (node: Node): void => {
        const method = accessedMethod(project, node);
        if (isProviderMethod(project, method)) {
          findings.push({
            file: relative(root, file),
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            rule: "model-provider-call",
            message: `Use the model request boundary in runtime/providers.ts or models/purposes.ts to call ${method?.name}`,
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
