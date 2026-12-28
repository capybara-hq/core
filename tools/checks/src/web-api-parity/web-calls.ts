import { readFileSync } from "node:fs";
import {
  type Node,
  type NodeArray,
  type SourceFile,
  SyntaxKind,
  type TypeNode,
} from "typescript/unstable/ast";
import {
  type Project,
  SymbolFlags,
  type Symbol as TsSymbol,
  type Type,
  TypeFlags,
} from "typescript/unstable/sync";
import { type Ast, inside, lineOf, stringLiteral, WILDCARD } from "./ast.js";
import { ANY, type Shape, type Shaper } from "./shapes.js";

export interface WebCall {
  file: string;
  line: number;
  /** The resolved paths (one per branch), `*` for a part not known statically; empty when unresolved. */
  paths: string[];
  method?: string;
  response: Shape;
  /** Whether `T` is `void` / `unknown` (nothing read). */
  readsNothing: boolean;
  body?: Shape;
}

type ArgLookup = (name: string) => Node | null | undefined;
type ResolvedInit = { method?: string; body?: Type };

const MAX_CANDIDATES = 8;

const product = (a: string[], b: string[]): string[] =>
  a.flatMap((x) => b.map((y) => x + y)).slice(0, MAX_CANDIDATES);

function extractLiteralProp(
  p: Node,
  resolveValue: (n: Node | undefined) => Node | undefined,
): { name: string | undefined; value: Node | undefined } | undefined {
  if (p.kind === SyntaxKind.ShorthandPropertyAssignment) {
    const id = (p as Ast<{ name: Node }>).name;
    return { name: (id as Ast<{ text: string }>).text, value: resolveValue(id) };
  }
  if (p.kind === SyntaxKind.PropertyAssignment) {
    const nameNode = (p as Ast<{ name: Node }>).name;
    const name =
      nameNode.kind === SyntaxKind.Identifier
        ? (nameNode as Ast<{ text: string }>).text
        : stringLiteral(nameNode);
    return { name, value: resolveValue((p as Ast<{ initializer: Node }>).initializer) };
  }
  return undefined;
}

export class WebResolver {
  constructor(
    private readonly project: Project,
    private readonly shaper: Shaper,
  ) {}

  private declarationOf(id: Node): Node | undefined {
    const c = this.project.checker;
    let s: TsSymbol | undefined = c.getSymbolAtLocation(id);
    if (s === undefined) return undefined;
    if (s.flags & SymbolFlags.Alias) s = c.getAliasedSymbol(s);
    const d = s.valueDeclaration ?? s.declarations[0];
    return d?.resolve(this.project);
  }

  private pathsOrWildcard(n: Node, subst: Map<string, string[]>, depth: number): string[] {
    const v = this.paths(n, subst, depth + 1);
    return v.length > 0 ? v : [WILDCARD];
  }

  private templatePaths(e: Node, subst: Map<string, string[]>, depth: number): string[] {
    const t = e as Ast<{ head: { text: string }; templateSpans: NodeArray<Node> }>;
    let out = [t.head.text];
    for (const span of t.templateSpans) {
      const sp = span as Ast<{ expression: Node; literal: { text: string } }>;
      out = product(out, this.pathsOrWildcard(sp.expression, subst, depth)).map(
        (x) => x + sp.literal.text,
      );
    }
    return out;
  }

  private identifierPaths(e: Node, subst: Map<string, string[]>, depth: number): string[] {
    const name = (e as Ast<{ text: string }>).text;
    const sub = subst.get(name);
    if (sub !== undefined) return sub;
    const d = this.declarationOf(e);
    if (d?.kind === SyntaxKind.VariableDeclaration) {
      const init = (d as Ast<{ initializer?: Node }>).initializer;
      return init ? this.paths(init, new Map(), depth + 1) : [];
    }
    return [];
  }

