import type { ParsedCommand, Redirect, SimpleCommand } from "../types.js";
import { baseName, isUnresolvedDynamic, nonOptionArgs } from "./cli-args.js";
import {
  type DetailedParse,
  type Invocation,
  NEVER_PREFIX,
  type ParseFailure,
  type ParseSuccess,
  RESERVED_WORDS,
  SHELL_PROGRAMS,
} from "./constants.js";
import { skipSudoOptions, stripNeutral, type WrapperScript, wrapperScript } from "./invocations.js";

type Op = "|" | "&&" | "||" | ";" | "&" | "\n" | ">" | ">>" | "<" | ">&" | "<&" | "<<";

interface WordToken {
  kind: "word";
  value: string;
  /** A substitution or a variable: the word's value is not literally known. */
  dynamic: boolean;
  /** Commands found inside `$(...)` / backticks in this word. */
  subs: SimpleCommand[][];
}

interface OpToken {
  kind: "op";
  op: Op;
}

type Token = WordToken | OpToken;

/** Operators the tokenizer recognizes, longest first (`&>` and `>&` are different). */
const OPERATORS: ReadonlyArray<readonly [string, Op]> = [
  ["&&", "&&"],
  ["||", "||"],
  ["&>>", ">>"],
  ["&>", ">"],
  [">>", ">>"],
  ["<<-", "<<"],
  ["<<", "<<"],
  [">&", ">&"],
  ["<&", "<&"],
  [">|", ">"],
  ["|&", "|"],
  [";;", ";"],
  [";", ";"],
  ["|", "|"],
  ["&", "&"],
  [">", ">"],
  ["<", "<"],
];

const WORD_END = new Set([" ", "\t", "\n", "\r", "|", "&", ";", "<", ">", "(", ")"]);

const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isAlphaNum = (c: string): boolean => /[A-Za-z0-9]/.test(c);

const MAX_SUB_DEPTH = 3;

/** The public parser: the parsed command, or null when the tokenizer is not confident. */
export function parseCommand(command: string): ParsedCommand | null {
  const parsed = parseDetailed(command);
  return parsed.ok ? { commands: parsed.value } : null;
}

export function parseDetailed(command: string): DetailedParse {
  const raw = parseRaw(command, 0);
  if (!raw.ok) return raw;
  const unwrapped = unwrapOneLevel(raw.value);
  if (!unwrapped.ok) return unwrapped;
  const dynamic = rejectDynamicPaths(unwrapped.value);
  if (!dynamic.ok) return dynamic;
  const obfuscated = rejectObfuscation(unwrapped.value);
  if (!obfuscated.ok) return obfuscated;
  return { ok: true, value: unwrapped.value };
}

function parseRaw(command: string, depth: number): DetailedParse {
  if (depth > MAX_SUB_DEPTH) return { ok: false, unsure: "nested command substitution" };
  const tokenized = tokenize(command, depth);
  if (!tokenized.ok) return tokenized;
  return buildCommands(tokenized.value);
}

/** Skip a leading file-descriptor number (`2>`, `2>>`, `2>&1`) when followed by `<` or `>`. */
function skipFdPrefix(text: string, i: number): number | null {
  let j = i;
  while (j < text.length && isDigit(text[j] as string)) j += 1;
  return text[j] === ">" || text[j] === "<" ? j : null;
}

function pushOperatorToken(
  text: string,
  i: number,
  operator: { text: string; op: Op },
  tokens: Token[],
): string | null {
  if (operator.text === "<<" || operator.text === "<<-") {
    tokens.push({ kind: "op", op: ";" });
    return "heredoc";
  }
  if ((operator.op === "<" || operator.op === ">") && text[i + operator.text.length] === "(") {
    // `cat <(env)` / `tee >(…)` is a process substitution: its command output feeds this one.
    // The tokenizer does not model it, and reading it as a redirect to a file named `env` would
    // let a credential producer print without review.
    tokens.push({ kind: "op", op: ";" });
    return "process substitution";
  }
  tokens.push({ kind: "op", op: operator.op });
  return null;
}

