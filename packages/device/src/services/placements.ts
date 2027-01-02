import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEVICE_SERVICE_ID_RE,
  LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  parseServicePlacement,
  type ServicePlacement,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../boot-id.js";
import { syncDir, writePrivate } from "../state.js";
import { encodeMutation, exitBytes, placementMutation } from "./placement-mutation.js";

import { retireRestartPlacement } from "./restart-retirement.js";

const hash = (id: string) => createHash("sha256").update(id).digest("hex");
interface Bucket extends ServicePlacement {
  mutation?: number;
  restartDecision?: string;
  machineId?: string;
  bootId?: string;
  retiredBootId?: string;
  retiredByRestart?: true;
  retiredMachineId?: string;
  digest: string;
  entry: string;
  retired?: string;
  retiredCurrent?: true;
  /** Only an explicit terminal outcome permits replacement. A token is still owed. */
  launch?: "never" | "exited" | { token: string };
  pending: string[];
  unsent?: string[];
  stopping: string[];
  stopped: string[];
}

/** Only the supervisor installs placements. The daemon owns the individual terminal fences. */
export class Placements {
  constructor(private dir: string) {}
  /**
   * The dispatch generations under which this program attempted to write each pending tree's
   * launch. Generations name connections of this process only, and a host service ends with it,
   * so the record lives in memory. A tree without a record was never attempted here.
   */
  private readonly attempted = new Map<string, string[]>();
  private key(tree: TreeStop) {
    return JSON.stringify([tree.service, tree.placementId, tree.treeId]);
  }
  /** Recorded before every write attempt, including a repeated pending ID. */
  markAttempted(tree: TreeStop, generation: string) {
    const key = this.key(tree);
    const generations = this.attempted.get(key) ?? [];
    if (!generations.includes(generation)) generations.push(generation);
    this.attempted.set(key, generations);
  }
  attempts(tree: TreeStop): readonly string[] {
    return [...(this.attempted.get(this.key(tree)) ?? [])];
  }
  private forget(tree: TreeStop) {
    this.attempted.delete(this.key(tree));
  }
  private file(name: string) {
    return join(this.dir, "placements", `${name}.json`);
  }
  names(skipInvalid = false) {
    let files: string[];
    try {
      files = readdirSync(join(this.dir, "placements"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return files
      .filter(
        (f) => f.endsWith(".json") && (!skipInvalid || DEVICE_SERVICE_ID_RE.test(f.slice(0, -5))),
      )
      .map((f) => {
        const name = f.slice(0, -5);
        if (!DEVICE_SERVICE_ID_RE.test(name)) throw Error("Invalid placement file");
        return name;
      });
  }
  private receipts(name: string, id: string) {
    let dir = this.dir;
    for (const part of ["svc-host", name, ".cap-tree-stops", hash(id)]) {
      dir = join(dir, part);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (
        !st.isDirectory() ||
        st.uid !== process.getuid?.() ||
        st.mode & 0o022 ||
        ((part === ".cap-tree-stops" || part === hash(id)) && (st.mode & 0o777) !== 0o700)
      )
        throw Error("Unsafe receipt directory");
    }
    return dir;
  }
  private hasReceipt(tree: TreeStop, dir: string | undefined) {
    const { service, placementId, treeId } = tree;
    if (!dir) return false;
    const file = join(dir, hash(treeId));
    try {
      const st = lstatSync(file);
      const expected = JSON.stringify({ service, placementId, treeId });
      if (
        !st.isFile() ||
        st.uid !== process.getuid?.() ||
        st.nlink !== 1 ||
        (st.mode & 0o777) !== 0o600 ||
        st.size !== Buffer.byteLength(expected) ||
        readFileSync(file, "utf8") !== expected
      )
        return false;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  recover(tree: TreeStop) {
    if (!this.hasReceipt(tree, this.receipts(tree.service, tree.placementId))) return false;
    this.settled(tree);
    return true;
  }

  // Resolve the private directory once per synchronous pass, never across an await.
  readReceipts(service: string, placementId: string, ids: Iterable<string>) {
    const found = new Set<string>();
    let dir: string | undefined;
    try {
      dir = this.receipts(service, placementId);
    } catch {
      return found;
    }
    if (!dir) return found;
    for (const treeId of ids) {
      try {
        if (this.hasReceipt({ service, placementId, treeId }, dir)) found.add(treeId);
      } catch {
        // One unreadable file cannot disprove a neighbour's exact receipt.
      }
    }
    return found;
  }

  syncPlacement(name: string) {
    syncDir(dirname(this.file(name)));
  }

  clearExitDiagnostic(name: string) {
    rmSync(join(this.dir, "placements", `${name}.last-exit`), { force: true });
  }

  // Synchronous under the device lock. Never retain a bucket across an exchange:
  // launcher exit and other stop controls can advance its mutation while we wait.
  drain(
    name: string,
    mode: "fence" | "receipts" | { placementId: string; ids: ReadonlySet<string> },
  ) {
    const acks = typeof mode === "object" ? mode : undefined;
    const b = this.read(name);
    if (!b || (acks && b.placementId !== acks.placementId)) throw Error("Wrong service placement");
    const { placementId } = b;
    const unsent = new Set(b.unsent);
    const fenced = new Set(b.stopping);
    const evidence = acks?.ids ?? this.readReceipts(name, placementId, b.pending);
    const done = new Set<string>();
    for (const treeId of b.pending) {
      if (mode !== "fence" && !fenced.has(treeId)) continue;
      if (unsent.has(treeId) || evidence.has(treeId)) done.add(treeId);
    }
    if (done.size || (mode === "fence" && b.pending.some((id) => !fenced.has(id)))) {
      b.pending = b.pending.filter((id) => !done.has(id));
      b.stopping = mode === "fence" ? [...b.pending] : b.stopping.filter((id) => !done.has(id));
      if (b.unsent) b.unsent = b.unsent.filter((id) => !done.has(id));
      b.stopped.push(...done);
      writePrivate(this.file(name), encodeMutation(b, b.mutation), undefined, () => {
        const current = this.read(name);
        if (current?.placementId !== placementId || current.mutation !== b.mutation)
          throw Error("Stale placement during tree cleanup");
      });
      for (const treeId of done) this.forget({ service: name, placementId, treeId });
    }
    return b;
  }

  read(name: string): Bucket | undefined {
    let text: string;
    try {
      text = readFileSync(this.file(name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const b = JSON.parse(text) as Bucket;
    placementMutation(b.mutation);
    parseServicePlacement({ generation: b.generation, placementId: b.placementId }, { host: true });
    const pending = new Set(Array.isArray(b.pending) ? b.pending : []);
    const stopping = new Set(Array.isArray(b.stopping) ? b.stopping : []);
    if (
      (b.retiredByRestart !== undefined && (b.retiredByRestart !== true || !b.retired)) ||
      (b.restartDecision !== undefined &&
        (typeof b.restartDecision !== "string" ||
          !b.restartDecision ||
          b.launch !== "exited" ||
          b.pending.length ||
          b.stopping.length)) ||
      [b.pending, b.stopping, b.stopped, b.unsent ?? []].some(
        (ids) => !Array.isArray(ids) || ids.some((id) => typeof id !== "string"),
      ) ||
      b.unsent?.some((id) => !pending.has(id) || stopping.has(id)) ||
      b.stopping.some((id) => !pending.has(id)) ||
      new Set([...b.pending, ...b.stopped]).size !== b.pending.length + b.stopped.length ||
      b.pending.length + b.stopped.length > LOCAL_AGENT_PLACEMENT_TREE_LIMIT ||
      (b.retiredCurrent !== undefined &&
        (b.retiredCurrent !== true || (b.launch !== "never" && b.launch !== "exited"))) ||
      (b.launch !== undefined &&
        b.launch !== "never" &&
        b.launch !== "exited" &&
        !/^[0-9a-f]{32}$/.test(b.launch?.token ?? "")) ||
      typeof b.digest !== "string" ||
      typeof b.entry !== "string"
    )
      throw Error("Invalid placement fence");
    return b;
  }
  check(name: string, p: ServicePlacement, digest: string, entry: string) {
    const old = this.read(name);
    if (!old) return;
    if (old.restartDecision && !old.retiredCurrent) throw Error("Restart retirement pending");
    if (
      !old.retiredCurrent &&
      old.bootId === currentBootId()?.toLowerCase() &&
      old.generation === p.generation &&
      old.placementId === p.placementId &&
      old.digest === digest &&
      old.entry === entry
    )
      return old;
    if (
      p.generation <= old.generation ||
      old.placementId === p.placementId ||
      old.retired === p.placementId ||
      old.pending.length
    )
      throw Error("Stale or unsettled service placement");
  }
  install(name: string, p: ServicePlacement, digest: string, entry: string, machineId?: string) {
    if (this.check(name, p, digest, entry)) return;
    const previous = this.read(name);
    const retired = previous?.placementId;
    if (retired) this.requireExit(name);
    const bytes = encodeMutation(
      {
        placementId: p.placementId,
        generation: p.generation,
        machineId,
        bootId: currentBootId()?.toLowerCase(),
        retiredByRestart: previous?.restartDecision ? true : undefined,
        retiredMachineId: previous?.machineId,
        retiredBootId: previous?.bootId,
        digest,
        entry,
        retired,
        launch: "never",
        pending: [],
        stopping: [],
        stopped: [],
      },
      previous?.mutation,
    );
    // Called only after the previous daemon exited and every reserved tree settled.
    if (retired) {
      const dir = this.receipts(name, retired);
      if (dir) rmSync(dir, { recursive: true });
    }
    writePrivate(this.file(name), bytes);
    if (retired) this.clearExitDiagnostic(name);
  }
  private save(name: string, b: Bucket) {
    writePrivate(this.file(name), encodeMutation(b, b.mutation));
  }
  requireExit(name: string) {
    const b = this.read(name);
    if (b?.launch !== "never" && b?.launch !== "exited")
      throw Error(
        "Host exit unverified. Restore the launch record or retire the unavailable enrollment before retrying.",
      );
    return b;
  }
  begin(name: string, placementId: string, token: string) {
    const b = this.requireExit(name);
    if (
      b.restartDecision ||
      b.retiredCurrent ||
      b.placementId !== placementId ||
      !/^[0-9a-f]{32}$/.test(token)
    )
      throw Error("Host launch does not match active placement");
    b.launch = { token };
    this.save(name, b);
  }
  confirmExit(name: string, token: string, observe?: Parameters<typeof writePrivate>[2]) {
    const b = this.read(name);
    if (!b || typeof b.launch !== "object") return false;
    if (b.launch.token !== token) throw Error("Host launch record does not match pending cleanup");
    writePrivate(this.file(name), exitBytes(b), observe);
    return true;
  }
  /** Fence stale checkpoint reuse before removing contradictory launch evidence. */
  invalidateExitObservation(name: string) {
    const b = this.read(name);
    if (
      b?.launch === "exited" &&
      b.pending.length &&
      b.mutation !== undefined &&
      b.mutation < Number.MAX_SAFE_INTEGER
    )
      this.save(name, b);
  }
  retire(name: string, placementId: string) {
    const b = this.requireExit(name);
    if (b.placementId !== placementId || b.pending.length) throw Error("Host retirement pending");
    if (b.retiredCurrent) {
      // A previous rename can be visible even though its directory sync failed.
      syncDir(dirname(this.file(name)));
      return;
    }
    b.retiredCurrent = true;
    if (b.restartDecision) {
      retireRestartPlacement(this.dir, name, b.restartDecision, () => this.save(name, b));
      return;
    }
    this.save(name, b);
  }
  reserve(tree: TreeStop, beforeDial = false) {
    const b = this.read(tree.service);
    if (!b || b.placementId !== tree.placementId) throw Error("Wrong service placement");
    if (
      b.restartDecision ||
      b.retiredCurrent ||
      b.unsent?.includes(tree.treeId) ||
      b.stopped.includes(tree.treeId) ||
      b.stopping.includes(tree.treeId)
    )
      throw Error("Tree is terminal");
    if (!b.pending.includes(tree.treeId)) {
      if (b.pending.length + b.stopped.length >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT)
        throw Error("Placement full");
      b.pending.push(tree.treeId);
      if (beforeDial) {
        b.unsent ??= [];
        b.unsent.push(tree.treeId);
      }
      this.save(tree.service, b);
    }
  }
  // Commit possible delivery before the first socket write. Prior versions' pending
  // reservations and all retries already owe an exact daemon stop.
  dispatch(tree: TreeStop) {
    const b = this.read(tree.service);
    if (
      !b ||
      b.placementId !== tree.placementId ||
      !b.pending.includes(tree.treeId) ||
      b.stopping.includes(tree.treeId)
    )
      throw Error("Missing active reservation");
    if (!b.unsent?.includes(tree.treeId)) return;
    b.unsent = b.unsent.filter((id) => id !== tree.treeId);
    const dispatched = encodeMutation(b, b.mutation);
    writePrivate(this.file(tree.service), dispatched);
    // The serialized caller may use this only until its first write attempt.
    return () => {
      const current = this.read(tree.service);
      if (!current || JSON.stringify(current) !== dispatched)
        throw Error("Stale dispatch rollback");
      current.pending = current.pending.filter((id) => id !== tree.treeId);
      current.stopped.push(tree.treeId);
      this.save(tree.service, current);
      this.forget(tree);
    };
  }
  abandonUnsent(tree: TreeStop) {
    const b = this.read(tree.service);
    if (b?.placementId !== tree.placementId || !b.unsent?.includes(tree.treeId)) return false;
    b.unsent = b.unsent.filter((id) => id !== tree.treeId);
    b.pending = b.pending.filter((id) => id !== tree.treeId);
    b.stopped.push(tree.treeId);
    this.save(tree.service, b);
    this.forget(tree);
    return true;
  }
  // A stop persists before socket delivery. An absent id behind a full bucket cannot launch.
  fence(tree: TreeStop) {
    const b = this.read(tree.service);
    if (b?.restartDecision) throw Error("Restart placement is closed");
    if (!b || b.placementId !== tree.placementId) throw Error("Wrong service placement");
    if (b.stopped.includes(tree.treeId)) {
      // A failed directory sync can leave a visible rename. Require durability before replay.
      syncDir(dirname(this.file(tree.service)));
      return true;
    }
    if (b.unsent?.includes(tree.treeId) && this.abandonUnsent(tree)) return true;
    if (b.stopping.includes(tree.treeId)) return false;
    if (!b.pending.includes(tree.treeId)) {
      if (b.pending.length + b.stopped.length >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT) return true;
      b.pending.push(tree.treeId);
    }
    b.stopping.push(tree.treeId);
    this.save(tree.service, b);
    return false;
  }
  settled(tree: TreeStop) {
    const b = this.read(tree.service);
    if (!b || b.placementId !== tree.placementId) throw Error("Wrong service placement");
    if (!b.stopping.includes(tree.treeId)) throw Error("Missing stop fence");
    b.stopping = b.stopping.filter((id) => id !== tree.treeId);
    b.stopped.push(tree.treeId);
    b.pending = b.pending.filter((id) => id !== tree.treeId);
    this.save(tree.service, b);
    this.forget(tree);
  }
}