  private callPaths(e: Node, subst: Map<string, string[]>, depth: number): string[] {
    const call = e as Ast<{ expression: Node; arguments: NodeArray<Node> }>;
    if (call.expression.kind !== SyntaxKind.Identifier) return [];
    const fn = this.functionOf(call.expression);
    if (fn === undefined) return [];
    const inner = new Map<string, string[]>();
    fn.params.forEach((p, i) => {
      const a = call.arguments[i];
      inner.set(p, a ? this.pathsOrWildcard(a, subst, depth) : [WILDCARD]);
    });
    return this.paths(fn.result, inner, depth + 1);
  }

  /**
   * A string expression's possible values (both branches of a conditional; at most
   * {@link MAX_CANDIDATES}), `*` for an unknown part; empty when nothing is known.
   */
  paths(e: Node, subst: Map<string, string[]>, depth = 0): string[] {
    if (depth > 8) return [];
    switch (e.kind) {
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        return [(e as Ast<{ text: string }>).text];
      case SyntaxKind.TemplateExpression:
        return this.templatePaths(e, subst, depth);
      case SyntaxKind.ParenthesizedExpression:
      case SyntaxKind.AsExpression:
      case SyntaxKind.NonNullExpression:
        return this.paths((e as Ast<{ expression: Node }>).expression, subst, depth + 1);
      case SyntaxKind.ConditionalExpression: {
        const c = e as Ast<{ whenTrue: Node; whenFalse: Node }>;
        return [
          ...this.paths(c.whenTrue, subst, depth + 1),
          ...this.paths(c.whenFalse, subst, depth + 1),
        ].slice(0, MAX_CANDIDATES);
      }
      case SyntaxKind.BinaryExpression: {
        const b = e as Ast<{ left: Node; right: Node; operatorToken: Node }>;
        if (b.operatorToken.kind !== SyntaxKind.PlusToken) return [];
        return product(
          this.pathsOrWildcard(b.left, subst, depth),
          this.pathsOrWildcard(b.right, subst, depth),
        );
      }
      case SyntaxKind.Identifier:
        return this.identifierPaths(e, subst, depth);
      case SyntaxKind.CallExpression:
        return this.callPaths(e, subst, depth);
      default:
        return [];
    }
  }

  /** A function whose body is one expression (an arrow or `return x;`): its parameter names and result. */
  private functionOf(id: Node): { params: string[]; result: Node } | undefined {
    let d = this.declarationOf(id);
    if (d?.kind === SyntaxKind.VariableDeclaration)
      d = (d as Ast<{ initializer?: Node }>).initializer;
    if (d === undefined) return undefined;
    if (
      d.kind !== SyntaxKind.ArrowFunction &&
      d.kind !== SyntaxKind.FunctionDeclaration &&
      d.kind !== SyntaxKind.FunctionExpression
    ) {
      return undefined;
    }
    const fn = d as Ast<{ parameters: NodeArray<Node>; body?: Node }>;
    const params = [...fn.parameters].map((p) => {
      const n = (p as Ast<{ name: Node }>).name;
      return n.kind === SyntaxKind.Identifier ? (n as Ast<{ text: string }>).text : "";
    });
    let result = fn.body;
    if (result?.kind === SyntaxKind.Block) {
      const stmts = [...(result as Ast<{ statements: NodeArray<Node> }>).statements];
      const ret =
        stmts.length === 1 && stmts[0]?.kind === SyntaxKind.ReturnStatement ? stmts[0] : undefined;
      result = ret ? (ret as Ast<{ expression?: Node }>).expression : undefined;
    }
    while (result?.kind === SyntaxKind.ParenthesizedExpression)
      result = (result as Ast<{ expression: Node }>).expression;
    return result ? { params, result } : undefined;
  }

  private conditionalInit(e: Node, depth: number, argOf: ArgLookup): ResolvedInit {
    const t = this.init((e as Ast<{ whenTrue: Node }>).whenTrue, depth + 1, argOf);
    const f = this.init((e as Ast<{ whenFalse: Node }>).whenFalse, depth + 1, argOf);
    if (t.method === undefined || f.method === undefined) return {};
    if (t.method !== f.method && t.method !== "GET" && f.method !== "GET") return {};
    const method = t.method !== "GET" ? t.method : f.method;
    const body = t.body ?? f.body;
    return { method, ...(body ? { body } : {}) };
  }