function skipComment(text: string, i: number): number {
  let j = i;
  while (j < text.length && text[j] !== "\n") j += 1;
  return j;
}

function skipTrivia(text: string, i: number, tokens: Token[]): number | null {
  const c = text[i] as string;
  if (c === " " || c === "\t") return i + 1;
  if (c === "\r" || c === "\n") {
    tokens.push({ kind: "op", op: "\n" });
    return i + (c === "\r" && text[i + 1] === "\n" ? 2 : 1);
  }
  if (c === "#") return skipComment(text, i);
  return isDigit(c) ? skipFdPrefix(text, i) : null;
}

function tokenize(text: string, depth: number): ParseSuccess<Token[]> | ParseFailure {
  const tokens: Token[] = [];
  let unsure: string | null = null;
  let i = 0;

  while (i < text.length) {
    const afterTrivia = skipTrivia(text, i, tokens);
    if (afterTrivia !== null) {
      i = afterTrivia;
      continue;
    }
    const operator = matchOperator(text, i);
    if (operator !== null) {
      const opUnsure = pushOperatorToken(text, i, operator, tokens);
      if (opUnsure !== null) unsure ??= opUnsure;
      i += operator.text.length;
      continue;
    }
    const word = readWord(text, i, depth);
    if (!word.ok) {
      unsure ??= word.unsure;
      break;
    }
    if (word.value === null) {
      // A stray `(`, `)`, `{` or `}`: a group boundary, not a word.
      i += 1;
      continue;
    }
    tokens.push(word.value.token);
    i = word.value.end;
  }

  if (unsure !== null) return { ok: false, unsure };
  return { ok: true, value: tokens };
}

function matchOperator(text: string, at: number): { text: string; op: Op } | null {
  for (const [needle, op] of OPERATORS) {
    if (text.startsWith(needle, at)) return { text: needle, op };
  }
  return null;
}

type WordRead =
  | { ok: true; value: { token: WordToken; end: number } | null }
  | { ok: false; unsure: string };

interface WordPiece {
  text: string;
  dynamic: boolean;
  subs: SimpleCommand[][];
  end: number;
}

function readWordBackslash(text: string, i: number): ParseSuccess<WordPiece> | ParseFailure {
  const next = text[i + 1];
  if (next === undefined) return { ok: false, unsure: "trailing backslash" };
  if (next === "\n") return { ok: true, value: { text: "", dynamic: false, subs: [], end: i + 2 } };
  if (isAlphaNum(next)) return { ok: false, unsure: "backslash obfuscation" };
  return { ok: true, value: { text: next, dynamic: false, subs: [], end: i + 2 } };
}

function readWordDollar(
  text: string,
  i: number,
  depth: number,
): ParseSuccess<WordPiece> | ParseFailure {
  const next = text[i + 1];
  if (next === "'") {
    const ansi = readAnsiCQuoted(text, i + 2);
    if (!ansi.ok) return ansi;
    return {
      ok: true,
      value: { text: ansi.value.text, dynamic: false, subs: [], end: ansi.value.end },
    };
  }
  if (next === "(") {
    const sub = readSubstitution(text, i, depth);
    if (!sub.ok) return sub;
    return {
      ok: true,
      value: {
        text: `$(${sub.value.source})`,
        dynamic: true,
        subs: [sub.value.commands],
        end: sub.value.end,
      },
    };
  }
  const dynamic = next === "{" || isAlphaNum(next ?? "");
  return { ok: true, value: { text: "$", dynamic, subs: [], end: i + 1 } };
}

