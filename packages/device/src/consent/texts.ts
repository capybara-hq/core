import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/**
 * The texts the owner reads on the machine (device model spec §6.1): the system dialogs, the login
 * question and the consent text `login` prints. Values (plugin, service, program) are inserted as
 * plain text; whoever shows a text passes it as data, never as script or markup.
 */

export type ConsentLanguage = "zh" | "en";

/** The three buttons of every consent dialog, in the language shown. */
export interface DialogButtons {
  allow: string;
  notNow: string;
  never: string;
}

export const DIALOG_TITLE = "Capybara";

export const DIALOG_BUTTONS: Record<ConsentLanguage, DialogButtons> = {
  en: { allow: "Allow", notNow: "Not now", never: "Don't ask again" },
  zh: { allow: "允许", notNow: "暂不", never: "不再询问" },
};

/**
 * Characters a value shown to the owner must not contain: control characters (C0, DEL, C1),
 * format characters (bidi overrides and isolates, zero-width marks) and the line and paragraph
 * separators. A request carrying them could forge lines or reorder text in a dialog or a listing.
 */
export const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Whether `s` can be shown to the owner as plain text ({@link UNSAFE_TEXT_RE}). */
export const isSafeText = (s: string): boolean => !UNSAFE_TEXT_RE.test(s);

/** The host service a dialog names, built only from the request. */
export interface DialogService {
  /** `<extension>.<service>`, the device service id. */
  id: string;
  plugin: string;
  name: string;
  /** The program the service runs (its entry file in the code directory). */
  program: string;
  /** The entry, relative to the code directory: an approval is bound to it with the digest. */
  entry: string;
  /** The SDK digest of the service's files (`deviceServiceFilesDigest`), the one approved. */
  digest: string;
}

/** What a consent dialog asks. */
export type DialogQuestion =
  | { kind: "outside-sandbox" }
  | { kind: "host-services"; service: DialogService }
  | { kind: "service"; service: DialogService; updated: boolean };

/**
 * The question of a dialog, in `lang`. The program is shown JSON-quoted, so whatever its path
 * holds reads as one quoted value.
 */
export function dialogMessage(q: DialogQuestion, lang: ConsentLanguage): string {
  if (q.kind === "outside-sandbox")
    return lang === "zh"
      ? "允许 Capybara 在这台电脑的沙箱外运行你在会话中批准的命令？"
      : "Allow Capybara to run commands you approve in conversations outside the sandbox on this computer?";
  const { plugin, name } = q.service;
  const program = JSON.stringify(q.service.program);
  if (q.kind === "host-services")
    return lang === "zh"
      ? `允许平台信任的插件以你的身份在这台电脑上运行程序？${plugin} 想启动 ${name}（${program}）。`
      : `Allow trusted platform plugins to run programs on this computer as you? ${plugin} wants to start ${name} (${program}).`;
  if (q.updated)
    return lang === "zh"
      ? `${plugin} 已更新，想启动新版的 ${name}：${program}`
      : `${plugin} was updated and wants to start the new ${name}: ${program}`;
  return lang === "zh"
    ? `${plugin} 想以你的身份在这台电脑上启动 ${name}：${program}`
    : `${plugin} wants to start ${name} on this computer as you: ${program}`;
}

/** The question `login` asks once per connection (default No). */
export const LOGIN_QUESTION: Record<ConsentLanguage, string> = {
  en: "Allow trusted platform plugins to run programs on this computer as you? [y/N]",
  zh: "允许平台信任的插件以你的身份在这台电脑上运行程序？[y/N]",
};

/**
 * The consent text `login` prints: what this connection lets the deployment do, what the web can
 * approve, and what the sandbox leaves open, in plain words. Its digest is stored with the consent
 * (`textDigest`).
 */
