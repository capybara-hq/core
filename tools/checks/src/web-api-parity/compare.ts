import { members, type Prop, type Shape, showShape, union } from "./shapes.js";

export interface Mismatch {
  rule: string;
  /**
   * For `web-api-field-gone` on an optional field: the web property's symbol id, so a field a
   * shared web type marks optional is only reported when no route compared with it returns it.
   */
  optionalOf?: number;
  /** The field path inside the response or body (`items[].scope`), `""` for the root. */
  field: string;
  message: string;
}

type Category = "string" | "number" | "boolean" | "null" | "undefined" | "array" | "object";
type ObjectShape = Shape & { k: "object" };

interface CompareCtx {
  response: boolean;
  prefix: string;
  who: { src: string; dst: string };
  present: Set<number>;
  out: Mismatch[];
}

function categoryOf(s: Shape): Category | undefined {
  if (s.k === "lit") {
    if (typeof s.v === "string") return "string";
    if (typeof s.v === "number") return "number";
    return "boolean";
  }
  switch (s.k) {
    case "string":
    case "number":
    case "boolean":
    case "null":
    case "undefined":
    case "array":
    case "object":
      return s.k;
    default:
      return undefined;
  }
}

const join = (path: string, key: string) => (path === "" ? key : `${path}.${key}`);
const fieldName = (path: string) => (path === "" ? "the response" : `\`${path}\``);

/** A property's shape when it is there (an optional property's `undefined` dropped). */
const whenPresent = (p: Prop): Shape =>
  p.optional ? union(members(p.shape).filter((m) => m.k !== "undefined")) : p.shape;

const withOptional = (p: Prop): Shape =>
  p.optional ? union([p.shape, { k: "undefined" }]) : p.shape;

interface Side {
  free: boolean;
  lits: Set<string | number | boolean>;
}

function scalarSide(ms: Shape[], cat: "string" | "number" | "boolean"): Side | undefined {
  let found = false;
  let free = false;
  const lits = new Set<string | number | boolean>();
  for (const m of ms) {
    if (categoryOf(m) !== cat) continue;
    found = true;
    if (m.k === "lit") lits.add(m.v);
    else free = true;
  }
  if (cat === "boolean" && lits.size === 2) free = true;
  return found ? { free, lits } : undefined;
}

function mergeObjects(objs: Shape[]): ObjectShape {
  const props = new Map<string, Prop>();
  const indexes: Shape[] = [];
  const os = objs.filter((o): o is ObjectShape => o.k === "object");
  if (os.length === 1) return os[0] as ObjectShape;
  for (const o of os) {
    if (o.index) indexes.push(o.index);
    for (const [name, p] of o.props) {
      const prev = props.get(name);
      props.set(
        name,
        prev
          ? { optional: prev.optional || p.optional, shape: union([prev.shape, p.shape]) }
          : { ...p },
      );
    }
  }
  // A field only some members have may be absent.
  for (const [name, p] of props) {
    if (os.some((o) => !o.props.has(name) && o.index === undefined)) {
      props.set(name, { optional: true, shape: union([p.shape, { k: "undefined" }]) });
    }
  }
  return { k: "object", props, ...(indexes.length > 0 ? { index: union(indexes) } : {}) };
}

const litsOf = (o: Shape, name: string): (string | number | boolean)[] => {
  const p = o.k === "object" ? o.props.get(name) : undefined;
  return p ? members(p.shape).flatMap((m) => (m.k === "lit" ? [m.v] : [])) : [];
};

function hasDisjointLiterals(side: Shape[], name: string): boolean {
  const seen = new Set<string | number | boolean>();
  for (const o of side) {
    for (const v of litsOf(o, name)) {
      if (seen.has(v)) return false;
      seen.add(v);
    }
  }
  return true;
}

/**
 * A property every object member on both sides has as literals, different literals per member on
 * each side: the union's discriminant (`type`, `kind`).
 */
function discriminant(a: Shape[], b: Shape[]): string | undefined {
  const objs = [...a, ...b];
  if (a.length < 2 || b.length < 2 || objs.some((o) => o.k !== "object")) return undefined;
  const first = objs[0] as ObjectShape;
  for (const name of first.props.keys()) {
    const ok = objs.every((o) => {
      const p = (o as ObjectShape).props.get(name);
      return p !== undefined && !p.optional && members(p.shape).every((m) => m.k === "lit");
    });
    if (ok && hasDisjointLiterals(a, name) && hasDisjointLiterals(b, name)) return name;
  }
  return undefined;
}

