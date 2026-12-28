/** Display evidence only. An omitted acceptsInput means the driver has no input evidence. */
export interface LocalCommandEntry {
  name: string;
  description?: string;
  acceptsInput?: boolean;
  hint?: string;
}

const controls = ["goal.read", "goal.set", "goal.pause", "goal.resume", "goal.clear"] as const;
export type LocalCodexControl = (typeof controls)[number];

const reasons = ["unsupported", "disconnected", "stale", "pending-decision", "denied"] as const;

/**
 * An empty reported list withdraws earlier evidence. No observation grants authority.
 * Codex supplies only reviewed identifiers. Stop and live goal state are separate.
 */
export type LocalCommandCatalogObservation =
  | { state: "unknown" }
  | { state: "unavailable"; reason: (typeof reasons)[number] }
  | { state: "reported"; source: "acp" | "claude"; commands: readonly LocalCommandEntry[] }
  | { state: "reported"; source: "codex"; controls: readonly LocalCodexControl[] };

function requireValid(test: unknown): asserts test {
  if (!test) throw new TypeError("Invalid local command catalog");
}

// Snapshot only enumerable own data. Undefined and hidden fields disappear in transit.
function data(value: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  requireValid(d?.enumerable && Object.hasOwn(d, "value") && d.value !== undefined);
  return d.value;
}

function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  requireValid(value !== null && typeof value === "object" && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  requireValid(proto === Object.prototype || proto === null);
  const keys = Reflect.ownKeys(value);
  requireValid(keys.length <= allowed.length);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    requireValid(typeof key === "string" && allowed.includes(key));
    result[key] = data(value, key);
  }
  return result;
}

function list(value: unknown, max: number): unknown[] {
  requireValid(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype);
  const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
  requireValid(
    typeof length === "number" && Number.isSafeInteger(length) && length >= 0 && length <= max,
  );
  requireValid(Reflect.ownKeys(value).length === length + 1);
  return Array.from({ length }, (_, i) => data(value, i));
}

function display(value: unknown, max: number): string {
  requireValid(typeof value === "string" && value.length <= max && Buffer.byteLength(value) <= max);
  requireValid(!/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value));
  return value;
}

function command(value: unknown): LocalCommandEntry {
  const row = record(value, ["name", "description", "acceptsInput", "hint"]);
  requireValid(typeof row.name === "string" && row.name.length <= 97);
  const name = display(row.name.startsWith("/") ? row.name.slice(1) : row.name, 96);
  requireValid(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(name));
  const result: LocalCommandEntry = { name: row.name };
  if (row.description !== undefined) result.description = display(row.description, 512);
  if (row.acceptsInput !== undefined) {
    requireValid(typeof row.acceptsInput === "boolean");
    result.acceptsInput = row.acceptsInput;
  }
  if (row.hint !== undefined) {
    requireValid(row.acceptsInput === true);
    result.hint = display(row.hint, 256);
  }
  return result;
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  const match = allowed.find((item) => item === value);
  requireValid(match);
  return match;
}

function observation(value: unknown): LocalCommandCatalogObservation {
  const row = record(value, ["state", "reason", "source", "commands", "controls"]);
  const count = Object.keys(row).length;
  if (row.state === "unknown" && count === 1) return { state: "unknown" };
  if (row.state === "unavailable" && count === 2)
    return { state: "unavailable", reason: member(row.reason, reasons) };
  requireValid(row.state === "reported" && count === 3);
  if (row.source === "codex") {
    const ids = list(row.controls, controls.length).map((item) => member(item, controls));
    requireValid(new Set(ids).size === ids.length);
    return { state: "reported", source: "codex", controls: ids };
  }
  requireValid(row.source === "claude" || row.source === "acp");
  const commands = list(row.commands, 128).map(command);
  const result = { state: "reported", source: row.source, commands } as const;
  // Count optional slashes before normalizing the private copy. All other variants
  // contain only a fixed number of short literals.
  requireValid(Buffer.byteLength(JSON.stringify(result)) <= 32768);
  for (const item of commands) {
    if (item.name.startsWith("/")) item.name = item.name.slice(1);
  }
  // Match the driver's duplicate check, including case expansions such as ß to SS.
  const keys = commands.map((item) => item.name.toLowerCase().toUpperCase().normalize());
  requireValid(new Set(keys).size === commands.length);
  return result;
}

/** Copy a complete observation or reject it without exposing provider diagnostics. */
export function parseLocalCommandCatalogObservation(
  value: unknown,
): LocalCommandCatalogObservation | undefined {
  try {
    return observation(value);
  } catch {
    return undefined;
  }
}
