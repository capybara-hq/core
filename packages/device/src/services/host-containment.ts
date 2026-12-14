import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

export type ContainmentMode = "cgroup" | "process-group";
export interface HostGroup {
  kind: "scope" | "subtree";
  path: string;
  inode: string;
  device: string;
}
const ROOT = "/sys/fs/cgroup";
const CGROUP2 = 0x63677270;

function directory(pid: number) {
  const line = readFileSync("/proc/" + pid + "/cgroup", "utf8")
    .split("\n")
    .find((s) => s.startsWith("0::/"));
  if (!line || line.split("/").includes("..")) throw Error("No unified cgroup");
  return join(ROOT, line.slice(3));
}
function identity(path: string) {
  const st = lstatSync(path, { bigint: true });
  if (
    !st.isDirectory() ||
    st.uid !== BigInt(process.getuid?.() ?? -1) ||
    realpathSync(path) !== path ||
    statfsSync(path).type !== CGROUP2 ||
    !(path === ROOT || path.startsWith(ROOT + "/"))
  )
    throw Error("Unowned cgroup");
  return { inode: String(st.ino), device: String(st.dev) };
}
function verify(group: HostGroup, token: string) {
  if (
    !/^[0-9a-f]{32}$/.test(token) ||
    basename(group.path) !== "capybara-" + token ||
    (group.kind !== "scope" && group.kind !== "subtree")
  )
    throw Error("Wrong host cgroup");
  const id = identity(group.path);
  if (id.inode !== group.inode || id.device !== group.device) throw Error("Host cgroup changed");
}
function populated(dir: string) {
  const events = readFileSync(join(dir, "cgroup.events"), "utf8");
  const rows = events.split("\n").filter((s) => s.startsWith("populated "));
  if (rows.length !== 1 || !/^populated [01]$/.test(rows[0] ?? ""))
    throw Error("Missing cgroup population");
  return rows[0] === "populated 1";
}

function keeper() {
  // No service code or credentials. The scope stays readable after its
  // service exits until the machine has committed the empty observation.
  const child = spawn("/bin/cat", [], { stdio: ["pipe", "ignore", "ignore"], env: {} });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  if (!child.pid) throw Error("Missing cgroup keeper");
  return {
    pid: child.pid,
    close: () => child.stdin.end(),
    exited: new Promise<void>((resolve) => child.once("exit", () => resolve())),
  };
}

export class ScopeKeepers {
  private anchors = new Map<string, ReturnType<typeof keeper>>();
  private closing = new Set<Promise<void>>();
  open(token: string) {
    const anchor = keeper();
    this.anchors.set(token, anchor);
    this.closing.add(anchor.exited);
    void anchor.exited.then(() => this.closing.delete(anchor.exited));
    return anchor;
  }
  close(token: string) {
    this.anchors.get(token)?.close();
    this.anchors.delete(token);
  }
  async dispose() {
    for (const token of this.anchors.keys()) this.close(token);
    await Promise.all(this.closing);
  }
}
export interface GroupDriver {
  dispose?(): Promise<void>;
  attach(kind: HostGroup["kind"], pid: number, token: string): HostGroup;
  empty(group: HostGroup, token: string, stop: boolean): boolean;
  release(group: HostGroup, token: string): void;
}
class UnverifiedAttachment extends Error {}

export function linuxGroups(): GroupDriver {
  const anchors = new ScopeKeepers();
  return {
    dispose: () => anchors.dispose(),
    attach(kind, pid, token) {
      let anchor: ReturnType<typeof keeper> | undefined;
      let path: string | undefined;
      let moved = false;
      try {
        let parent: string;
        if (kind === "scope") {
          if (!process.env.XDG_RUNTIME_DIR && !process.env.DBUS_SESSION_BUS_ADDRESS)
            throw Error("No user manager");
          anchor = anchors.open(token);
          const unit = "capybara-" + token + ".scope";
          execFileSync(
            "/usr/bin/busctl",
            [
              "--user",
              "call",
              "org.freedesktop.systemd1",
              "/org/freedesktop/systemd1",
              "org.freedesktop.systemd1.Manager",
              "StartTransientUnit",
              "ssa(sv)a(sa(sv))",
              unit,
              "fail",
              "2",
              "PIDs",
              "au",
              "2",
              String(pid),
              String(anchor.pid),
              "Delegate",
              "b",
              "true",
              "0",
            ],
            { stdio: "ignore", timeout: 2000 },
          );
          parent = directory(pid);
          if (basename(parent) !== unit || directory(anchor.pid) !== parent)
            throw Error("Scope unavailable");
        } else parent = directory(process.pid);
        identity(parent);
        const target = join(parent, "capybara-" + token);
        mkdirSync(target);
        path = target;
        const id = identity(target);
        writeFileSync(join(target, "cgroup.procs"), String(pid));
        moved = true;
        if (
          directory(pid) !== target ||
          !populated(target) ||
          readFileSync(join(target, "cgroup.procs"), "utf8").trim() !== String(pid)
        )
          throw Error("Host cgroup not exclusive");
        return { kind, path: target, ...id };
      } catch (error) {
        if (anchor) anchors.close(token);
        if (path)
          try {
            rmdirSync(path);
          } catch {}
        if (moved) throw new UnverifiedAttachment("Cannot verify attached cgroup");
        throw error;
      }
    },
    empty(group, token, stop) {
      verify(group, token);
      if (!populated(group.path)) return true;
      if (stop) writeFileSync(join(group.path, "cgroup.kill"), "1");
      return !populated(group.path);
    },
    release(group, token) {
      try {
        verify(group, token);
        rmdirSync(group.path);
      } catch {
      } finally {
        anchors.close(token);
      }
    },
  };
}

export class HostContainment {
  private fallback = false;
  private probe?: Promise<void>;
  private listeners = new Set<() => void>();
  constructor(
    private platform: NodeJS.Platform = process.platform,
    readonly groups: GroupDriver = linuxGroups(),
  ) {}
  async dispose() {
    await this.probe;
    await this.groups.dispose?.();
  }
  watch(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  downgrade() {
    if (this.fallback) return;
    this.fallback = true;
    for (const notify of this.listeners) notify();
  }
  select(pid: number, token: string) {
    if (this.platform === "linux") {
      for (const kind of ["scope", "subtree"] as const) {
        try {
          return this.groups.attach(kind, pid, token);
        } catch (error) {
          if (error instanceof UnverifiedAttachment) throw error;
        }
      }
    }
    this.downgrade();
    return undefined;
  }
  private async check() {
    if (this.platform !== "linux") return this.downgrade();
    const token = randomBytes(16).toString("hex");
    const child = keeper();
    let group: HostGroup | undefined;
    try {
      group = this.select(child.pid, token);
    } finally {
      child.close();
      await child.exited;
    }
    if (group) {
      try {
        if (!this.groups.empty(group, token, false)) this.downgrade();
      } finally {
        this.groups.release(group, token);
      }
    }
  }
  async mode(): Promise<ContainmentMode> {
    if (!this.fallback) {
      this.probe ??= this.check().catch(() => this.downgrade());
      await this.probe;
    }
    return this.fallback ? "process-group" : "cgroup";
  }
}