function missingCategoryMessage(ctx: CompareCtx, cat: Category, path: string, dm: Shape[]): string {
  if (cat === "undefined") {
    return ctx.response
      ? `the kernel may leave ${fieldName(path)} out, the web type expects it always`
      : `the web may leave ${fieldName(path)} out, the kernel route requires it`;
  }
  const verb = ctx.response ? "can return" : "may send";
  return `${ctx.who.src} ${verb} ${cat} at ${fieldName(path)}, ${ctx.who.dst} has ${dm.map(showShape).join(" | ")}`;
}

function compareCategories(ctx: CompareCtx, sm: Shape[], dm: Shape[], path: string): void {
  const sCats = new Set(sm.map(categoryOf));
  const dCats = new Set(dm.map(categoryOf));
  for (const cat of sCats) {
    if (cat === undefined || dCats.has(cat)) continue;
    ctx.out.push({
      rule:
        cat === "undefined" && !ctx.response
          ? "web-api-body-required"
          : `web-api-${ctx.prefix}type`,
      field: path,
      message: missingCategoryMessage(ctx, cat, path, dm),
    });
  }
}

function compareScalars(ctx: CompareCtx, sm: Shape[], dm: Shape[], path: string): void {
  for (const cat of ["string", "number", "boolean"] as const) {
    const a = scalarSide(sm, cat);
    const b = scalarSide(dm, cat);
    if (!a || !b || b.free) continue;
    if (a.free) {
      const verb = ctx.response ? "returns" : "sends";
      ctx.out.push({
        rule: `web-api-${ctx.prefix}type`,
        field: path,
        message: `${ctx.who.src} ${verb} any ${cat} at ${fieldName(path)}, ${ctx.who.dst} only allows ${[...b.lits].map((v) => JSON.stringify(v)).join(" | ")}`,
      });
      continue;
    }
    const missing = [...a.lits].filter((v) => !b.lits.has(v));
    if (missing.length > 0) {
      ctx.out.push({
        rule: `web-api-${ctx.prefix}enum`,
        field: path,
        message: ctx.response
          ? `the kernel can return ${missing.map((v) => JSON.stringify(v)).join(", ")} at ${fieldName(path)}, the web type lacks it`
          : `the web may send ${missing.map((v) => JSON.stringify(v)).join(", ")} at ${fieldName(path)}, the kernel route does not accept it`,
      });
    }
    if (ctx.response && cat !== "boolean") {
      const stale = [...b.lits].filter((v) => !a.lits.has(v));
      if (stale.length > 0) {
        ctx.out.push({
          rule: "web-api-enum",
          field: path,
          message: `the web type lists ${stale.map((v) => JSON.stringify(v)).join(", ")} at ${fieldName(path)}, which the kernel never returns`,
        });
      }
    }
  }
}

function compareResponseObjects(
  ctx: CompareCtx,
  s: ObjectShape,
  d: ObjectShape,
  path: string,
  depth: number,
  skip?: string,
): void {
  for (const [name, wp] of d.props) {
    if (name === skip || wp.clientOnly) continue;
    const kp = s.props.get(name);
    const field = join(path, name);
    if (kp === undefined) {
      if (s.index !== undefined) walk(ctx, s.index, wp.shape, field, depth + 1);
      else {
        ctx.out.push({
          rule: "web-api-field-gone",
          field,
          message: `the web reads \`${field}\`, the kernel no longer returns it`,
          ...(wp.optional && wp.id !== undefined ? { optionalOf: wp.id } : {}),
        });
      }
      continue;
    }
    if (wp.id !== undefined) ctx.present.add(wp.id);
    walk(ctx, withOptional(kp), withOptional(wp), field, depth + 1);
  }
  if (d.index !== undefined) {
    for (const [name, kp] of s.props) {
      // an absent key is simply absent from a record
      if (!d.props.has(name)) walk(ctx, whenPresent(kp), d.index, join(path, name), depth + 1);
    }
    if (s.index) walk(ctx, s.index, d.index, join(path, "*"), depth + 1);
  }
}

