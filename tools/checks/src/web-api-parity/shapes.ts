import { readFileSync } from "node:fs";
import {
  type Checker,
  type LiteralType,
  SymbolFlags,
  type Symbol as TsSymbol,
  type Type,
  TypeFlags,
  type TypeReference,
  type UnionOrIntersectionType,
} from "typescript/unstable/sync";

/** A JSON value's type, as both sides are reduced to before comparing. */
export type Shape =
  | { k: "any" }
  | { k: "never" }
  | { k: "string" }
  | { k: "number" }
  | { k: "boolean" }
  | { k: "null" }
  | { k: "undefined" }
  | { k: "lit"; v: string | number | boolean }
  | { k: "array"; of: Shape }
  | { k: "object"; props: Map<string, Prop>; index?: Shape }
  | { k: "union"; of: Shape[] };

export interface Prop {
  optional: boolean;
  shape: Shape;
  /** The property's symbol id (one declaration however the type reaches it). */
  id?: number;
  /** Tagged `@clientOnly` on the web: set by the web itself, never on the wire (not compared). */
  clientOnly?: boolean;
}

/** The JSDoc tag a web property carries when the web fills it itself (never sent by the kernel). */
export const CLIENT_ONLY_TAG = "clientOnly";

export const ANY: Shape = { k: "any" };

/** Types whose JSON form is not their structure. */
const AS_STRING = new Set(["Date", "URL"]);
const OPAQUE = new Set([
  "Map",
  "Set",
  "WeakMap",
  "Buffer",
  "Uint8Array",
  "ArrayBuffer",
  "Blob",
  "ReadableStream",
]);

function buildPrimitive(t: Type): Shape | undefined {
  const f = t.flags;
  if (f & TypeFlags.StringLiteral) return { k: "lit", v: String((t as LiteralType).value) };
  if (f & TypeFlags.NumberLiteral) return { k: "lit", v: Number((t as LiteralType).value) };
  if (f & TypeFlags.BooleanLiteral) {
    const v =
      (t as LiteralType).value === true ||
      (t as { intrinsicName?: string }).intrinsicName === "true";
    return { k: "lit", v };
  }
  if (f & (TypeFlags.String | TypeFlags.TemplateLiteral | TypeFlags.StringMapping)) {
    return { k: "string" };
  }
  if (f & (TypeFlags.Number | TypeFlags.BigInt | TypeFlags.BigIntLiteral)) return { k: "number" };
  if (f & TypeFlags.Null) return { k: "null" };
  if (f & (TypeFlags.Undefined | TypeFlags.Void)) return { k: "undefined" };
  return undefined;
}

function isFunctionOnlyProperty(c: Checker, pt: Type | undefined): boolean {
  return (
    pt !== undefined &&
    c.getSignaturesOfType(pt, 0).length > 0 &&
    c.getPropertiesOfType(pt).length === 0
  );
}

export class Shaper {
  private readonly memo = new Map<number, Shape>();
  private readonly tagged = new Map<string, boolean>();
  constructor(
    private readonly checker: Checker,
    /** Read the {@link CLIENT_ONLY_TAG} of properties (the web side). */
    private readonly readTags = false,
  ) {}

  private clientOnly(s: TsSymbol): boolean {
    if (!this.readTags) return false;
    const file = s.declarations[0]?.path;
    if (file === undefined) return false;
    // Only files that mention the tag pay for the tag lookup.
    let mentions = this.tagged.get(file);
    if (mentions === undefined) {
      try {
        mentions = readFileSync(file, "utf8").includes(`@${CLIENT_ONLY_TAG}`);
      } catch {
        mentions = false;
      }
      this.tagged.set(file, mentions);
    }
    return mentions && this.checker.getJsDocTagsOfSymbol(s).some((t) => t.name === CLIENT_ONLY_TAG);
  }

  of(type: Type | undefined): Shape {
    if (type === undefined) return ANY;
    const hit = this.memo.get(type.id);
    if (hit !== undefined) return hit;
    // A recursive type meets itself as `any` (no deeper comparison).
    this.memo.set(type.id, ANY);
    const shape = this.build(type);
    this.memo.set(type.id, shape);
    return shape;
  }

