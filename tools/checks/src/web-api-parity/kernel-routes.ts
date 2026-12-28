import { readFileSync } from "node:fs";
import { type Node, type NodeArray, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import type { Checker, Project, Type, TypeReference } from "typescript/unstable/sync";
import { type Ast, inside, lineOf, stringLiteral } from "./ast.js";
import type { Shape, Shaper } from "./shapes.js";

export interface KernelRoute {
  method: string;
  path: string;
  key: string;
  file: string;
  line: number;
  /** Undefined when the method writes the reply itself (`@Res()`). */
  response?: Shape;
  body?: Shape;
}

const HTTP = new Set(["Get", "Post", "Put", "Patch", "Delete"]);

function decorators(node: Node): Node[] {
  const mods = (node as Ast<{ modifiers?: NodeArray<Node> }>).modifiers;
  return mods ? [...mods].filter((m) => m.kind === SyntaxKind.Decorator) : [];
}

/** `@Name(args)` or `@Name`: the name and the arguments. */
function decoratorCall(d: Node): { name: string; args: Node[] } | undefined {
  const e = (d as Ast<{ expression: Node }>).expression;
  if (e.kind === SyntaxKind.CallExpression) {
    const callee = (e as Ast<{ expression: Node }>).expression;
    if (callee.kind !== SyntaxKind.Identifier) return undefined;
    return {
      name: (callee as Ast<{ text: string }>).text,
      args: [...(e as Ast<{ arguments: NodeArray<Node> }>).arguments],
    };
  }
  if (e.kind === SyntaxKind.Identifier) {
    return { name: (e as Ast<{ text: string }>).text, args: [] };
  }
  return undefined;
}

/** `@Res({ passthrough: true })`: the method still returns the response body. */
function passthrough(arg: Node | undefined): boolean {
  if (arg?.kind !== SyntaxKind.ObjectLiteralExpression) return false;
  return [...(arg as Ast<{ properties: NodeArray<Node> }>).properties].some((p) => {
    if (p.kind !== SyntaxKind.PropertyAssignment) return false;
    const name = (p as Ast<{ name: Node }>).name;
    const value = (p as Ast<{ initializer: Node }>).initializer;
    return (
      name.kind === SyntaxKind.Identifier &&
      (name as Ast<{ text: string }>).text === "passthrough" &&
      value.kind === SyntaxKind.TrueKeyword
    );
  });
}

const joinPath = (...parts: string[]) =>
  `/${parts
    .flatMap((p) => p.split("/"))
    .filter((p) => p !== "")
    .join("/")}`;

function propertyType(c: Checker, t: Type | undefined, name: string): Type | undefined {
  if (t === undefined) return undefined;
  const p = c.getPropertyOfType(t, name);
  return p === undefined ? undefined : c.getTypeOfSymbol(p);
}

function unwrapPromise(c: Checker, t: Type | undefined): Type | undefined {
  if (t === undefined) return undefined;
  if (t.getSymbol?.()?.name === "Promise") return c.getTypeArguments(t as TypeReference)[0];
  return t;
}

function isRawResponse(params: Node[]): boolean {
  return params.some((p) =>
    decorators(p).some((d) => {
      const call = decoratorCall(d);
      return call?.name === "Res" && !passthrough(call.args[0]);
    }),
  );
}

function extractResponseShape(
  c: Checker,
  shaper: Shaper,
  methodNode: Node,
  params: Node[],
): Shape | undefined {
  if (isRawResponse(params)) return undefined;
  const sig = c.getSignatureFromDeclaration(methodNode);
  return sig ? shaper.of(unwrapPromise(c, c.getReturnTypeOfSignature(sig))) : undefined;
}

function extractBodyShape(c: Checker, shaper: Shaper, params: Node[]): Shape | undefined {
  let body: Shape | undefined;
  for (const p of params) {
    const zb = decorators(p)
      .map(decoratorCall)
      .find((d) => d?.name === "ZBody");
    const dto = zb?.args[0];
    if (dto === undefined) continue;
    const schema = propertyType(c, c.getTypeAtLocation(dto), "schema");
    const input = propertyType(c, propertyType(c, schema, "_zod"), "input");
    body = input ? shaper.of(input) : undefined;
  }
  return body;
}

function extractMethodRoute(
  c: Checker,
  shaper: Shaper,
  sf: SourceFile,
  fileName: string,
  prefix: string,
  m: Node,
): KernelRoute | undefined {
  if (m.kind !== SyntaxKind.MethodDeclaration) return undefined;
  const http = decorators(m)
    .map(decoratorCall)
    .find((d) => d !== undefined && HTTP.has(d.name));
  if (http === undefined) return undefined;
  const method = http.name.toUpperCase();
  const path = joinPath(prefix, stringLiteral(http.args[0]) ?? "");
  const params = [...(m as Ast<{ parameters: NodeArray<Node> }>).parameters];
  const response = extractResponseShape(c, shaper, m, params);
  const body = extractBodyShape(c, shaper, params);
  return {
    method,
    path,
    key: `${method} ${path}`,
    file: fileName,
    line: lineOf(sf, m),
    ...(response ? { response } : {}),
    ...(body ? { body } : {}),
  };
}

function extractControllerRoutes(
  c: Checker,
  shaper: Shaper,
  sf: SourceFile,
  fileName: string,
  cls: Node,
  out: KernelRoute[],
): void {
  const ctrl = decorators(cls)
    .map(decoratorCall)
    .find((d) => d?.name === "Controller");
  if (ctrl === undefined) return;
  const prefix = stringLiteral(ctrl.args[0]) ?? "";
  for (const m of (cls as Ast<{ members: NodeArray<Node> }>).members) {
    const route = extractMethodRoute(c, shaper, sf, fileName, prefix, m);
    if (route !== undefined) out.push(route);
  }
}

export function readKernelRoutes(project: Project, shaper: Shaper, srcDir: string): KernelRoute[] {
  const c = project.checker;
  const out: KernelRoute[] = [];
  for (const fileName of project.program.getSourceFileNames()) {
    if (
      !inside(fileName, srcDir) ||
      /\.(test|spec)\.ts$/.test(fileName) ||
      fileName.endsWith(".d.ts")
    )
      continue;
    if (!readFileSync(fileName, "utf8").includes("@Controller")) continue;
    const sf = project.program.getSourceFile(fileName);
    if (sf === undefined) continue;
    const visit = (node: Node): void => {
      if (node.kind === SyntaxKind.ClassDeclaration) {
        extractControllerRoutes(c, shaper, sf, fileName, node, out);
      }
      node.forEachChild((n) => {
        visit(n);
        return undefined;
      });
    };
    visit(sf);
  }
  return out;
}