function compareBodyObjects(
  ctx: CompareCtx,
  s: ObjectShape,
  d: ObjectShape,
  path: string,
  depth: number,
  skip?: string,
): void {
  for (const [name, wp] of s.props) {
    if (name === skip || wp.clientOnly) continue;
    const kp = d.props.get(name);
    const field = join(path, name);
    if (kp === undefined) {
      if (d.index !== undefined) walk(ctx, wp.shape, d.index, field, depth + 1);
      else {
        ctx.out.push({
          rule: "web-api-body-field",
          field,
          message: `the web sends \`${field}\`, the kernel route does not accept it`,
        });
      }
      continue;
    }
    walk(ctx, withOptional(wp), withOptional(kp), field, depth + 1);
  }
  for (const [name, kp] of d.props) {
    if (
      name === skip ||
      kp.optional ||
      members(kp.shape).some((m) => m.k === "undefined" || m.k === "any")
    )
      continue;
    if (!s.props.has(name) && s.index === undefined) {
      const field = join(path, name);
      ctx.out.push({
        rule: "web-api-body-required",
        field,
        message: `the kernel route requires \`${field}\`, the web type does not send it`,
      });
    }
  }
}

/** Response: every field the web reads must come from the kernel; body: every field sent must be accepted. */
function compareObjects(
  ctx: CompareCtx,
  s: ObjectShape,
  d: ObjectShape,
  path: string,
  depth: number,
  skip?: string,
): void {
  if (ctx.response) compareResponseObjects(ctx, s, d, path, depth, skip);
  else compareBodyObjects(ctx, s, d, path, depth, skip);
}

function compareDiscriminated(
  ctx: CompareCtx,
  so: Shape[],
  dob: Shape[],
  disc: string,
  path: string,
  depth: number,
): void {
  for (const dObj of dob) {
    const vals = litsOf(dObj, disc);
    const matches = so.filter((o) => litsOf(o, disc).some((v) => vals.includes(v)));
    if (matches.length === 0) {
      ctx.out.push(
        ctx.response
          ? {
              rule: "web-api-enum",
              field: join(path, disc),
              message: `the web type has a variant ${disc}: ${vals.map((v) => JSON.stringify(v)).join(" | ")}, which the kernel never returns`,
            }
          : {
              rule: "web-api-body-enum",
              field: join(path, disc),
              message: `the web may send ${disc}: ${vals.map((v) => JSON.stringify(v)).join(" | ")}, which the kernel route does not accept`,
            },
      );
      continue;
    }
    compareObjects(ctx, mergeObjects(matches), dObj as ObjectShape, path, depth, disc);
  }
  if (!ctx.response) return;
  const known = new Set(dob.flatMap((o) => litsOf(o, disc)));
  const extra = so.flatMap((o) => litsOf(o, disc)).filter((v) => !known.has(v));
  if (extra.length > 0) {
    ctx.out.push({
      rule: "web-api-enum",
      field: join(path, disc),
      message: `the kernel can return ${disc}: ${[...new Set(extra)].map((v) => JSON.stringify(v)).join(", ")}, the web type has no such variant`,
    });
  }
}

function walk(ctx: CompareCtx, s: Shape, d: Shape, path: string, depth: number): void {
  if (depth > 12 || s.k === "any" || d.k === "any") return;
  const sm = members(s);
  const dm = members(d);
  compareCategories(ctx, sm, dm, path);
  compareScalars(ctx, sm, dm, path);
  const sa = sm.filter((m) => m.k === "array");
  const da = dm.filter((m) => m.k === "array");
  if (sa.length > 0 && da.length > 0) {
    walk(
      ctx,
      union(sa.map((m) => (m as { of: Shape }).of)),
      union(da.map((m) => (m as { of: Shape }).of)),
      `${path}[]`,
      depth + 1,
    );
  }
  const so = sm.filter((m) => m.k === "object");
  const dob = dm.filter((m) => m.k === "object");
  if (so.length === 0 || dob.length === 0) return;
  const disc = discriminant(so, dob);
  if (disc !== undefined) {
    compareDiscriminated(ctx, so, dob, disc, path, depth);
    return;
  }
  compareObjects(ctx, mergeObjects(so), mergeObjects(dob), path, depth);
}

/**
 * Compares what one side produces (`src`) with what the other side's type accepts (`dst`).
 * `response`: the kernel produces, the web accepts (enum values are compared both ways, a web field
 * the kernel lacks is reported); otherwise the web sends a body and the kernel accepts it.
 */
export function compareShapes(
  src: Shape,
  dst: Shape,
  response: boolean,
  /** Fields of web object types some route returns (filled here; see {@link Mismatch.optionalOf}). */
  present: Set<number> = new Set(),
): Mismatch[] {
  const ctx: CompareCtx = {
    response,
    prefix: response ? "" : "body-",
    who: response
      ? { src: "the kernel", dst: "the web type" }
      : { src: "the web", dst: "the kernel route" },
    present,
    out: [],
  };
  walk(ctx, src, dst, "", 0);
  return ctx.out;
}