function readWordPiece(
  text: string,
  i: number,
  depth: number,
): ParseSuccess<WordPiece> | ParseFailure {
  const c = text[i] as string;
  if (c === "'") {
    const close = text.indexOf("'", i + 1);
    if (close < 0) return { ok: false, unsure: "unterminated single quote" };
    return {
      ok: true,
      value: { text: text.slice(i + 1, close), dynamic: false, subs: [], end: close + 1 },
    };
  }
  if (c === '"') return readDoubleQuoted(text, i + 1, depth);
  if (c === "$") return readWordDollar(text, i, depth);
  if (c === "`") {
    const sub = readBacktick(text, i, depth);
    if (!sub.ok) return sub;
    return {
      ok: true,
      value: {
        text: `$(${sub.value.source})`,
        dynamic: true,
        subs: [sub.value.commands],
        end: sub.value.end,
      },
    };
  }
  if (c === "\\") return readWordBackslash(text, i);
  return { ok: true, value: { text: c, dynamic: false, subs: [], end: i + 1 } };
}

function readWord(text: string, start: number, depth: number): WordRead {
  let i = start;
  let value = "";
  let dynamic = false;
  const subs: SimpleCommand[][] = [];
  let started = false;

  while (i < text.length) {
    const c = text[i] as string;
    if (WORD_END.has(c)) break;
    started = true;
    const piece = readWordPiece(text, i, depth);
    if (!piece.ok) return piece;
    value += piece.value.text;
    dynamic ||= piece.value.dynamic;
    subs.push(...piece.value.subs);
    i = piece.value.end;
  }

  if (!started) return { ok: true, value: null };
  return { ok: true, value: { token: { kind: "word", value, dynamic, subs }, end: i } };
}

function readDoubleQuotedBackslash(
  text: string,
  i: number,
): ParseSuccess<{ text: string; end: number }> | ParseFailure {
  const next = text[i + 1];
  if (next === undefined) return { ok: false, unsure: "unterminated double quote" };
  if (next === "\n") return { ok: true, value: { text: "", end: i + 2 } };
  if (next === "$" || next === "`" || next === '"' || next === "\\") {
    return { ok: true, value: { text: next, end: i + 2 } };
  }
  return { ok: true, value: { text: `\\${next}`, end: i + 2 } };
}

function readDoubleQuotedPiece(
  text: string,
  i: number,
  depth: number,
): ParseSuccess<WordPiece> | ParseFailure {
  const c = text[i] as string;
  if (c === "\\") {
    const esc = readDoubleQuotedBackslash(text, i);
    if (!esc.ok) return esc;
    return {
      ok: true,
      value: { text: esc.value.text, dynamic: false, subs: [], end: esc.value.end },
    };
  }
  if (c === "$" && text[i + 1] === "(") {
    const sub = readSubstitution(text, i, depth);
    if (!sub.ok) return sub;
    return {
      ok: true,
      value: {
        text: `$(${sub.value.source})`,
        dynamic: true,
        subs: [sub.value.commands],
        end: sub.value.end,
      },
    };
  }
  if (c === "`") {
    const sub = readBacktick(text, i, depth);
    if (!sub.ok) return sub;
    return {
      ok: true,
      value: {
        text: `$(${sub.value.source})`,
        dynamic: true,
        subs: [sub.value.commands],
        end: sub.value.end,
      },
    };
  }
  const dynamic = c === "$" && (text[i + 1] === "{" || isAlphaNum(text[i + 1] ?? ""));
  return { ok: true, value: { text: c, dynamic, subs: [], end: i + 1 } };
}

function readDoubleQuoted(
  text: string,
  start: number,
  depth: number,
): ParseSuccess<WordPiece> | ParseFailure {
  let i = start;
  let out = "";
  let dynamic = false;
  const subs: SimpleCommand[][] = [];

  while (i < text.length) {
    if (text[i] === '"') return { ok: true, value: { text: out, dynamic, subs, end: i + 1 } };
    const piece = readDoubleQuotedPiece(text, i, depth);
    if (!piece.ok) return piece;
    out += piece.value.text;
    dynamic ||= piece.value.dynamic;
    subs.push(...piece.value.subs);
    i = piece.value.end;
  }
  return { ok: false, unsure: "unterminated double quote" };
}

