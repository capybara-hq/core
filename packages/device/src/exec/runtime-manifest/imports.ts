import { RuntimeManifestError } from "./format.js";

const STATIC_IMPORT =
  /(?:^|[;\s}])(?:import|export)\s*(?:[^'"`;]*?\sfrom\s*)?(["'])([^"'\n]+)\1|import\s*\(\s*(["'])([^"'\n]+)\3\s*\)/g;
const DYNAMIC_IMPORT = /import\s*\(/g;

/** Whether a `/` after `before` starts a regular expression rather than dividing. */
function regexMayStart(before: string): boolean {
  const t = before.trimEnd();
  if (t === "") return true;
  if (/[(,=:[!&|?{};+\-*%<>~^]$/.test(t)) return true;
  return /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(
    t,
  );
}

/**
 * Scans template literal text starting at a backtick or closing `}` of a substitution,
 * returning the next offset and whether a `${` substitution opened.
 */
function scanTemplate(source: string, start: number): { end: number; openedSub: boolean } {
  for (let j = start + 1; j < source.length; j++) {
    if (source[j] === "\\") j++;
    else if (source[j] === "`") return { end: j + 1, openedSub: false };
    else if (source[j] === "$" && source[j + 1] === "{") return { end: j + 2, openedSub: true };
  }
  throw new RuntimeManifestError(`Unterminated template at offset ${start}`);
}

/** Scans a regular expression literal starting at `/` and returns the index past its closing `/`. */
function scanRegex(source: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < source.length && (source[j] !== "/" || inClass)) {
    if (source[j] === "\n")
      throw new RuntimeManifestError(`Unterminated regular expression at offset ${start}`);
    if (source[j] === "[") inClass = true;
    else if (source[j] === "]") inClass = false;
    j += source[j] === "\\" ? 2 : 1;
  }
  return j + 1;
}

/** Scans a single- or double-quoted string literal and returns the index past its closing quote. */
function scanString(source: string, start: number, quote: string): number {
  let j = start + 1;
  while (j < source.length && source[j] !== quote) {
    if (source[j] === "\n")
      throw new RuntimeManifestError(`Unterminated string at offset ${start}`);
    j += source[j] === "\\" ? 2 : 1;
  }
  return j + 1;
}

/**
 * One pass over module text: `uncommented` drops comments (a commented import loads nothing) and
 * `code` also empties quoted strings (text that only mentions an import). Template literals stay
 * code: a template run as code elsewhere, like the worker bootstrap, must be declared. A quote
 * left open at the end of a line is refused rather than guessed.
 */
function lex(source: string): { uncommented: string; code: string } {
  let uncommented = "";
  let code = "";
  let i = 0;
  // brace depths of open template substitutions; template text itself is kept verbatim (and so
  // still counted), only `${…}` is lexed as code
  const templates: number[] = [];
  let depth = 0;
  const copy = (text: string, asCode = text) => {
    uncommented += text;
    code += asCode;
  };
  const consumeTemplate = () => {
    const { end, openedSub } = scanTemplate(source, i);
    copy(source.slice(i, end));
    if (openedSub) templates.push(depth);
    i = end;
  };
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "`") {
      consumeTemplate();
    } else if (c === "}" && templates.length && templates[templates.length - 1] === depth) {
      templates.pop();
      consumeTemplate();
    } else if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (c === "/" && regexMayStart(code)) {
      // a regular expression literal: copied whole (its quotes and slashes are not code)
      const end = scanRegex(source, i);
      copy(source.slice(i, end), "/regex/");
      i = end;
    } else if (c === '"' || c === "'") {
      const end = scanString(source, i, c);
      copy(source.slice(i, end), '""');
      i = end;
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      copy(c);
      i++;
    }
  }
  return { uncommented, code };
}

/** The specifiers a module imports; a dynamic import that is not a literal cannot be enumerated. */
export function moduleImports(
  source: string,
  name: string,
  known: readonly string[] = [],
): string[] {
  for (const expression of known) {
    if (!source.includes(expression))
      throw new RuntimeManifestError(`${name} no longer has its known import ${expression}`);
    source = source.split(expression).join("");
  }
  let lexed: ReturnType<typeof lex>;
  try {
    lexed = lex(source);
  } catch (e) {
    throw new RuntimeManifestError(`${name}: ${(e as Error).message}`);
  }
  const { uncommented, code } = lexed;
  const literal = [...uncommented.matchAll(STATIC_IMPORT)].map((m) => (m[2] ?? m[4]) as string);
  const dynamicLiteral = [...code.matchAll(/import\s*\(\s*""\s*\)/g)].length;
  if ([...code.matchAll(DYNAMIC_IMPORT)].length !== dynamicLiteral)
    throw new RuntimeManifestError(`${name} has a dynamic import that cannot be enumerated`);
  return literal;
}

/**
 * The top-level modules a Python source imports (`import a, b.c as d`, `from x import y`, at any
 * indentation; relative imports have none to resolve).
 */
export function pythonImports(source: string): string[] {
  const out = new Set<string>();
  for (const line of source.split("\n")) {
    const from = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s/.exec(line);
    if (from) out.add(from[1] as string);
    const plain = /^\s*import\s+([\w.,\s]+?)\s*(?:#.*)?$/.exec(line);
    if (plain)
      for (const part of (plain[1] as string).split(",")) {
        const name = part
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim();
        if (name && /^[A-Za-z_][\w.]*$/.test(name)) out.add(name);
      }
  }
  return [...out].sort();
}
