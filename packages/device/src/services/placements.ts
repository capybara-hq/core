import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  parseServicePlacement,
  type ServicePlacement,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { writePrivate } from "../state.js";

interface Bucket extends ServicePlacement {
  digest: string;
  entry: string;
  retired?: string;
  pending: string[];
}

/** Only the supervisor installs placements. The daemon owns the individual terminal fences. */
export class Placements {
  constructor(private dir: string) {}
  private file(name: string) {
    return join(this.dir, "placements", `${name}.json`);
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
    parseServicePlacement({ generation: b.generation, placementId: b.placementId }, { host: true });
    if (
      !Array.isArray(b.pending) ||
      b.pending.some((id) => typeof id !== "string") ||
      typeof b.digest !== "string" ||
      typeof b.entry !== "string"
    )
      throw Error("Invalid placement fence");
    return b;
  }
  check(name: string, p: ServicePlacement, digest: string, entry: string) {
    const old = this.read(name);
    if (!old) return;
    if (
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
  install(name: string, p: ServicePlacement, digest: string, entry: string) {
    if (this.check(name, p, digest, entry)) return;
    const retired = this.read(name)?.placementId;
    writePrivate(this.file(name), JSON.stringify({ ...p, digest, entry, retired, pending: [] }));
  }
  reserve(tree: TreeStop) {
    const b = this.read(tree.service);
    if (!b || b.placementId !== tree.placementId) throw Error("Wrong service placement");
    if (!b.pending.includes(tree.treeId)) {
      if (b.pending.length >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT) throw Error("Placement full");
      b.pending.push(tree.treeId);
      writePrivate(this.file(tree.service), JSON.stringify(b));
    }
  }
  settled(tree: TreeStop) {
    const b = this.read(tree.service);
    if (!b || b.placementId !== tree.placementId) throw Error("Wrong service placement");
    b.pending = b.pending.filter((id) => id !== tree.treeId);
    writePrivate(this.file(tree.service), JSON.stringify(b));
  }
}
