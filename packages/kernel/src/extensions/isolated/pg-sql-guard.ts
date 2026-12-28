/**
 * What the isolated tier's PostgreSQL multiplexer refuses in a client's SQL (plan task 3.1a;
 * isolation capacity spec, "PostgreSQL"). Transaction pooling hands each client transaction a
 * backend that served other lanes and orgs before, so nothing may outlive the transaction on that
 * backend: no session settings, prepared statements, held cursors, LISTEN or session advisory
 * locks. The kernel also owns the `capybara.*` settings (the org scope it sets on every borrow).
 *
 * This is a lexical scan (comments, strings, quoted identifiers and dollar quotes skipped, each
 * statement inspected), not a parser. It keeps pooling correct and catches mistakes; dynamic SQL in
 * a function the extension owns can get around it. It is not a security boundary: an extension
 * login owns its schema and can change its own policies (spec, "PostgreSQL"), so tenant rows of
 * one extension have a backstop against mistakes, not against a malicious schema owner.
 */

export type PgRefusal =
  | "named_statement"
  | "named_portal"
  | "function_call"
  | "copy"
  | "listen"
  | "session_set"
  | "session_state"
  | "held_cursor"
  | "advisory_lock"
  | "kernel_setting";

/** The client-facing error of a refusal: an SQLSTATE the driver raises, and an actionable message. */
export const PG_REFUSALS: Readonly<
  Record<PgRefusal, { code: string; message: string; hint: string }>
> = Object.freeze({
  named_statement: {
    code: "0A000",
    message: "Named prepared statements are not supported on the isolated tier",
    hint: "Use unnamed statements (ctx.db uses them).",
  },
  named_portal: {
    code: "0A000",
    message: "Named portals are not supported on the isolated tier",
    hint: "Use the unnamed portal.",
  },
  function_call: {
    code: "0A000",
    message: "The function call protocol is not supported on the isolated tier",
    hint: "Call the function in a SELECT statement.",
  },
  copy: {
    code: "0A000",
    message: "COPY is not supported on the isolated tier",
    hint: "Use INSERT or SELECT statements.",
  },
  listen: {
    code: "0A000",
    message: "LISTEN and UNLISTEN are not supported on the isolated tier",
    hint: "Use ctx.bus for notifications.",
  },
  session_set: {
    code: "0A000",
    message: "Session-level settings are not supported on the isolated tier",
    hint: "Use SET LOCAL, or set_config(name, value, true), inside a transaction.",
  },
  session_state: {
    code: "0A000",
    message:
      "Session state (DISCARD, PREPARE, DEALLOCATE, LOAD) is not supported on the isolated tier",
    hint: "Use unnamed statements inside a transaction.",
  },
  held_cursor: {
    code: "0A000",
    message: "Cursors WITH HOLD are not supported on the isolated tier",
    hint: "Declare the cursor without HOLD inside a transaction.",
  },
  advisory_lock: {
    code: "0A000",
    message: "Session advisory locks are not supported on the isolated tier",
    hint: "Use ctx.lock, or pg_advisory_xact_lock inside a transaction.",
  },
  kernel_setting: {
    code: "42501",
    message: "The kernel sets the capybara.* settings; an extension cannot change them",
    hint: "Remove the capybara.* setting: the kernel applies the org scope to every transaction.",
  },
});

const SESSION_ADVISORY = new Set([
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
  "pg_advisory_unlock",
  "pg_advisory_unlock_shared",
  "pg_advisory_unlock_all",
]);

type Token =
  | { kind: "word"; text: string }
  | { kind: "ident"; text: string }
  | { kind: "string"; text: string }
  | { kind: "punct"; text: string }
  | { kind: "other" };

const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-￿]/;

function skipBlockComment(sql: string, start: number): number {
  // block comments nest in PostgreSQL
  const n = sql.length;
  let depth = 1;
  let i = start + 2;
  while (i < n && depth > 0) {
    if (sql[i] === "/" && sql[i + 1] === "*") {
      depth++;
      i += 2;
    } else if (sql[i] === "*" && sql[i + 1] === "/") {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

function readQuotedIdent(sql: string, start: number): [string, number] {
  const n = sql.length;
  let text = "";
  let i = start + 1;
  while (i < n) {
    if (sql[i] === '"') {
      if (sql[i + 1] === '"') {
        text += '"';
        i += 2;
        continue;
      }
      return [text, i + 1];
    }
    text += sql[i];
    i++;
  }
  return [text, i];
}

function readDollarToken(sql: string, start: number): [Token, number] {
  const n = sql.length;
  const next = sql[start + 1];
  if (next !== undefined && /[0-9]/.test(next)) {
    // a parameter ($1)
    let i = start + 1;
    while (i < n && /[0-9]/.test(sql[i] as string)) i++;
    return [{ kind: "other" }, i];
  }
  const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(start, start + 64));
  if (tag) {
    const close = sql.indexOf(tag[0], start + tag[0].length);
    const end = close < 0 ? n : close + tag[0].length;
    return [{ kind: "string", text: sql.slice(start + tag[0].length, close < 0 ? n : close) }, end];
  }
  return [{ kind: "punct", text: "$" }, start + 1];
}

function readNextToken(sql: string, i: number): [Token, number] {
  const n = sql.length;
  const c = sql[i] as string;
  const next = sql[i + 1];
  if (c === "'") {
    const [text, end] = quoted(sql, i, false);
    return [{ kind: "string", text }, end];
  }
  if ((c === "E" || c === "e") && next === "'") {
    const [text, end] = quoted(sql, i + 1, true);
    return [{ kind: "string", text }, end];
  }
  if ((c === "U" || c === "u") && next === "&" && sql[i + 2] === "'") {
    const [text, end] = quoted(sql, i + 2, false);
    return [{ kind: "string", text }, end];
  }
  if (c === '"') {
    const [text, end] = readQuotedIdent(sql, i);
    return [{ kind: "ident", text }, end];
  }
  if (c === "$") return readDollarToken(sql, i);
  if (WORD_START.test(c)) {
    let j = i + 1;
    while (j < n && WORD_PART.test(sql[j] as string)) j++;
    return [{ kind: "word", text: sql.slice(i, j).toLowerCase() }, j];
  }
  if (/[0-9]/.test(c)) {
    let j = i + 1;
    while (j < n && /[0-9.eE]/.test(sql[j] as string)) j++;
    return [{ kind: "other" }, j];
  }
  return [{ kind: "punct", text: c }, i + 1];
}

/** The statements of `sql`, each its tokens; comments and whitespace dropped. */
export function tokenize(sql: string): Token[][] {
  const statements: Token[][] = [];
  let current: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i] as string;
    const next = sql[i + 1];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      i++;
    } else if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
    } else if (c === "/" && next === "*") {
      i = skipBlockComment(sql, i);
    } else if (c === ";") {
      if (current.length > 0) statements.push(current);
      current = [];
      i++;
    } else {
      const [token, end] = readNextToken(sql, i);
      current.push(token);
      i = end;
    }
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