function readAnsiCQuoted(
  text: string,
  start: number,
): ParseSuccess<{ text: string; end: number }> | ParseFailure {
  let i = start;
  let out = "";
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "'") return { ok: true, value: { text: out, end: i + 1 } };
    if (c === "\\") {
      const next = text[i + 1];
      if (next === undefined) return { ok: false, unsure: "unterminated ANSI-C quote" };
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "r") out += "\r";
      else if (next === "\\") out += "\\";
      else if (next === "'") out += "'";
      else if (next === '"') out += '"';
      else return { ok: false, unsure: "ANSI-C escape obfuscation" };
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return { ok: false, unsure: "unterminated ANSI-C quote" };
}

function skipSingleQuotedInSub(text: string, start: number): number {
  const close = text.indexOf("'", start + 1);
  return close < 0 ? text.length : close + 1;
}

function skipDoubleQuotedInSub(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') return i + 1;
    i += 1;
  }
  return text.length;
}

function readSubstitution(
  text: string,
  at: number,
  depth: number,
): ParseSuccess<{ commands: SimpleCommand[]; end: number; source: string }> | ParseFailure {
  // `at` points at `$`, `text[at + 1] === "("`.
  let i = at + 1;
  let nested = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'") {
      i = skipSingleQuotedInSub(text, i);
      continue;
    }
    if (c === '"') {
      i = skipDoubleQuotedInSub(text, i);
      continue;
    }
    if (c === "(") {
      nested += 1;
      i += 1;
      continue;
    }
    if (c === ")") {
      nested -= 1;
      if (nested === 0) {
        const inner = text.slice(at + 2, i);
        const parsed = parseRaw(inner, depth + 1);
        if (!parsed.ok)
          return { ok: false, unsure: `unparseable command substitution: ${parsed.unsure}` };
        return { ok: true, value: { commands: parsed.value, end: i + 1, source: inner } };
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return { ok: false, unsure: "unterminated command substitution" };
}

function readBacktick(
  text: string,
  at: number,
  depth: number,
): ParseSuccess<{ commands: SimpleCommand[]; end: number; source: string }> | ParseFailure {
  let i = at + 1;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") {
      const inner = text.slice(at + 1, i);
      const parsed = parseRaw(inner, depth + 1);
      if (!parsed.ok)
        return { ok: false, unsure: `unparseable command substitution: ${parsed.unsure}` };
      return { ok: true, value: { commands: parsed.value, end: i + 1, source: inner } };
    }
    i += 1;
  }
  return { ok: false, unsure: "unterminated command substitution" };
}

function buildCommands(tokens: Token[]): DetailedParse {
  const commands: SimpleCommand[] = [];
  let argv: string[] = [];
  let redirects: Redirect[] = [];
  let subs: SimpleCommand[] = [];
  let pending: { op: Redirect["op"] } | null = null;
  let pendingDup: ">&" | "<&" | null = null;
  let pipeline = 0;

  const flush = (): void => {
    for (const sub of subs) sub.pipeline = pipeline;
    commands.push(...subs);
    if (argv.length > 0 || redirects.length > 0) commands.push({ argv, redirects, pipeline });
    argv = [];
    redirects = [];
    subs = [];
    pending = null;
    pendingDup = null;
  };

  for (const token of tokens) {
    if (token.kind === "op") {
      if (token.op === ">" || token.op === ">>" || token.op === "<") {
        pending = { op: token.op };
        continue;
      }
      if (token.op === ">&" || token.op === "<&") {
        pendingDup = token.op;
        continue;
      }
      flush();
      if (token.op !== "|") pipeline += 1;
      continue;
    }
    if (pendingDup !== null) {
      // `2>&1` / `>&-` duplicate or close a descriptor; `echo x >& file` is `&> file`, a write.
      pendingDup = null;
      if (/^\d+$/.test(token.value) || token.value === "-") continue;
      redirects.push({ op: ">", target: token.value });
      continue;
    }
    if (pending !== null) {
      redirects.push({ op: pending.op, target: token.value });
      pending = null;
      continue;
    }
    argv.push(token.value);
    for (const group of token.subs) subs.push(...group);
  }

  if (pending !== null) return { ok: false, unsure: "redirection without a target" };
  flush();
  return { ok: true, value: commands };
}

