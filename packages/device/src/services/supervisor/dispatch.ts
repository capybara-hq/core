import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DEVICE_SERVICE_ID_RE, SERVICE_DISPATCH_GENERATION_FILE } from "@capybara-hq/plugin-sdk";
import { type DispatchCut, refusePath, type ServiceSupervisorOptions } from "./types.js";

// Cooperating daemons compare the envelope UUID with their own state directory at
// the last launch boundary. This cannot isolate processes running as the same OS user.
export function replaceGeneration(path: string, generation: string): void {
  const temp = `${path}.${randomUUID()}`;
  writeFileSync(temp, generation, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function invalidateMarker(dir: string): void {
  const path = join(dir, SERVICE_DISPATCH_GENERATION_FILE);
  for (const parent of [dirname(dir), dir]) {
    const st = lstatSync(parent, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory()) throw refusePath(parent, "not a plain directory");
  }
  try {
    rmSync(path, { force: true });
    return;
  } catch {
    // A read-only directory may still allow writing the original file. Check
    // the open descriptor first so a link cannot truncate an unrelated file.
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && st.nlink === 1) {
          ftruncateSync(fd, 0);
          return;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // A read-only marker can still be atomically replaced.
    }
    replaceGeneration(path, randomUUID());
  }
}

export function sweepGenerations(root: string): void {
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw refusePath(root, "not a plain directory");
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && DEVICE_SERVICE_ID_RE.test(entry.name))
      invalidateMarker(join(root, entry.name));
  }
}

/**
 * Tracks the active connection's dispatch generation marker across host service directories and
 * invalidates it on disconnect or supersession.
 */
export class DispatchTracker {
  private dispatch: { generation: string; signal: AbortSignal; dirs: Set<string> } | undefined;
  private readonly superseded = new WeakSet<AbortSignal>();

  constructor(
    private readonly o: Pick<ServiceSupervisorOptions, "warn">,
    private readonly stopHostsOnFailure: (cut: DispatchCut | undefined) => Promise<void>,
  ) {}

  publishGeneration(dir: string, signal: AbortSignal): string {
    signal.throwIfAborted();
    if (this.superseded.has(signal)) throw Error("Superseded service connection");
    if (this.dispatch && this.dispatch.signal !== signal) {
      this.superseded.add(this.dispatch.signal);
      if (!this.invalidateDispatch()) throw Error("Host cleanup pending");
    }
    if (!this.dispatch) {
      this.dispatch = { signal, generation: randomUUID(), dirs: new Set() };
      signal.addEventListener("abort", this.invalidateDispatch, { once: true });
    }
    const { dirs, generation } = this.dispatch;
    if (!dirs.has(dir)) {
      replaceGeneration(join(dir, SERVICE_DISPATCH_GENERATION_FILE), generation);
      dirs.add(dir);
    }
    return generation;
  }

  discardDispatch(): boolean {
    const active = this.dispatch;
    if (!active) return true;
    this.dispatch = undefined;
    active.signal.removeEventListener("abort", this.invalidateDispatch);
    let failed = false;
    for (const dir of active.dirs) {
      try {
        invalidateMarker(dir);
      } catch {
        failed = true;
      }
    }
    return !failed;
  }

  discardDispatchForHostStop(): void {
    // The caller already owns host cleanup. Do not start the disconnect fallback again.
    if (this.discardDispatch()) return;
    this.warnDispatch(
      "Cannot invalidate the service dispatch generation. Host service cleanup is in progress.",
    );
  }

  private warnDispatch(message: string): void {
    try {
      (this.o.warn ?? console.warn)(message);
    } catch {
      // A diagnostic must never prevent withdrawal.
    }
  }

  private readonly invalidateDispatch = (): boolean => {
    // Capture the outgoing authority before the discard drops it.
    const cut = this.dispatch && {
      generation: this.dispatch.generation,
      dirs: new Set(this.dispatch.dirs),
    };
    if (!this.discardDispatch()) {
      // The regular host stop records tree exits. A socket close alone is no proof.
      this.warnDispatch(
        "Cannot invalidate the service dispatch generation. Stopping host services.",
      );
      void this.stopHostsOnFailure(cut).then(
        () =>
          this.warnDispatch("Host services stopped after dispatch generation invalidation failed."),
        () =>
          this.warnDispatch(
            "Host service cleanup pending after dispatch generation invalidation failed.",
          ),
      );
      return false;
    }
    return true;
  };
}
