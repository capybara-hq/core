import { sep } from "node:path";
import { type Node, type SourceFile, SyntaxKind } from "typescript/unstable/ast";

/** A node read for the fields one syntax kind has (checked by `kind` first). */
export type Ast<T> = Node & T;

export const WILDCARD = "*";

export function stringLiteral(n: Node | undefined): string | undefined {
  if (n === undefined) return undefined;
  if (n.kind === SyntaxKind.StringLiteral || n.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return (n as Ast<{ text: string }>).text;
  }
  return undefined;
}

export function lineOf(sf: SourceFile, node: Node): number {
  return sf.getLineAndCharacterOfPosition(node.pos).line + 1;
}

export const inside = (file: string, dir: string): boolean =>
  file.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
