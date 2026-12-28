import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ConsentLanguage } from "../../consent/texts.js";
import { STAGED_RUNTIME_DIR } from "../../exec/runtime-source.js";
import { pidPath } from "../../pid.js";
import { oldStateDirs } from "../../rules/fixed.js";
import { OLD_FORMAT_FILES, removeOldFormatFiles } from "../../state.js";

/** A real directory (not a symlink) owned by this user. */
function isOwnDirectory(path: string): boolean {
  try {
    const st = lstatSync(path);
    const uid = process.getuid?.();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

/** A regular file, not a symlink. */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * An earlier release's state directory: owned by this user, not a symlink, and holding its
 * markers (`machine.json`, or a `connections/<id>/credential.json` reached without following a
 * symlink).
 */
export function isOldStateDir(dir: string): boolean {
  if (!isOwnDirectory(dir)) return false;
  if (isRegularFile(join(dir, "machine.json"))) return true;
  const connections = join(dir, "connections");
  if (!isOwnDirectory(connections)) return false;
  try {
    return readdirSync(connections).some((id) => {
      const entry = join(connections, id);
      return isOwnDirectory(entry) && isRegularFile(join(entry, "credential.json"));
    });
  } catch {
    return false;
  }
}

/** The top-level entries an earlier release's state directory held: the only ones removed. */
const OLD_STATE_TOP_FILES: readonly string[] = ["machine.json"];
const OLD_STATE_TOP_DIRS: readonly string[] = ["run", ".install-cache", "operation-runtime"];
/** The files an earlier release kept in each `connections/<id>`: the only ones removed there. */
const OLD_STATE_CONNECTION_FILES: readonly string[] = [
  "credential.json",
  "state.lock",
  "pid",
  "commands.log",
  "service.log",
  "operation-files.lock",
  ...OLD_FORMAT_FILES,
];

/** `name`, or a leftover temporary copy of it (`<name>.<anything>.tmp`). */
function isOwnedName(name: string, owned: readonly string[]): boolean {
  return owned.some((o) => name === o || (name.startsWith(`${o}.`) && name.endsWith(".tmp")));
}

/** Removes `path` when it is an empty real directory; whether it is gone. */
function rmdirIfEmpty(path: string): boolean {
  try {
    if (!isOwnDirectory(path) || readdirSync(path).length > 0) return false;
    rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}

function collectCredentialWorkDirs(connections: string, ids: readonly string[]): string[] {
  const workDirs: string[] = [];
  for (const id of ids) {
    const file = join(connections, id, "credential.json");
    if (!isOwnDirectory(join(connections, id)) || !isRegularFile(file)) continue;
    try {
      const stored = (JSON.parse(readFileSync(file, "utf8")) as { dir?: unknown }).dir;
      if (typeof stored === "string" && isAbsolute(stored)) workDirs.push(resolve(stored));
    } catch {
      // unreadable: it names no directory
    }
  }
  return workDirs;
}

/**
 * Removes an earlier release's state from `dir` ({@link isOldStateDir}) without ever deleting
 * recursively what the program did not own: only `machine.json`, the program's own trees (`run`,
 * `.install-cache`, `operation-runtime`) and each connection's own files go. Old releases could keep
 * working directories in the same place (`XDG_CONFIG_HOME=$HOME` names `~/capybara-device`, also
 * the old working-directory root): a path that equals or contains a working directory a stored
 * credential names is never removed, and neither is a symlink. The directory itself goes only once
 * empty. Returns the top-level names left behind (empty when `dir` is gone).
 */
export function removeOldState(dir: string): string[] {
  const connections = join(dir, "connections");
  const ids = isOwnDirectory(connections) ? readdirSync(connections) : [];
  // the working directories the stored credentials name (best effort)
  const workDirs = collectCredentialWorkDirs(connections, ids);
  const holdsWork = (path: string): boolean => {
    const p = resolve(path);
    return workDirs.some((w) => w === p || w.startsWith(`${p}${sep}`));
  };
  const removeFile = (path: string): void => {
    if (isRegularFile(path) && !holdsWork(path)) rmSync(path, { force: true });
  };
  for (const id of ids) {
    const conn = join(connections, id);
    if (!isOwnDirectory(conn) || holdsWork(conn)) continue;
    for (const name of readdirSync(conn)) {
      if (isOwnedName(name, OLD_STATE_CONNECTION_FILES)) removeFile(join(conn, name));
    }
    rmdirIfEmpty(conn);
  }
  if (!holdsWork(connections)) rmdirIfEmpty(connections);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (isOwnedName(name, OLD_STATE_TOP_FILES)) removeFile(path);
    // the program's own trees: real directories only, never one holding a working directory
    else if (OLD_STATE_TOP_DIRS.includes(name) && isOwnDirectory(path) && !holdsWork(path)) {
      rmSync(path, { recursive: true, force: true });
    }
  }
  if (rmdirIfEmpty(dir)) return [];
  return readdirSync(dir).sort();
}

/**
 * The old format is never read: what it left in this connection or the state directory goes;
 * other connections are never swept.
 */
export function cleanupConnectionOldFormat(
  connDir: string,
  machineDir: string,
  lang: ConsentLanguage,
  out: (line: string) => void,
  err: (line: string) => void,
): void {
  for (const d of [connDir, machineDir]) {
    try {
      const removed = removeOldFormatFiles(d);
      // the staged runtime of a connection whose program is not running is staged again
      // at its next start. Preserve it even if a PID file cannot be verified by ps.
      const staged = join(d, STAGED_RUNTIME_DIR);
      if (d !== machineDir && existsSync(staged) && !existsSync(pidPath(d))) {
        rmSync(staged, { recursive: true, force: true });
        out(
          lang === "zh"
            ? `已清理运行时缓存 ${staged}，下次启动时将重新生成。`
            : `Cleared cached runtime at ${staged}. It will be staged again at the next start.`,
        );
      }
      if (removed.length > 0)
        out(
          lang === "zh"
            ? `已删除 ${d} 中的旧格式文件：${removed.join("、")}`
            : `Removed old-format files from ${d}: ${removed.join(", ")}`,
        );
    } catch (e) {
      err(
        lang === "zh"
          ? `无法清理 ${d} 中的旧格式文件或运行时缓存：${(e as Error).message}`
          : `Cannot remove old-format files or cached runtime from ${d}: ${(e as Error).message}`,
      );
    }
  }
}

function oldStateRemovalLine(lang: ConsentLanguage, old: string, left: readonly string[]): string {
  if (lang === "zh") {
    return left.length === 0
      ? `已删除旧版本的状态目录 ${old}。`
      : `已清理旧版本的状态。${old} 中仍有其他文件，已保留：${left.join("、")}。`;
  }
  return left.length === 0
    ? `Removed the state directory of an earlier release: ${old}`
    : `Removed the state of an earlier release. Left ${old} (holds files that are not state: ${left.join(", ")})`;
}

/**
 * The state directory of an earlier release goes once the new login is stored: it holds
 * credentials of devices this program no longer serves.
 */
export function cleanupOldStateDirs(
  home: string,
  machineDir: string,
  env: NodeJS.ProcessEnv,
  lang: ConsentLanguage,
  out: (line: string) => void,
  err: (line: string) => void,
): void {
  for (const old of oldStateDirs(home, env)) {
    if (old === machineDir || !existsSync(old)) continue;
    // only what is certainly an old state directory goes: `XDG_CONFIG_HOME=$HOME` names
    // ~/capybara-device, which held people's working directories in old releases
    if (!isOldStateDir(old)) {
      out(
        lang === "zh"
          ? `已保留 ${old}，无法确认这是旧版本的状态目录。`
          : `Left ${old} in place: it does not look like the state directory of an earlier release`,
      );
      continue;
    }
    try {
      const left = removeOldState(old);
      out(oldStateRemovalLine(lang, old, left));
    } catch (e) {
      err(
        lang === "zh"
          ? `无法清理旧版本的状态目录 ${old}：${(e as Error).message}`
          : `Cannot remove the state directory of an earlier release ${old}: ${(e as Error).message}`,
      );
    }
  }
}
