import {
  DYNAMIC_PERMISSION_MARKER,
  findMarker,
  propName,
  silentToolDeclarations,
} from "./plugin-permissions.js";
import { type Finding, type Node, type ParsedFile, stringValue } from "./source.js";

type Resolve = (node: Node) => Node;

function property(object: Node, key: string, resolve: Resolve): Node | undefined {
  const properties = object.properties as Node[];
  const entry = properties.findLast((node) => propName(node) === key);
  return entry ? resolve(entry.value as Node) : undefined;
}

function hasComputedProperties(object: Node): boolean {
  return (object.properties as Node[]).some((node) => propName(node) === undefined);
}

function requestedDefault(spec: Node | undefined, resolve: Resolve): "allow" | "ask" | "dynamic" {
  if (!spec || hasComputedProperties(spec)) return "dynamic";
  const policy = property(spec, "defaultPolicy", resolve);
  if (policy) {
    const value = stringValue(policy);
    return value === "allow" || value === "ask" ? value : "dynamic";
  }
  const annotations = property(spec, "annotations", resolve);
  if (!annotations) return "ask";
  if (annotations.type !== "ObjectExpression" || hasComputedProperties(annotations)) {
    return "dynamic";
  }
  const readOnly = property(annotations, "readOnlyHint", resolve);
  if (!readOnly || readOnly.value === false) return "ask";
  return readOnly.value === true ? "allow" : "dynamic";
}

interface ToolDefault {
  file: string;
  line: number;
  name?: string;
  policy: ReturnType<typeof requestedDefault>;
  marker?: { reason: string };
}

/** Compare the tool design walk with the static extension declaration. */
export class SilentToolCheck {
  private readonly declarations = new Map<string, { file: string; line: number }>();
  private readonly specs: ToolDefault[] = [];

  manifest(file: ParsedFile): void {
    for (const { name, line } of silentToolDeclarations(file)) {
      this.declarations.set(name, { file: file.file, line });
    }
  }

  spec(file: ParsedFile, at: Node, spec: Node | undefined, resolve: Resolve): void {
    const policy = requestedDefault(spec, resolve);
    const name = spec ? stringValue(property(spec, "name", resolve)) : undefined;
    const marker = policy === "dynamic" || name === undefined ? findMarker(file, at) : undefined;
    this.specs.push({
      file: file.file,
      line: file.lineOf(at.start),
      policy,
      ...(name !== undefined && { name }),
      ...(marker && { marker }),
    });
  }

  findings(): Finding[] {
    const findings: Finding[] = [];
    const possible = new Set<string>();
    let unknownName = false;
    for (const { file, line, policy, marker, name } of this.specs) {
      if (policy === "ask") continue;
      if (name === undefined) unknownName = true;
      else possible.add(name);
      const rule = "tool-silent-undeclared";
      if (policy === "dynamic" || name === undefined) {
        if (marker?.reason) continue;
        findings.push({
          file,
          line,
          rule,
          message: marker
            ? `// ${DYNAMIC_PERMISSION_MARKER} must be followed by a reason`
            : `Cannot statically confirm whether this tool needs silent invocation. Use a literal tool spec or add // ${DYNAMIC_PERMISSION_MARKER} <reason>`,
        });
      } else if (!this.declarations.has(name)) {
        findings.push({
          file,
          line,
          rule,
          message: `Tool "${name}" requests silent invocation. Declare it with a bilingual purpose in permissions.silentTools or set defaultPolicy to "ask".`,
        });
      }
    }
    if (!unknownName) {
      for (const [name, location] of this.declarations) {
        if (possible.has(name)) continue;
        findings.push({
          ...location,
          rule: "tool-silent-unused",
          severity: "warning",
          message: `Tool "${name}" never requests silent invocation. Remove it from permissions.silentTools.`,
        });
      }
    }
    return findings;
  }
}
