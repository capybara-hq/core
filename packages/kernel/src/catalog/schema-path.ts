import type { ZodTypeAny } from "zod";

/** 不改变形状的包装（剥掉后看内层）。 */
const WRAPPERS = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "readonly",
  "catch",
  "nonoptional",
  "success",
]);

interface Def {
  type: string;
  innerType?: ZodTypeAny;
  in?: ZodTypeAny;
  getter?: () => ZodTypeAny;
  shape?: Record<string, ZodTypeAny>;
  catchall?: ZodTypeAny;
  valueType?: ZodTypeAny;
  options?: ZodTypeAny[];
  left?: ZodTypeAny;
  right?: ZodTypeAny;
}

const defOf = (s: ZodTypeAny) => (s as unknown as { _zod: { def: Def } })._zod.def;

function unwrap(
  s: ZodTypeAny,
  depth: number,
  visit?: (node: ZodTypeAny) => void,
): ZodTypeAny | undefined {
  let node = s;
  for (let i = 0; i < 50; i++) {
    visit?.(node);
    const d = defOf(node);
    if (WRAPPERS.has(d.type) && d.innerType) node = d.innerType;
    else if (d.type === "pipe" && d.in) node = d.in;
    else if (d.type === "lazy" && d.getter && depth < 20) node = d.getter();
    else return node;
  }
  return undefined;
}

/** Whether the Zod schema admits the template's editable path. */
export function schemaHasPath(schema: ZodTypeAny, segs: string[]): boolean {
  return schemaFields(schema, segs, 0).next().done === false;
}

/** The title shared by the endpoint field's titled alternatives, when available. */
export function schemaPathTitle(schema: ZodTypeAny, segs: string[]): string | undefined {
  let title: string | undefined;
  for (const field of schemaFields(schema, segs, 0)) {
    let name: string | undefined;
    unwrap(field, 0, (node) => {
      if (name) return;
      const metadata = node.meta()?.title;
      if (typeof metadata === "string") name = metadata.trim();
    });
    if (!name) continue;
    if (title !== undefined && title !== name) return undefined;
    title = name;
  }
  return title;
}

function* schemaFields(schema: ZodTypeAny, segs: string[], depth: number): Generator<ZodTypeAny> {
  if (depth > 40) return;
  const node = unwrap(schema, depth);
  if (!node) return;
  if (segs.length === 0) {
    yield schema;
    return;
  }
  const [head, ...rest] = segs as [string, ...string[]];
  const d = defOf(node);
  switch (d.type) {
    case "object": {
      const child = d.shape && Object.hasOwn(d.shape, head) ? d.shape[head] : undefined;
      if (child) yield* schemaFields(child, rest, depth + 1);
      else if (d.catchall && defOf(d.catchall).type !== "never") {
        yield* schemaFields(d.catchall, rest, depth + 1);
      }
      break;
    }
    case "record":
      if (d.valueType) yield* schemaFields(d.valueType, rest, depth + 1);
      break;
    case "union":
      for (const option of d.options ?? []) yield* schemaFields(option, segs, depth + 1);
      break;
    case "intersection":
      if (d.left) yield* schemaFields(d.left, segs, depth + 1);
      if (d.right) yield* schemaFields(d.right, segs, depth + 1);
      break;
  }
}
