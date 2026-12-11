import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { withPolicyLock, writePrivate } from "../state.js";
import { SERVICE_DIGEST_RE, validServiceEntry } from "./consent-store.js";
import { type DialogQuestion, type DialogService, isSafeText } from "./texts.js";

/** The queue's file name in a connection's directory. */
export const PROMPTS_FILE = "prompts.json";

/** The most prompts kept; the oldest goes first. */
export const PROMPTS_MAX = 64;

/** A question a headless machine could not show, waiting for `capybara-device prompts`. */
export type QueuedPrompt = { id: string; createdAt: string } & DialogQuestion;

export const PROMPT_ID_RE = /^[0-9a-f]{8}$/;

/** The prompts file cannot be trusted or read. */
export class PromptsFileError extends Error {
  constructor(file: string, why: string) {
    super(`Cannot use ${file}: ${why}; remove it`);
    this.name = "PromptsFileError";
  }
}

const sameQuestion = (a: DialogQuestion, b: DialogQuestion) =>
  a.kind === b.kind &&
  (a.kind === "outside-sandbox" ||
    (b.kind !== "outside-sandbox" &&
      a.service.id === b.service.id &&
      a.service.digest === b.service.digest &&
      a.service.entry === b.service.entry));

/**
 * The questions a headless machine (no display session to show a dialog in) queued for its owner
 * (`connections/<deviceId>/prompts.json`, 0600), answered with `capybara-device prompts allow|deny
 * <id>`. A prompt names exactly what it asks (for a service: its id and files digest), and allowing
 * it records exactly that. The same question asked again keeps its id.
 */
export class PromptsQueue {
  readonly file: string;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = join(dir, PROMPTS_FILE);
  }

  /** Queues `q` (or finds it queued) and returns its id; a question it could not show is refused. */
  enqueue(q: DialogQuestion): string {
    if (q.kind !== "outside-sandbox" && !parseService(q.service))
      throw new Error("A prompt names a service it cannot show as plain text");
    let id = "";
    withPolicyLock(this.dir, () => {
      const prompts = this.list();
      const found = prompts.find((p) => sameQuestion(p, q));
      if (found) {
        id = found.id;
        return;
      }
      do id = randomBytes(4).toString("hex");
      while (prompts.some((p) => p.id === id));
      const next = [...prompts, { ...q, id, createdAt: this.now().toISOString() } as QueuedPrompt];
      this.write(next.slice(-PROMPTS_MAX));
    });
    return id;
  }

  /** The queued prompts, oldest first; throws {@link PromptsFileError}. */
  list(): QueuedPrompt[] {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new PromptsFileError(this.file, (error as Error).message);
    }
    if (!st.isFile()) throw new PromptsFileError(this.file, "it is not a regular file");
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
      throw new PromptsFileError(this.file, `it belongs to another user (uid ${st.uid})`);
    if ((st.mode & 0o077) !== 0)
      throw new PromptsFileError(this.file, "other users can read or write it");
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      throw new PromptsFileError(this.file, `it is not JSON (${(error as Error).message})`);
    }
    const o = raw as { version?: unknown; prompts?: unknown };
    if (typeof o !== "object" || o === null || o.version !== 1 || !Array.isArray(o.prompts))
      throw new PromptsFileError(this.file, "it is not a prompts file of format 1");
    return o.prompts.map((p) => parsePrompt(p, this.file));
  }

  /** The queued prompt `id`, if any. */
  find(id: string): QueuedPrompt | undefined {
    return this.list().find((p) => p.id === id);
  }

  /**
   * Removes the prompt `id` under the state lock and returns it (so only one answer takes it), or
   * undefined when nothing is queued under that id.
   */
  take(id: string): QueuedPrompt | undefined {
    let taken: QueuedPrompt | undefined;
    withPolicyLock(this.dir, () => {
      const prompts = this.list();
      taken = prompts.find((p) => p.id === id);
      if (!taken) return;
      this.write(prompts.filter((p) => p.id !== id));
    });
    return taken;
  }

  /** The digest a queued service prompt waits with for `serviceId`, if any. */
  pendingDigest(serviceId: string): string | undefined {
    try {
      const p = this.list().findLast(
        (q) => q.kind !== "outside-sandbox" && q.service.id === serviceId,
      );
      return p && p.kind !== "outside-sandbox" ? p.service.digest : undefined;
    } catch {
      return undefined;
    }
  }

  private write(prompts: QueuedPrompt[]): void {
    writePrivate(this.file, `${JSON.stringify({ version: 1, prompts }, null, 2)}\n`);
  }
}

function parsePrompt(raw: unknown, file: string): QueuedPrompt {
  const bad = () => new PromptsFileError(file, "a prompt is malformed");
  if (typeof raw !== "object" || raw === null) throw bad();
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== "string" || !PROMPT_ID_RE.test(p.id)) throw bad();
  if (typeof p.createdAt !== "string" || Number.isNaN(Date.parse(p.createdAt))) throw bad();
  const base = { id: p.id, createdAt: p.createdAt };
  if (p.kind === "outside-sandbox") return { ...base, kind: "outside-sandbox" };
  const service = parseService(p.service);
  if (!service) throw bad();
  if (p.kind === "host-services") return { ...base, kind: "host-services", service };
  if (p.kind === "service" && typeof p.updated === "boolean")
    return { ...base, kind: "service", service, updated: p.updated };
  throw bad();
}

function parseService(raw: unknown): DialogService | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const s = raw as Record<string, unknown>;
  if (
    typeof s.id !== "string" ||
    !DEVICE_SERVICE_ID_RE.test(s.id) ||
    typeof s.digest !== "string" ||
    !SERVICE_DIGEST_RE.test(s.digest) ||
    typeof s.plugin !== "string" ||
    typeof s.name !== "string" ||
    typeof s.program !== "string" ||
    s.program.length > 4096 ||
    !validServiceEntry(s.entry) ||
    // nothing shown to the owner may forge lines or reorder text
    ![s.plugin, s.name, s.program].every(isSafeText)
  )
    return undefined;
  const dot = s.id.indexOf(".");
  // the names shown are the id's parts, nothing else; the program ends with the entry
  if (s.plugin !== s.id.slice(0, dot) || s.name !== s.id.slice(dot + 1)) return undefined;
  if (!s.program.endsWith(`/${s.entry}`)) return undefined;
  return {
    id: s.id,
    plugin: s.plugin,
    name: s.name,
    program: s.program,
    entry: s.entry,
    digest: s.digest,
  };
}