export const CONSENT_TEXT: Record<ConsentLanguage, string> = {
  en: [
    "Commands from this connection run in a sandbox on this computer. They read your files except " +
      "secrets and this program's own state, write only in the project, in the device's workspace " +
      "(~/.capybara/workspace) and in directories you approve, and reach the public internet but " +
      "not your private network. A conversation without a project writes only in the workspace; " +
      "any other directory needs your approval in the conversation.",
    "In a conversation on the web you can approve more directories, private hosts on your " +
      "network, and running a command outside the sandbox; running outside the sandbox also needs " +
      "your Allow in a dialog on this computer the first time.",
    "Every such approval needs your signature: this computer checks it against the signing keys " +
      "you connect when you confirm this login (a passkey, or the Capybara app on your phone), and " +
      "refuses an approval the deployment made up. The questions this computer asks in a dialog can " +
      "also be answered with one of those keys. Connect only to a deployment you trust: the keys " +
      "pinned now are the ones it trusts from here on (capybara-device keys add pins new ones).",
    "What the sandbox leaves open:",
    "- On macOS a server started in the sandbox that listens on all interfaces can be reached " +
      "from your local network (the sandbox sets HOST=127.0.0.1, so most dev servers listen only " +
      "on this computer).",
    "- The connections on this computer share its loopback (127.0.0.1): one connection's commands " +
      "can reach a server another one started.",
    "- Directories on your PATH inside your home that the sandbox does not list as protected can " +
      "be written when they lie inside an approved directory; a program put there runs when you " +
      "run that command.",
    "- A git directory with an unusual name inside a writable directory (a separate git dir) is " +
      "not protected like .git.",
    "- A hard link you made yourself inside a writable directory to a secret file is readable " +
      "through that link.",
    "- On macOS `git init`, `git clone` and a submodule's first checkout are refused in the " +
      "sandbox; run them yourself or outside the sandbox.",
    "Trusted platform plugins run programs on this computer as you only after you allow them here " +
      "or in a dialog; `capybara-device services revoke --all` takes that back, and " +
      "`capybara-device logout` ends this connection.",
  ].join("\n"),
  zh: [
    "这个连接的命令在这台电脑的沙箱中运行：可以读取你的文件（机密文件和本程序自己的状态除外），只能写入项目、" +
      "设备的工作区（~/.capybara/workspace）和你批准的目录，可以访问公网，不能访问你的内网。" +
      "没有项目的会话只能写入工作区；其他目录需要你在会话中批准。",
    "你可以在网页的会话中批准更多目录、内网主机，以及在沙箱外运行某条命令；第一次在沙箱外运行时，" +
      "还需要你在这台电脑弹出的对话框中点击允许。",
    "每一项这样的批准都需要你的签名：这台电脑用你确认这次登录时连接的签名密钥（通行密钥，或手机上的 " +
      "Capybara 应用）核对，拒绝部署伪造的批准。这台电脑在对话框中问的问题，也可以用这些密钥回答。" +
      "只连接你信任的部署：现在固定下来的密钥就是之后唯一被信任的密钥（capybara-device keys add 可以换新的）。",
    "沙箱没有挡住的地方：",
    "- 在 macOS 上，沙箱中启动的服务如果监听所有网卡，局域网内的设备可以访问它（沙箱设置了 " +
      "HOST=127.0.0.1，大多数开发服务器只监听本机）。",
    "- 这台电脑上的各个连接共用本机回环地址（127.0.0.1）：一个连接的命令可以访问另一个连接启动的服务。",
    "- 家目录中位于 PATH 上、但沙箱没有列为受保护的目录，如果在你批准的目录里，就可以被写入；" +
      "放在那里的程序会在你运行该命令时执行。",
    "- 可写目录中名字特殊的 git 目录（单独的 git 目录）不会像 .git 一样受保护。",
    "- 你自己在可写目录中创建的指向机密文件的硬链接，可以通过这个链接被读取。",
    "- 在 macOS 上，沙箱中会拒绝 `git init`、`git clone` 和子模块的首次检出；请自己运行，或在沙箱外运行。",
    "平台信任的插件只有在你在这里或对话框中允许后，才会以你的身份在这台电脑上运行程序；" +
      "`capybara-device services revoke --all` 可以撤回，`capybara-device logout` 会结束这个连接。",
  ].join("\n"),
};

