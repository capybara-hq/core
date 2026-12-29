/**
 * 迁移 SQL 的静态切分与「破坏性语句」判断（`tools/checks` 的迁移检查与插件包审阅共用）。
 * 纯函数，不连库。迁移只做扩展：删表 / 删列、TRUNCATE、DELETE、RENAME、改列类型都算破坏性。
 */

export type SqlStatement = {
  text: string;
  line: number;
  /** Source range from the first token through the terminator, if present. */
  startOffset: number;
  endOffset: number;
  /** 语句里美元引用字符串的原文（不含定界符），按出现顺序；`DO $$ … $$` 的块体在这里。 */
  bodies: string[];
  /**
   * 语句里双引号标识符的内容（`""` 已还原为 `"`），按出现顺序；`text` 里对应位置是 `""`。
   */
  quoted: string[];
};

interface ScanResult {
  next: number;
  lines: number;
  content?: string;
}

function scanBlockComment(src: string, start: number): ScanResult {
  let depth = 1;
  let i = start + 2;
  let lines = 0;
  while (i < src.length && depth > 0) {
    if (src.startsWith("/*", i)) {
      depth++;
      i += 2;
    } else if (src.startsWith("*/", i)) {
      depth--;
      i += 2;
    } else {
      if (src[i] === "\n") lines++;
      i++;
    }
  }
  return { next: i, lines };
}

function scanQuoted(src: string, start: number, quote: "'" | '"'): ScanResult {
  let i = start + 1;
  let lines = 0;
  const from = i;
  while (i < src.length) {
    if (src[i] === quote && src[i + 1] === quote) i += 2;
    else if (src[i] === quote) break;
    else {
      if (src[i] === "\n") lines++;
      i++;
    }
  }
  const content = src.slice(from, Math.min(i, src.length));
  return { next: i + 1, lines, content };
}

function scanDollarQuoted(src: string, start: number): ScanResult | undefined {
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(start));
  if (!m) return undefined;
  const tag = m[0];
  const end = src.indexOf(tag, start + tag.length);
  const stop = end === -1 ? src.length : end + tag.length;
  let lines = 0;
  for (let k = start; k < stop; k++) if (src[k] === "\n") lines++;
  return {
    next: stop,
    lines,
    content: src.slice(start + tag.length, end === -1 ? src.length : end),
  };
}

/**
 * Splits SQL into statements. Ignores `;` and keywords inside `--` line comments, block comments,
 * single-quoted strings (including `''` escapes), and dollar-quoted strings: comments are dropped,
 * and string / dollar-quote / double-quoted identifier contents are blanked out (dollar-quote
 * bodies are saved in `bodies`, and double-quoted identifiers in `quoted`).
 * `line` is the 1-based line number of the statement's first token.
 */
export function splitSqlStatements(src: string): SqlStatement[] {
  const out: SqlStatement[] = [];
  let text = "";
  let line = 1;
  let startLine = 0;
  let startOffset = 0;
  let bodies: string[] = [];
  let quoted: string[] = [];
  let i = 0;
  const push = (chunk: string) => {
    if (startLine === 0 && chunk.trim() !== "") {
      startLine = line;
      startOffset = i;
    }
    text += chunk;
  };
  const flush = (endOffset: number) => {
    if (text.trim() !== "") {
      out.push({
        text: text.replace(/\s+/g, " ").trim(),
        line: startLine,
        startOffset,
        endOffset,
        bodies,
        quoted,
      });
    }
    text = "";
    startLine = 0;
    bodies = [];
    quoted = [];
  };
  while (i < src.length) {
    const c = src[i] as string;
    const two = src.slice(i, i + 2);
    if (two === "--") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (two === "/*") {
      const scan = scanBlockComment(src, i);
      line += scan.lines;
      i = scan.next;
      push(" ");
      continue;
    }
    if (c === "'") {
      push("'");
      const scan = scanQuoted(src, i, "'");
      line += scan.lines;
      i = scan.next;
      push("'");
      continue;
    }
    if (c === '"') {
      push('"');
      const scan = scanQuoted(src, i, '"');
      quoted.push((scan.content ?? "").replaceAll('""', '"'));
      line += scan.lines;
      i = scan.next;
      push('"');
      continue;
    }
    if (c === "$") {
      const scan = scanDollarQuoted(src, i);
      if (scan) {
        push("$$");
        bodies.push(scan.content ?? "");
        line += scan.lines;
        i = scan.next;
        continue;
      }
    }
    if (c === ";") {
      flush(i + 1);
      i++;
      continue;
    }
    push(c);
    if (c === "\n") line++;
    i++;
  }
  flush(src.length);
  return out;
}

/**
 * 语句（{@link splitSqlStatements} 的 text）是否为破坏性语句：DROP TABLE / SCHEMA、ALTER TABLE … DROP [COLUMN]
 * 列（DROP NOT NULL / DEFAULT / EXPRESSION / IDENTITY / CONSTRAINT 不算）、TRUNCATE、DELETE FROM、RENAME、改列类型。
 */
