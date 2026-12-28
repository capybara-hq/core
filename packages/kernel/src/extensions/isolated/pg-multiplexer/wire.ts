import type { Socket } from "node:net";
import { PG_REFUSALS, type PgRefusal, sqlRefusal } from "../pg-sql-guard.js";
import { CANCEL_MS, message } from "../pg-upstream.js";

/** One frontend or backend message relayed through the multiplexer. */
export const MAX_MESSAGE = 32 * 1024 * 1024;

export const Z = 90; // ReadyForQuery
export const E = 69; // ErrorResponse

export function cstring(body: Buffer, at: number): [string, number] {
  const end = body.indexOf(0, at);
  if (end < 0) throw new Error("unterminated string");
  return [body.toString("utf8", at, end), end + 1];
}

/** An ErrorResponse (`ERROR`, or `FATAL` before closing) with an SQLSTATE, a message and a hint. */
export function clientError(
  code: string,
  text: string,
  hint?: string,
  severity: "ERROR" | "FATAL" = "ERROR",
): Buffer {
  return message(
    "E",
    Buffer.from(
      `S${severity}\0V${severity}\0C${code}\0M${text}\0${hint ? `H${hint}\0` : ""}\0`,
      "utf8",
    ),
  );
}

export function refusalError(refusal: PgRefusal, severity: "ERROR" | "FATAL" = "ERROR"): Buffer {
  const { code, message: text, hint } = PG_REFUSALS[refusal];
  return clientError(code, text, hint, severity);
}

export function readyForQuery(status: "I" | "T" | "E"): Buffer {
  return message("Z", Buffer.from(status, "latin1"));
}

/** The frontend message types the multiplexer relays (extended and simple query, terminate). */
export const RELAYED = new Set(
  ["P", "B", "D", "E", "C", "H", "S", "Q", "X"].map((t) => t.charCodeAt(0)),
);

export const REFUSED_TYPES = new Map<number, PgRefusal>([
  ["F".charCodeAt(0), "function_call"],
  ["d".charCodeAt(0), "copy"],
  ["c".charCodeAt(0), "copy"],
  ["f".charCodeAt(0), "copy"],
]);

/** Why one frontend message is refused, or undefined. */
export function messageRefusal(type: number, body: Buffer): PgRefusal | undefined {
  const t = String.fromCharCode(type);
  if (t === "Q") return sqlRefusal(cstring(body, 0)[0]);
  if (t === "P") {
    const [name, at] = cstring(body, 0);
    if (name !== "") return "named_statement";
    return sqlRefusal(cstring(body, at)[0]);
  }
  if (t === "B") {
    const [portal, at] = cstring(body, 0);
    const [statement] = cstring(body, at);
    if (portal !== "") return "named_portal";
    if (statement !== "") return "named_statement";
    return undefined;
  }
  if (t === "D" || t === "C") {
    const kind = String.fromCharCode(body[0] ?? 0);
    const [name] = cstring(body, 1);
    if (name === "") return undefined;
    return kind === "P" ? "named_portal" : "named_statement";
  }
  if (t === "E") return cstring(body, 0)[0] === "" ? undefined : "named_portal";
  return undefined;
}

/** Terminates a session and resolves once its socket closed (destroyed after {@link CANCEL_MS}). */
export function endSession(socket: Socket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (socket.closed) return resolve();
    const force = setTimeout(() => socket.destroy(), CANCEL_MS);
    force.unref();
    socket.once("close", () => {
      clearTimeout(force);
      resolve();
    });
    socket.end(message("X", Buffer.alloc(0)));
  });
}