/* -------------------------------------------------------------------------------------------- *
 * Wrapper unwrapping and obfuscation / dynamic-path rejections
 * -------------------------------------------------------------------------------------------- */

function isDynamicScript(script: string): boolean {
  return script.includes("$(") || script.includes("`") || /\$\{?[A-Za-z_]/.test(script);
}

function findCommandWrapper(
  command: SimpleCommand,
): { inv: Invocation | null; wrapper: WrapperScript } | null {
  const inv = stripNeutral(command.argv);
  let wrapper = inv === null ? null : wrapperScript(inv);
  if (wrapper === null && inv !== null && ["sudo", "doas", "pkexec"].includes(inv.program)) {
    // `sudo bash -c '...'`: the wrapper is behind the privilege command.
    const inner = stripNeutral(skipSudoOptions(inv.args));
    if (inner !== null) wrapper = wrapperScript(inner);
  }
  return wrapper === null ? null : { inv, wrapper };
}

function hasNestedWrapper(commands: SimpleCommand[]): boolean {
  return commands.some((nested) => {
    const nestedInv = stripNeutral(nested.argv);
    return nestedInv !== null && wrapperScript(nestedInv) !== null;
  });
}

function expandWrappedCommand(
  command: SimpleCommand,
  inv: Invocation | null,
  wrapper: WrapperScript,
  block: number,
): DetailedParse {
  if (isDynamicScript(wrapper.script)) {
    return { ok: false, unsure: "a shell wrapper runs a dynamic script" };
  }
  const inner = parseRaw(wrapper.script, 1);
  if (!inner.ok)
    return { ok: false, unsure: `a shell wrapper's script is unparseable: ${inner.unsure}` };
  if (hasNestedWrapper(inner.value)) return { ok: false, unsure: "nested shell wrapper" };

  // Keep the script's own pipes apart from the rest of the line (a unique block per wrapper),
  // and remember that the wrapper's stdout feeds its outer pipeline.
  for (const nested of inner.value) {
    nested.pipeline = block * 1_000_000 + nested.pipeline;
    nested.flow = command.pipeline;
    nested.block = block;
  }
  const expanded: SimpleCommand[] = [];
  if (inv !== null && ["su", "sudo", "doas", "pkexec"].includes(inv.program)) {
    // Keep the privilege command itself so the `ask.sudo` rule still sees it.
    expanded.push({ argv: [inv.program], redirects: [], pipeline: command.pipeline });
  }
  if (inner.value.length === 0) {
    expanded.push({ ...command, argv: command.argv.slice(0, 1) });
    return { ok: true, value: expanded };
  }
  const first = inner.value[0] as SimpleCommand;
  first.redirects = [...first.redirects, ...command.redirects];
  for (const nested of inner.value) {
    expanded.push(nested.wrapper === undefined ? { ...nested, wrapper: wrapper.kind } : nested);
  }
  return { ok: true, value: expanded };
}

function unwrapOneLevel(commands: SimpleCommand[]): DetailedParse {
  const out: SimpleCommand[] = [];
  let wrapperBlock = 0;
  for (const command of commands) {
    const found = findCommandWrapper(command);
    if (found === null) {
      out.push(command);
      continue;
    }
    const expanded = expandWrappedCommand(command, found.inv, found.wrapper, wrapperBlock);
    if (!expanded.ok) return expanded;
    wrapperBlock += 1;
    out.push(...expanded.value);
  }
  return { ok: true, value: out };
}

const DECODER_PROGRAMS: ReadonlySet<string> = new Set(["base64", "base32", "xxd", "uudecode"]);
const EXTRA_INTERPRETERS: ReadonlySet<string> = new Set([
  "python",
  "python3",
  "node",
  "perl",
  "ruby",
  "php",
  "eval",
]);

function isInterpreterProgram(program: string): boolean {
  return SHELL_PROGRAMS.has(program) || EXTRA_INTERPRETERS.has(program);
}

function checkPipelineObfuscation(list: SimpleCommand[]): ParseFailure | null {
  for (let i = 0; i < list.length; i += 1) {
    const inv = stripNeutral((list[i] as SimpleCommand).argv);
    if (inv === null || !DECODER_PROGRAMS.has(inv.program)) continue;
    const fedInterpreter = list.slice(i + 1).some((cmd) => {
      const later = stripNeutral(cmd.argv);
      return later !== null && isInterpreterProgram(later.program);
    });
    if (fedInterpreter) return { ok: false, unsure: "base64 fed into an interpreter" };
  }
  // A pipeline into an interpreter (`curl ... | bash`): the fed text cannot be inspected.
  if (list.length >= 2) {
    const first = stripNeutral((list[0] as SimpleCommand).argv);
    const last = stripNeutral((list[list.length - 1] as SimpleCommand).argv);
    if (
      first !== null &&
      last !== null &&
      isInterpreterProgram(last.program) &&
      first.program !== last.program
    ) {
      return { ok: false, unsure: "a pipeline into an interpreter" };
    }
  }
  return null;
}

function rejectObfuscation(commands: SimpleCommand[]): DetailedParse {
  const byPipeline = new Map<number, SimpleCommand[]>();
  for (const command of commands) {
    const list = byPipeline.get(command.pipeline) ?? [];
    list.push(command);
    byPipeline.set(command.pipeline, list);
  }
  for (const list of byPipeline.values()) {
    const failure = checkPipelineObfuscation(list);
    if (failure !== null) return failure;
  }
  return { ok: true, value: commands };
}

const DYNAMIC_WRITE_PROGRAMS: ReadonlySet<string> = new Set([
  "rm",
  "mv",
  "cp",
  "install",
  "ln",
  "touch",
  "truncate",
  "tee",
  "mkdir",
  "rmdir",
  "chmod",
  "chown",
  "shred",
]);

function checkCommandDynamicPaths(command: SimpleCommand): ParseFailure | null {
  if (command.redirects.some((redirect) => isUnresolvedDynamic(redirect.target))) {
    return { ok: false, unsure: "dynamic redirection target" };
  }
  const inv = stripNeutral(command.argv);
  if (inv === null) return null;
  if (RESERVED_WORDS.has(inv.program)) return { ok: false, unsure: "a shell control structure" };
  if (isUnresolvedDynamic(inv.raw)) return { ok: false, unsure: "dynamic command" };
  const outer = command.argv[0] === undefined ? "" : baseName(command.argv[0]);
  if (NEVER_PREFIX.has(outer)) {
    return { ok: false, unsure: `the ${outer} prefix is never trusted` };
  }
  if (
    outer === "xargs" &&
    DYNAMIC_WRITE_PROGRAMS.has(inv.program) &&
    nonOptionArgs(inv.args).length === 0
  ) {
    return { ok: false, unsure: "xargs takes the paths from stdin" };
  }
  if (
    DYNAMIC_WRITE_PROGRAMS.has(inv.program) &&
    nonOptionArgs(inv.args).some((target) => isUnresolvedDynamic(target))
  ) {
    return { ok: false, unsure: "dynamic path argument" };
  }
  if (
    inv.program === "dd" &&
    inv.args.some((a) => a.startsWith("of=") && isUnresolvedDynamic(a.slice(3)))
  ) {
    return { ok: false, unsure: "dynamic path argument" };
  }
  return null;
}

function rejectDynamicPaths(commands: SimpleCommand[]): DetailedParse {
  for (const command of commands) {
    const failure = checkCommandDynamicPaths(command);
    if (failure !== null) return failure;
  }
  return { ok: true, value: commands };
}
