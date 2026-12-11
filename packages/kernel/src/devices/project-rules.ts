import { ApiError } from "../errors.js";
import type { SandboxMode } from "../sandbox/modes.js";
/** What a project's scope is read from: the device's mode now and the bases it gives. */
export interface DeviceProjectScope {
  mode: SandboxMode;
  /** The workspace root as last known (the held instance's handle). */
  workspace: string;
  /**
   * The home its provider last reported (`devices.report.home`): projects are relative to it and
   * the kernel narrows no path below it (where a project may lie is the provider's rule); null
   * when the provider reports none, and the workspace is the base.
   */
  home: string | null;
  supported: boolean;
  /**
   * A device with an owner (`deviceHasOwner`): a project there becomes a write root, so a
   * directory its machine refuses to write is no project ({@link machineRefusal}).
   */
  owner?: true;
}

type Scope = DeviceProjectScope;

/** The base a relative path resolves against (project root §4.2): the home, else the workspace. */
export const baseOf = (s: Scope, workspace: string = s.workspace): string => s.home ?? workspace;

export const nameInvalid = (name: string): ApiError =>
  new ApiError(
    "device.project_name_invalid",
    `"${clipped(name)}" is not a valid project name: use 1-64 characters, not . or .., without / or control characters, and without leading or trailing spaces`,
  );
export const nameTaken = (name: string): ApiError =>
  new ApiError(
    "device.project_name_taken",
    `This device already has a project named "${clipped(name)}"; pick another name`,
  );
export const projectNotFound = (name: string): ApiError =>
  new ApiError("device.project_not_found", `This device has no project named "${clipped(name)}"`);
/**
 * A path outside what the device lets a project reach: the device's browse scope refused it, or
 * the resolved path is not one a device can hold.
 */
export const outsideMode = (path: string): ApiError =>
  new ApiError(
    "device.project_outside_mode",
    `${clipped(path)} is outside what the device lets a project reach; pick a directory inside its base`,
  );
/**
 * A project directory above the owner's home: named by the project (`name`, when there is one),
 * never by its absolute path, which stays out of the message.
 */
export const tooBroad = (name?: string): ApiError =>
  new ApiError(
    "device.project_path_too_broad",
    `${name === undefined ? "This directory" : `The project "${clipped(name)}"`} holds the owner's home directory (or other people's): pick the project's own directory, a directory below the home`,
  );

const MACHINE_REFUSAL_TEXT: Record<string, { en: string; zh: string }> = {
  root: { en: "the whole disk", zh: "整个磁盘" },
  system: { en: "a system directory", zh: "系统目录" },
  home: { en: "the home directory itself", zh: "用户主目录本身" },
  "home-ancestor": { en: "a directory that holds the home", zh: "包含用户主目录的目录" },
  denied: {
    en: "a place for secrets, credentials or capybara-device's own state",
    zh: "存放密钥、凭据或 capybara-device 自身状态的位置",
  },
  protected: {
    en: "a protected path (shell startup files, ~/.ssh, Git hooks and the like)",
    zh: "受保护的路径（shell 启动文件、~/.ssh、Git 钩子等）",
  },
  invalid: { en: "not a path the computer can hold", zh: "电脑无法使用的路径" },
};

/**
 * A directory a device with an owner never writes (`machineWriteRootRefusal`, `refusal` its kind)
 * offered as a project: `device.project_refused` with a reason naming the refusal (en + zh),
 * never stored, so the kernel never proposes a root the machine refuses.
 */
export const machineRefusal = (path: string, refusal: string): ApiError => {
  const what = MACHINE_REFUSAL_TEXT[refusal] ?? MACHINE_REFUSAL_TEXT.invalid;
  const reason = {
    en: `This computer never lets the agent write in ${clipped(path)}: it is ${what?.en}. Pick the project's own directory.`,
    zh: `这台电脑从不允许智能体写入 ${clipped(path)}：它是${what?.zh}。请选择项目自己的目录。`,
  };
  return new ApiError("device.project_refused", reason.en, [{ reason }]);
};

/** A device-supplied or person-supplied string inside a message, bounded. */
export function clipped(s: string, max = 200): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}