/**
 * What `capybara-device outside-sandbox on` prints before it asks: what turning the switch on lets
 * through, and what stays open (phase 1 trusts the deployment's record of each approval).
 */
export const OUTSIDE_SANDBOX_TEXT: Record<ConsentLanguage, string> = {
  en: [
    "Once this is on, a command you approve in a conversation to run outside the sandbox runs " +
      "on this computer as you, with everything you can read, write and reach, and this computer " +
      "no longer asks in a dialog first.",
    "Each such command still needs its approval in the conversation, signed with one of your " +
      "signing keys, and runs outside the sandbox for that call only.",
    "What stays open: a delegation you sign (Full access, Approve for me, an automation) lets " +
      "Capybara run commands here without asking you, until it expires.",
    "`capybara-device outside-sandbox off` asks in a dialog again; `capybara-device " +
      "outside-sandbox never` refuses without asking.",
  ].join("\n"),
  zh: [
    "开启后，你在会话中批准在沙箱外运行的命令会以你的身份在这台电脑上运行，可以读写和访问你能访问的一切，" +
      "这台电脑也不再先弹出对话框询问。",
    "每条这样的命令仍需要你在会话中用签名密钥批准，并且只有那一次调用在沙箱外运行。",
    "仍然存在的风险：你签名的委托（完全访问、替我批准、自动化任务）在到期前让 Capybara 无需询问就能在这里运行命令。",
    "`capybara-device outside-sandbox off` 恢复为弹出对话框询问；`capybara-device outside-sandbox never` " +
      "不再询问，直接拒绝。",
  ].join("\n"),
};

/** The question `outside-sandbox on` asks on the terminal (default No). */
export const OUTSIDE_SANDBOX_QUESTION: Record<ConsentLanguage, string> = {
  en: "Allow Capybara to run commands you approve in conversations outside the sandbox on this computer? [y/N]",
  zh: "允许 Capybara 在这台电脑的沙箱外运行你在会话中批准的命令？[y/N]",
};

/** The question `prompts allow` asks on the terminal for a host service (default No). */
export const SERVICE_ALLOW_QUESTION: Record<ConsentLanguage, string> = {
  en: "Allow it with these files? [y/N]",
  zh: "允许它以这些文件运行？[y/N]",
};

/**
 * Said on a machine with pinned keys wherever a consent question waits (§5.4 machine consent from
 * a signed statement): the person may answer it remotely.
 */
export const KEY_ALLOW_HINT: Record<ConsentLanguage, string> = {
  en: "You can also allow this from Capybara with your key.",
  zh: "你也可以在 Capybara 中用你的密钥允许。",
};

/** The digest of the consent text in both languages, stored as `textDigest`. */
export const CONSENT_TEXT_DIGEST = `sha256:${createHash("sha256")
  .update(JSON.stringify({ en: CONSENT_TEXT.en, zh: CONSENT_TEXT.zh }))
  .digest("hex")}`;

const isZh = (locale: string | undefined) => locale !== undefined && /^zh([_-]|$)/i.test(locale);

/** The first of macOS's preferred languages (`defaults read -g AppleLanguages`), if readable. */
export function readAppleLanguage(): string | undefined {
  try {
    const out = execFileSync("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    return /"?([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)"?/.exec(out.replace(/^\s*\(/, ""))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The language of the owner's texts: `LC_ALL`, else `LANG`; when neither is set (a launchd job has
 * none), macOS's preferred language. Chinese for a `zh` locale, English otherwise.
 */
export function consentLanguage(
  o: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    appleLanguage?: () => string | undefined;
  } = {},
): ConsentLanguage {
  const env = o.env ?? process.env;
  const locale = [env.LC_ALL, env.LANG].find((v) => v !== undefined && v !== "" && v !== "C");
  if (locale !== undefined) return isZh(locale) ? "zh" : "en";
  if ((o.platform ?? process.platform) === "darwin")
    return isZh((o.appleLanguage ?? readAppleLanguage)()) ? "zh" : "en";
  return "en";
}