  private identifierInit(e: Node, depth: number, argOf: ArgLookup): ResolvedInit {
    const a = argOf((e as Ast<{ text: string }>).text);
    if (a !== undefined) return a === null ? { method: "GET" } : this.init(a, depth + 1);
    const d = this.declarationOf(e);
    const init =
      d?.kind === SyntaxKind.VariableDeclaration
        ? (d as Ast<{ initializer?: Node }>).initializer
        : undefined;
    return init ? this.init(init, depth + 1) : {};
  }

  private callInit(e: Node, depth: number, argOf: ArgLookup): ResolvedInit {
    const call = e as Ast<{ expression: Node; arguments: NodeArray<Node> }>;
    if (call.expression.kind !== SyntaxKind.Identifier) return {};
    const fn = this.functionOf(call.expression);
    if (fn === undefined) return {};
    // `post(x)` -> `{ method: "POST", body: JSON.stringify(x) }`: a parameter stands for its argument.
    return this.init(fn.result, depth + 1, (name) => {
      const i = fn.params.indexOf(name);
      if (i < 0) return argOf(name);
      const a = call.arguments[i];
      if (a === undefined) return null;
      // An argument that is itself a parameter of the outer helper.
      if (a.kind === SyntaxKind.Identifier) {
        const outer = argOf((a as Ast<{ text: string }>).text);
        if (outer !== undefined) return outer;
      }
      return a;
    });
  }

  /**
   * The method and the type of the JSON body of a `RequestInit` expression. `argOf` maps a
   * parameter name of the helper the expression sits in to its argument (`null`: none given).
   */
  init(e: Node | undefined, depth = 0, argOf: ArgLookup = () => undefined): ResolvedInit {
    if (e === undefined) return { method: "GET" };
    if (depth > 6) return {};
    while (e.kind === SyntaxKind.ParenthesizedExpression || e.kind === SyntaxKind.AsExpression) {
      e = (e as Ast<{ expression: Node }>).expression;
    }
    if (e.kind === SyntaxKind.ObjectLiteralExpression) return this.literalInit(e, argOf, depth);
    if (e.kind === SyntaxKind.BinaryExpression) {
      // `...(body !== undefined && { body: JSON.stringify(body) })`
      const b = e as Ast<{ right: Node; operatorToken: Node }>;
      return b.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken
        ? this.init(b.right, depth + 1, argOf)
        : {};
    }
    if (e.kind === SyntaxKind.ConditionalExpression) return this.conditionalInit(e, depth, argOf);
    if (e.kind === SyntaxKind.Identifier) return this.identifierInit(e, depth, argOf);
    if (e.kind === SyntaxKind.CallExpression) return this.callInit(e, depth, argOf);
    return {};
  }

  private stringifyBodyType(
    v: Node | undefined,
    resolveValue: (n: Node | undefined) => Node | undefined,
  ): Type | undefined {
    if (v?.kind !== SyntaxKind.CallExpression) return undefined;
    const call = v as Ast<{ expression: Node; arguments: NodeArray<Node> }>;
    const callee = call.expression;
    const isStringify =
      callee.kind === SyntaxKind.PropertyAccessExpression &&
      (callee as Ast<{ name: { text: string } }>).name.text === "stringify";
    const arg = resolveValue(call.arguments[0]);
    return isStringify && arg ? this.project.checker.getTypeAtLocation(arg) : undefined;
  }

  private resolveMethodProp(v: Node | undefined): string | undefined {
    const ms = v === undefined ? [] : this.paths(v, new Map());
    const m = ms.length === 1 ? ms[0] : undefined;
    if (m === undefined || m.includes(WILDCARD)) return undefined;
    return m.toUpperCase();
  }