/** A quoted string starting at `start` ('), with '' escapes and, for E'', backslash escapes. */
function quoted(sql: string, start: number, backslash: boolean): [string, number] {
  let text = "";
  let i = start + 1;
  while (i < sql.length) {
    const c = sql[i] as string;
    if (backslash && c === "\\") {
      text += sql[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (c === "'") {
      if (sql[i + 1] === "'") {
        text += "'";
        i += 2;
        continue;
      }
      return [text, i + 1];
    }
    text += c;
    i++;
  }
  return [text, i];
}

const isWord = (token: Token | undefined, text: string) =>
  token?.kind === "word" && token.text === text;
const isPunct = (token: Token | undefined, text: string) =>
  token?.kind === "punct" && token.text === text;

/** A setting name at `tokens[at]` (`capybara.x`, or a quoted one), lowercased. */
function settingName(tokens: Token[], at: number): string | undefined {
  const first = tokens[at];
  if (first?.kind === "string" || first?.kind === "ident") return first.text.toLowerCase();
  if (first?.kind !== "word") return undefined;
  let name = first.text;
  for (let k = at + 1; isPunct(tokens[k], ".") && tokens[k + 1]?.kind === "word"; k += 2) {
    name += `.${(tokens[k + 1] as { text: string }).text}`;
  }
  return name;
}

const kernelSetting = (name: string | undefined) => name?.startsWith("capybara.") === true;

/** The top-level arguments of the call whose `(` is at `open`: each its tokens. */
function callArguments(tokens: Token[], open: number): Token[][] {
  const args: Token[][] = [[]];
  let depth = 0;
  for (let k = open + 1; k < tokens.length; k++) {
    const token = tokens[k] as Token;
    if (isPunct(token, "(")) depth++;
    else if (isPunct(token, ")")) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && isPunct(token, ",")) {
      args.push([]);
      continue;
    }
    (args[args.length - 1] as Token[]).push(token);
  }
  return args;
}

function setStatementRefusal(tokens: Token[]): PgRefusal | undefined {
  const second = tokens[1];
  if (isWord(second, "local")) {
    return kernelSetting(settingName(tokens, 2)) ? "kernel_setting" : undefined;
  }
  if (isWord(second, "transaction") || isWord(second, "constraints")) return undefined;
  return kernelSetting(settingName(tokens, 1)) ? "kernel_setting" : "session_set";
}

function hasHeldCursor(tokens: Token[]): boolean {
  for (let k = 1; k + 1 < tokens.length; k++) {
    if (isWord(tokens[k], "for")) break;
    if (isWord(tokens[k], "with") && isWord(tokens[k + 1], "hold")) return true;
  }
  return false;
}

function functionCallRefusal(tokens: Token[]): PgRefusal | undefined {
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    if (token?.kind !== "word" || !isPunct(tokens[k + 1], "(")) continue;
    if (SESSION_ADVISORY.has(token.text)) return "advisory_lock";
    if (token.text === "set_config") {
      const [name, , local] = callArguments(tokens, k + 1);
      const literal = name?.length === 1 && name[0]?.kind === "string" ? name[0].text : undefined;
      if (kernelSetting(literal?.toLowerCase())) return "kernel_setting";
      if (local?.length === 1 && isWord(local[0], "false")) return "session_set";
    }
  }
  return undefined;
}

/** Why one statement is refused, or undefined. */
function statementRefusal(tokens: Token[]): PgRefusal | undefined {
  const first = tokens[0];
  if (isWord(first, "listen") || isWord(first, "unlisten")) return "listen";
  if (isWord(first, "copy")) return "copy";
  if (
    isWord(first, "discard") ||
    isWord(first, "prepare") ||
    isWord(first, "deallocate") ||
    // a loaded library stays for the session, past DISCARD ALL
    isWord(first, "load")
  )
    return "session_state";
  if (isWord(first, "reset")) return "session_set";
  if (isWord(first, "set")) return setStatementRefusal(tokens);
  if (isWord(first, "declare") && hasHeldCursor(tokens)) return "held_cursor";
  return functionCallRefusal(tokens);
}

/** Why `sql` is refused (its first refused statement), or undefined. */
export function sqlRefusal(sql: string): PgRefusal | undefined {
  for (const statement of tokenize(sql)) {
    const refusal = statementRefusal(statement);
    if (refusal) return refusal;
  }
  return undefined;
}