export function isDestructiveSql(t: string): boolean {
  if (/^ALTER\s+TABLE\b/i.test(t)) {
    for (const m of t.matchAll(
      /\bDROP\s+(COLUMN\s+)?(IF\s+EXISTS\s+)?(NOT\s+NULL\b|DEFAULT\b|EXPRESSION\b|IDENTITY\b|CONSTRAINT\b|\S+)/gi,
    )) {
      const kw = (m[3] ?? "").toUpperCase();
      if (!m[1] && /^(NOT\s+NULL|DEFAULT|EXPRESSION|IDENTITY|CONSTRAINT)$/.test(kw)) continue;
      return true;
    }
  }
  return (
    /^DROP\s+(?:TABLE|SCHEMA)\b/i.test(t) ||
    /^TRUNCATE\b/i.test(t) ||
    /^DELETE\s+FROM\b/i.test(t) ||
    /\bRENAME\b/i.test(t) ||
    /\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(t)
  );
}

/**
 * `DO` 块体（PL/pgSQL，{@link SqlStatement.bodies}）里是否有破坏性语句：块体按 `;` 切开后，从每个
 * `ALTER` / `DROP` / `TRUNCATE` / `DELETE` 关键字起按 {@link isDestructiveSql} 判断（块体以 `BEGIN` / `IF … THEN`
 * 开头，关键字不在语句首）。嵌套的美元引用一并检查。
 */
export function isDestructiveBody(body: string): boolean {
  for (const st of splitSqlStatements(body)) {
    if (/\bRENAME\b/i.test(st.text)) return true;
    for (const m of st.text.matchAll(/\b(?:ALTER|DROP|TRUNCATE|DELETE)\b/gi)) {
      if (isDestructiveSql(st.text.slice(m.index ?? 0))) return true;
    }
    if (st.bodies.some(isDestructiveBody)) return true;
  }
  return false;
}

/** 一段迁移 SQL 里的破坏性语句（行号 1 基，语句已压成一行）。 */
export function destructiveStatements(sql: string): SqlStatement[] {
  return splitSqlStatements(sql).filter((s) => isDestructiveSql(s.text));
}

/** Staging shares A's schema. Accept only simple additive DDL with literal defaults.
 * The splitter masks quoted identifiers and strings. Reject escape and dollar syntax
 * before splitting so opaque code or different string boundaries cannot hide another action.
 */
export function isStagedExpansion(
  source: string,
  created: Set<string>,
  existing: ReadonlySet<string>,
  plan: { create: Map<string, number>; index: Set<string> },
): boolean {
  if (/[\\$]/.test(source)) return false;
  // Only unqualified names in the extension schema can establish an index target.
  // Never conflate the splitter’s masked quoted identifiers or PostgreSQL-truncated names.
  const relation = (name: string, quoted: string | undefined) => {
    const value = name === '""' ? quoted : name.toLowerCase();
    return value && /^[a-z_][a-z_0-9]{0,62}$/i.test(value) ? value : undefined;
  };
  return splitSqlStatements(source).every(({ text, quoted, startOffset }) => {
    const create = /^CREATE TABLE IF NOT EXISTS (?:[\w"]+\.)?[\w"]+ *\((.+)\)$/i.exec(text);
    if (create) {
      const name = /^CREATE TABLE IF NOT EXISTS ([\w"]+) *\(/i.exec(text)?.[1];
      const table = name && relation(name, quoted[0]);
      if (table && !existing.has(table) && !created.has(table)) {
        created.add(table);
        plan.create.set(table, startOffset);
      }
      return (
        create[1]
          ?.split(",")
          .every((column) =>
            /^\S+ (?:bigint|int|integer|smallint|text|uuid|boolean|jsonb?|bytea|date|timestamp|timestamptz|numeric|serial|bigserial)(?: PRIMARY KEY| NOT NULL| NULL)?$/i.test(
              column.trim(),
            ),
          ) === true
      );
    }
    const index =
      /^CREATE INDEX IF NOT EXISTS ([\w"]+) ON ([\w"]+) *\([\w"]+(?:, *[\w"]+)*\)$/i.exec(text);
    if (index?.[2]) {
      const table = relation(index[2], quoted[index[1] === '""' ? 1 : 0]);
      if (!table || !created.has(table)) return false;
      plan.index.add(table);
      return true;
    }
    const add =
      /^ALTER TABLE (?:[\w"]+\.)?[\w"]+ ADD COLUMN (?:IF NOT EXISTS )?[\w"]+ (?:bigint|int|integer|smallint|text|uuid|boolean|jsonb?|bytea|date|timestamp|timestamptz|numeric)(.*)$/i.exec(
        text,
      );
    if (!add) return false;
    const tail = add[1] ?? "";
    return (
      /^(?: NULL)?$/i.test(tail) ||
      /^(?: NOT NULL)? DEFAULT (?:true|false|-?\d+(?:\.\d+)?|'')(?: NOT NULL)?$/i.test(tail)
    );
  });
}