  private build(t: Type): Shape {
    const f = t.flags;
    if (f & (TypeFlags.Any | TypeFlags.Unknown)) return ANY;
    if (f & TypeFlags.Never) return { k: "never" };
    if (f & TypeFlags.Boolean) return { k: "boolean" };
    if (f & TypeFlags.Union) {
      return union((t as UnionOrIntersectionType).getTypes().map((m) => this.of(m)));
    }
    const primitive = buildPrimitive(t);
    if (primitive !== undefined) return primitive;
    if (f & TypeFlags.TypeParameter) {
      const c = this.checker.getBaseConstraintOfType(t);
      return c === undefined || c.id === t.id ? ANY : this.of(c);
    }
    if (f & TypeFlags.Intersection) return this.buildIntersection(t);
    if (f & (TypeFlags.Object | TypeFlags.NonPrimitive)) return this.object(t);
    return ANY;
  }

  private buildIntersection(t: Type): Shape {
    // A branded primitive (`string & { __brand }`) is the primitive.
    for (const m of (t as UnionOrIntersectionType).getTypes()) {
      if (m.flags & (TypeFlags.StringLike | TypeFlags.NumberLike | TypeFlags.BooleanLike)) {
        return this.of(m);
      }
    }
    return this.object(t);
  }

  private collectProps(symbols: readonly TsSymbol[]): Map<string, Prop> {
    const c = this.checker;
    const data = symbols.filter((s) => !(s.flags & SymbolFlags.Method));
    const types = data.length > 0 ? c.getTypeOfSymbol(data) : [];
    const props = new Map<string, Prop>();
    data.forEach((s, i) => {
      const pt = types[i];
      // A function-valued property is not part of the JSON.
      if (isFunctionOnlyProperty(c, pt)) return;
      props.set(s.name, {
        optional: (s.flags & SymbolFlags.Optional) !== 0,
        shape: this.of(pt),
        id: s.id,
        ...(this.clientOnly(s) ? { clientOnly: true } : {}),
      });
    });
    return props;
  }

  private object(t: Type): Shape {
    const c = this.checker;
    const name = t.getSymbol?.()?.name;
    if (name !== undefined && AS_STRING.has(name)) return { k: "string" };
    if (name !== undefined && OPAQUE.has(name)) return ANY;
    if (c.isArrayType(t) || c.isTupleType(t)) {
      const args = c.getTypeArguments(t as TypeReference);
      return { k: "array", of: union(args.map((a) => this.of(a))) };
    }
    const symbols = c.getPropertiesOfType(t);
    const toJson = symbols.find((s) => s.name === "toJSON");
    if (toJson !== undefined) {
      const sig = c.getSignaturesOfType(c.getTypeOfSymbol(toJson) as Type, 0)[0];
      return sig === undefined ? ANY : this.of(c.getReturnTypeOfSignature(sig));
    }
    const props = this.collectProps(symbols);
    const index = c.getIndexInfosOfType(t).find((i) => i.keyType.flags & TypeFlags.String);
    if (props.size === 0 && symbols.length > 0 && index === undefined) return ANY; // only methods
    return { k: "object", props, ...(index ? { index: this.of(index.valueType) } : {}) };
  }
}

function unionDedupKey(s: Shape): string {
  if (s.k === "lit") return `lit:${typeof s.v}:${String(s.v)}`;
  if (s.k === "object" || s.k === "array") return "";
  return s.k;
}

export function union(items: Shape[]): Shape {
  const flat: Shape[] = [];
  const push = (s: Shape) => {
    if (s.k === "union") s.of.forEach(push);
    else if (s.k !== "never") flat.push(s);
  };
  items.forEach(push);
  if (flat.some((s) => s.k === "any")) return ANY;
  const hasTrue = flat.some((s) => s.k === "lit" && s.v === true);
  const hasFalse = flat.some((s) => s.k === "lit" && s.v === false);
  let out = flat;
  if (hasTrue && hasFalse) {
    out = flat.filter((s) => !(s.k === "lit" && typeof s.v === "boolean"));
    out.push({ k: "boolean" });
  }
  const seen = new Set<string>();
  out = out.filter((s) => {
    const key = unionDedupKey(s);
    if (key === "") return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (out.length === 0) return { k: "never" };
  if (out.length === 1) return out[0] as Shape;
  return { k: "union", of: out };
}

export const members = (s: Shape): Shape[] => (s.k === "union" ? s.of : [s]);

/** Renders a shape for a message (one level deep). */
export function showShape(s: Shape): string {
  switch (s.k) {
    case "lit":
      return JSON.stringify(s.v);
    case "array":
      return `${showShape(s.of)}[]`;
    case "object":
      return "object";
    case "union":
      return s.of.map(showShape).join(" | ");
    default:
      return s.k;
  }
}
