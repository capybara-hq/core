import { AGENT_ENTRY } from "../device-engine-guard/create-body.js";
import { GuardRefusal } from "../device-engine-guard/reasons.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import { MAX_ENGINE_RESPONSE } from "./connection.js";
import { refuseRoute } from "./refusal.js";

export const DIGEST_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
const QUERY_KEY = /^[A-Za-z0-9_]+$/;
/** The guard's own query value rule: no escape, separator or `+`. */
const QUERY_VALUE = /^[A-Za-z0-9_.:/@-]*$/;
const PATH = /^\/v1\.44\/[A-Za-z0-9._:@/-]+$/;
const HEADERS = new Set(["Content-Type", "X-Registry-Auth"]);
/** One line of an image pull's progress stream; a longer line refuses the answer. */
export const MAX_PULL_LINE = 64 * 1024;
/** The agent's request frame bound (image contract v2): a 4-byte length and 8 MiB + 64 KiB. */
export const MAX_AGENT_STDIN = 4 + 8 * 1024 * 1024 + 64 * 1024;
/** The agent's stdout bound: its relay limit (twice the frame limit) plus framing. */
export const MAX_AGENT_STDOUT = 2 * (8 * 1024 * 1024 + 64 * 1024) + 64 * 1024;
/** An exec ID as dockerd mints it. */
export const EXEC_ID = /^[0-9a-f]{64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KILL_TAG = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const WIRE_KNOWN_KEYS = new Set(["origin", "method", "path", "query", "headers", "body"]);

export interface Wire {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

function validateWireQuery(raw: unknown): Record<string, string> {
  const query = raw ?? {};
  if (!isStrictObject(query)) refuseRoute("request_refused");
  for (const [key, value] of Object.entries(query)) {
    if (!QUERY_KEY.test(key) || typeof value !== "string" || !QUERY_VALUE.test(value))
      refuseRoute("request_refused");
  }
  return query as Record<string, string>;
}

function validateWireHeaders(raw: unknown): Record<string, string> {
  const headers = raw ?? {};
  if (!isStrictObject(headers)) refuseRoute("request_refused");
  for (const [key, value] of Object.entries(headers)) {
    if (!HEADERS.has(key) || typeof value !== "string" || /[\r\n]/.test(value))
      refuseRoute("request_refused");
  }
  return headers as Record<string, string>;
}

export function strictWire(text: string, origin: string): Wire {
  let value: unknown;
  try {
    value = parseStrictJson(Buffer.from(text), 64 * 1024);
  } catch {
    refuseRoute("request_refused");
  }
  if (!isStrictObject(value)) refuseRoute("request_refused");
  if (Object.keys(value).some((key) => !WIRE_KNOWN_KEYS.has(key))) refuseRoute("request_refused");
  const { method, path, query, headers, body } = value;
  if (value.origin !== origin) refuseRoute("request_refused");
  if (method !== "GET" && method !== "POST" && method !== "DELETE") refuseRoute("request_refused");
  if (typeof path !== "string" || !PATH.test(path) || /\/\.\.?(\/|$)/.test(path))
    refuseRoute("request_refused");
  const validQuery = validateWireQuery(query);
  const validHeaders = validateWireHeaders(headers);
  if (body !== undefined && !isStrictObject(body)) refuseRoute("request_refused");
  return {
    method,
    path,
    query: validQuery,
    headers: validHeaders,
    body,
  };
}

/** The agent's `kill <tag…>` exec body: its one entry point, the verb and at least one tag. */
export function killExec(body: Wire["body"]) {
  const cmd = body?.Cmd;
  return (
    Array.isArray(cmd) &&
    cmd.length >= 3 &&
    cmd[0] === AGENT_ENTRY &&
    cmd[1] === "kill" &&
    cmd.slice(2).every((tag) => typeof tag === "string" && KILL_TAG.test(tag))
  );
}

/** Only the two requests before the checked, route-local exec inspect and attach. */
export function ledgerRequest(
  name: string,
  tags: readonly string[],
  method: string,
  path: string,
  body: Wire["body"],
) {
  if (method === "GET") return path === `/containers/${name}/json` && body === undefined;
  return (
    method === "POST" &&
    path === `/containers/${name}/exec` &&
    killExec(body) &&
    Array.isArray(body?.Cmd) &&
    body.Cmd.length === tags.length + 2 &&
    body.Cmd.slice(2).every((tag, index) => tag === tags[index])
  );
}

export function parseEngineJson(body: Buffer): unknown {
  try {
    return parseStrictJson(body, MAX_ENGINE_RESPONSE);
  } catch (error) {
    if (error instanceof GuardRefusal) refuseRoute("response_invalid");
    throw error;
  }
}

/**
 * An image pull's answer: a stream of JSON lines of any total length, read line by line with each
 * line at most {@link MAX_PULL_LINE}. A longer line refuses as it arrives; an error line marks the
 * pull failed (the rest is still read so the framing stays checked); the last line is the answer.
 */
export class PullProgress {
  private partial: Buffer[] = [];
  private size = 0;
  private last: unknown;
  private failed = false;
  private invalid = false;

  push(chunk: Buffer) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      this.append(chunk.subarray(start, newline < 0 ? chunk.length : newline));
      if (newline < 0) return;
      this.line();
      start = newline + 1;
    }
  }

  end(): "failed" | "invalid" | { last: unknown } {
    if (this.size > 0) this.line();
    if (this.failed) return "failed";
    if (this.invalid || this.last === undefined) return "invalid";
    return { last: this.last };
  }

  private append(part: Buffer) {
    if (!part.length) return;
    this.size += part.length;
    if (this.size > MAX_PULL_LINE) refuseRoute("response_invalid");
    this.partial.push(part);
  }

  private line() {
    const text = Buffer.concat(this.partial);
    this.partial = [];
    this.size = 0;
    if (!text.toString("utf8").trim()) return;
    let value: unknown;
    try {
      value = parseStrictJson(text, MAX_PULL_LINE);
    } catch {
      this.invalid = true;
      return;
    }
    if (!isStrictObject(value)) this.invalid = true;
    else if ("error" in value || "errorDetail" in value) this.failed = true;
    else this.last = value;
  }
}