  private applySpreadInit(
    expr: Node,
    argOf: ArgLookup,
    depth: number,
    state: { method: string; body?: Type },
  ): boolean {
    const inner = this.init(expr, depth + 1, argOf);
    if (inner.method === undefined) return false;
    if (inner.method !== "GET") state.method = inner.method;
    if (inner.body) state.body = inner.body;
    return true;
  }

  /**
   * `{ method, body: JSON.stringify(x), ...rest }`. `argOf` maps a parameter name of the helper the
   * literal comes from to its argument (`null`: the parameter got no argument).
   */
  private literalInit(obj: Node, argOf: ArgLookup, depth: number): ResolvedInit {
    const resolveValue = (n: Node | undefined): Node | undefined => {
      if (n?.kind === SyntaxKind.Identifier) {
        const a = argOf((n as Ast<{ text: string }>).text);
        if (a !== undefined) return a ?? undefined;
      }
      return n;
    };
    const state: { method: string; body?: Type } = { method: "GET" };
    for (const p of (obj as Ast<{ properties: NodeArray<Node> }>).properties) {
      if (p.kind === SyntaxKind.SpreadAssignment) {
        const expr = (p as Ast<{ expression: Node }>).expression;
        if (!this.applySpreadInit(expr, argOf, depth, state)) return {};
        continue;
      }
      const prop = extractLiteralProp(p, resolveValue);
      if (prop === undefined) continue;
      if (prop.name === "method") {
        const resolved = this.resolveMethodProp(prop.value);
        if (resolved === undefined) return {};
        state.method = resolved;
      } else if (prop.name === "body") {
        const bodyType = this.stringifyBodyType(prop.value, resolveValue);
        if (bodyType !== undefined) state.body = bodyType;
      }
    }
    return {
      ...(state.method ? { method: state.method } : {}),
      ...(state.body ? { body: state.body } : {}),
    };
  }

  private extractApiFetchCall(sf: SourceFile, fileName: string, node: Node): WebCall | undefined {
    if (node.kind !== SyntaxKind.CallExpression) return undefined;
    const call = node as Ast<{
      expression: Node;
      typeArguments?: NodeArray<TypeNode>;
      arguments: NodeArray<Node>;
    }>;
    const t = call.typeArguments?.[0];
    if (
      call.expression.kind !== SyntaxKind.Identifier ||
      (call.expression as Ast<{ text: string }>).text !== "apiFetch" ||
      t === undefined
    ) {
      return undefined;
    }
    const type = this.project.checker.getTypeFromTypeNode(t);
    const readsNothing =
      type === undefined ||
      (type.flags & (TypeFlags.Void | TypeFlags.Unknown | TypeFlags.Undefined)) !== 0;
    const first = call.arguments[0];
    const paths = first ? this.paths(first, new Map()).map((x) => x.split("?")[0] as string) : [];
    const init = this.init(call.arguments[1]);
    return {
      file: fileName,
      line: lineOf(sf, node),
      paths,
      ...(init.method ? { method: init.method } : {}),
      response: readsNothing ? ANY : this.shaper.of(type),
      readsNothing,
      ...(init.body ? { body: this.shaper.of(init.body) } : {}),
    };
  }

  calls(srcDir: string): WebCall[] {
    const out: WebCall[] = [];
    for (const fileName of this.project.program.getSourceFileNames()) {
      if (
        !inside(fileName, srcDir) ||
        /\.(test|spec)\.tsx?$/.test(fileName) ||
        fileName.endsWith(".d.ts")
      )
        continue;
      if (!readFileSync(fileName, "utf8").includes("apiFetch<")) continue;
      const sf = this.project.program.getSourceFile(fileName);
      if (sf === undefined) continue;
      const visit = (node: Node): void => {
        const found = this.extractApiFetchCall(sf, fileName, node);
        if (found !== undefined) out.push(found);
        node.forEachChild((n) => {
          visit(n);
          return undefined;
        });
      };
      visit(sf);
    }
    return out;
  }
}
