/** The language of kernel IM text: the recipient's, else the org's (`orgs.settings.locale`). */
export type ChannelLocale = "zh" | "en";

/**
 * 机器人在 IM 里说的固定话术（全部集中在这里，zh / en 同步）. Chosen per recipient (run context spec
 * §3.4): the sender's platform language, else their latest web language, else the org's.
 * 模型回复不经过这里，原样转换为 IM 富文本、不翻译。
 * `{product}` is the platform name (`platform.name`): {@link phrase} requires it for those phrases.
 */
export const CHANNEL_PHRASES = {
  /** 私聊 `/new` 之后。 */
  newConversation: { zh: "已开始新对话", en: "Started a new conversation." },
  /** Direct message `/device`: lists the usable devices (`{list}` one per line, the current one marked). */
  deviceList: {
    zh: "你的设备：\n{list}\n发送 /device <名称> 选择下一个新对话使用的设备。",
    en: "Your devices:\n{list}\nSend /device <name> to choose the one your next new conversation uses.",
  },
  /** After a direct message `/device <name>` (`{name}` is the device's name). */
  deviceSwitched: {
    zh: "下一个新对话将使用设备「{name}」，发送 /new 开始。",
    en: "Your next new conversation will use the device \u201c{name}\u201d; send /new to start one.",
  },
  /** `/device <name>` matches no usable device (`{list}` as in deviceList). */
  deviceUnknown: {
    zh: "没有找到名为「{name}」的设备。你的设备：\n{list}",
    en: "No device named \u201c{name}\u201d. Your devices:\n{list}",
  },
  /** `/device <name>` names an existing device that is unavailable now (`{list}` as in deviceList). */
  deviceUnavailable: {
    zh: "设备「{name}」当前不可用（它的设备提供方在该组织未启用或未安装，文件仍保留）。你的设备：\n{list}",
    en: "The device \u201c{name}\u201d is unavailable: its device provider is off in this organization or not installed (its files are kept). Your devices:\n{list}",
  },
  /** Direct message `/device` when the person has no usable device (no device provider on in the org). */
  deviceNone: {
    zh: "你目前没有可用的设备。",
    en: "You have no usable devices.",
  },
  /** The mark of the current IM default device in the device list. */
  deviceCurrent: { zh: "（当前）", en: " (current)" },
  /** 未绑定的人在私聊里发消息：附绑定卡片。 */
  bindPrompt: {
    zh: "请先绑定你的 {product} 账号，再与我对话。",
    en: "Please link your {product} account before chatting with me.",
  },
  /** 未绑定的人在群里 @ 机器人：绑定链接只在私聊里发（群里谁都能点）。 */
  bindInDm: {
    zh: "请先私聊我，绑定你的 {product} 账号。",
    en: "Please send me a direct message to link your {product} account first.",
  },
  /** 无法生成绑定链接（部署未配置 http.publicUrl）。 */
  bindUnavailable: {
    zh: "暂时无法识别你的身份，请联系管理员。",
    en: "I can't identify you yet. Please contact an administrator.",
  },
  /** 已绑定账号但不是该组织成员。 */
  notMember: {
    zh: "你的账号不是该组织的成员，请联系管理员。",
    en: "Your account is not a member of this organization. Please contact an administrator.",
  },
  /** 匿名策略下，连接绑定的 agent 不是全组织可见。 */
  anonymousNotAllowed: {
    zh: "此助手不对匿名访客开放，请联系管理员。",
    en: "This assistant is not available to anonymous guests. Please contact an administrator.",
  },
  /** 连接绑定的 agent 对此人不可用（可见范围不含此人、已删除）。 */
  agentUnavailable: {
    zh: "你无权使用此助手，请联系管理员。",
    en: "You don't have access to this assistant. Please contact an administrator.",
  },
  /** 卡片操作：点击者不是审批人 / 不是提问的发起人（或请求不在该组织）。 */
  cannotHandle: { zh: "你不能处理这条请求。", en: "You can't handle this request." },
  /** 卡片操作：请求已被处理、已过期或已取消。 */
  alreadyHandled: {
    zh: "这条请求已经处理过了。",
    en: "This request has already been handled.",
  },
  /** 卡片操作：回答不符合表单，或审批范围不允许。 */
  invalidAction: {
    zh: "无法完成这个操作，请到网页上处理。",
    en: "That action isn't valid here. Please handle it on the web.",
  },
  /** 审批卡片的标题与随附文本。 */
  directChat: { zh: "直接聊", en: "Direct chat" },
  approvalTitle: { zh: "需要你的批准", en: "Approval required" },
  deviceApprovalOnWeb: {
    zh: "在 {product} 中确认设备权限",
    en: "Review device access in {product}",
  },
  siteApprovalOnWeb: { zh: "请在网页上审批此网站操作", en: "Review this site action on the web" },
  /** A network ask's card title for one host (`{host}`; network ask-to-allow spec §6.5). */
  networkTitleOne: {
    zh: "智能体想访问 {host}，允许吗？",
    en: "The agent wants to reach {host}. Allow?",
  },
  /** A network ask's card title for several hosts (`{n}`). */
  networkTitleMany: {
    zh: "智能体想访问 {n} 个域名，允许吗？",
    en: "The agent wants to reach {n} domains. Allow?",
  },
  /** A device service's network ask, one host (`{host}`; browser use spec §7.1). */
  networkServiceTitle: {
    zh: "智能体的浏览器想访问 {host}",
    en: "The agent's browser wants to reach {host}",
  },
  /** A loopback port ask's card title (`{port}`; browser loopback port grants). */
  loopbackTitle: {
    zh: "允许浏览器访问本机端口 {port}？",
    en: "Allow the browser to reach port {port} on this device?",
  },
  /** Under a loopback port ask's title: the port is a well-known database port. */
  loopbackDatabase: { zh: "这是一个本地数据库端口。", en: "This is a local database port." },
  /** A loopback port ask's one button: the grant for this conversation. */
  loopbackAllow: { zh: "允许本会话访问", en: "Allow for this conversation" },
  /** Under a device service's network ask: open network mode stops the asks. */
  networkServiceNote: {
    zh: "开放网络模式下不会再询问",
    en: "Open network mode stops these asks",
  },
  /** Under a network ask's host list: an IM card has no per-host choice (spec §6.4). */
  networkAllHosts: {
    zh: "这个决定对以上所有域名生效",
    en: "This decision applies to all the domains above",
  },
  /** A network ask's "once" button: a run grant (only with per-operation hosts). */
  networkAllowOnce: { zh: "这次允许", en: "Allow this time" },
  /** A network ask's "always" button: the hosts join the device's own network list. */
  networkAddToDevice: { zh: "加入此设备的列表", en: "Add to this device's list" },
  /** The preview line saying when "always" applies (`{label}`, `{applies}`). */
  networkAppliesLine: { zh: "{label}：{applies}", en: "{label}: {applies}" },
  /** When hosts added to the device's list apply (device-provider spec §6.3), as the web says. */
  "networkApplies.next-command": { zh: "从下一条命令起生效", en: "Applies from the next command" },
  "networkApplies.next-use": {
    zh: "下次使用这台设备时生效",
    en: "Applies the next time the device is used",
  },
  "networkApplies.files-reset": { zh: "重建文件后生效", en: "Applies after the files are rebuilt" },
  /** A git push ask's card title (`{repo}`; sandbox git credentials spec §7). */
  gitTitle: {
    zh: "智能体想推送到 {repo}，允许吗？",
    en: "The agent wants to push to {repo}. Allow?",
  },
  /** A git push ask's 「once」 button. */
  gitAllowOnce: { zh: "这次允许", en: "Allow this time" },
  /** A git push ask's 「always」 button: the person's standing allow for the repository. */
  gitAllowAlways: { zh: "这个仓库一直允许", en: "Always allow this repository" },
  /** A command review ask's card title (auto mode spec §5.4). */
  commandTitle: {
    zh: "智能体想运行这条命令，允许吗？",
    en: "The agent wants to run this command. Allow?",
  },
  /** A file-write review ask's card title (the path is in the preview). */
  commandWriteTitle: {
    zh: "智能体想写入这个文件，允许吗？",
    en: "The agent wants to write this file. Allow?",
  },
  /** A file-read review ask's card title (the path is in the preview). */
  commandReadTitle: {
    zh: "智能体想读取这个文件，允许吗？",
    en: "The agent wants to read this file. Allow?",
  },
  /** A file-write crossing's preview line: the file is outside what the agent may write now. */
  commandWriteLine: {
    zh: "这个文件不在智能体现在可以写入的范围内。允许后，仅这一次调用可以写入它所在的目录。",
    en: "This file is outside what the agent may write now. If you allow it, only this call may write in its directory.",
  },
  /** A file-read crossing's preview line: the file is outside what the agent may read now. */
  commandReadLine: {
    zh: "这个文件不在智能体现在可以读取的范围内。允许后，仅这一次调用可以读取它所在的目录。",
    en: "This file is outside what the agent may read now. If you allow it, only this call may read its directory.",
  },
  /** A per-call sandbox escalation ask's card title (approval profiles design). */
  escalationTitle: {
    zh: "智能体想在沙箱外运行这条命令，允许吗？",
    en: "The agent wants to run this command outside the sandbox. Allow?",
  },
  /** A background sandbox escalation ask's card title. */
  escalationBackgroundTitle: {
    zh: "智能体想在沙箱外后台启动这条命令，允许吗？",
    en: "The agent wants to start this command in the background outside the sandbox. Allow?",
  },
  /** An escalation card's first line: what approving allows. */
  escalationLine: {
    zh: "仅本次调用在沙箱外运行，可完整访问此设备的文件和网络。",
    en: "Runs outside the sandbox for this call only, with full access to this device's files and network.",
  },
  /** A background escalation's line (`{minutes}`: its deadline). */
  escalationBackgroundLimit: {
    zh: "启动一个后台进程，它在沙箱外持续运行，直到自行退出或被停止，最长 {minutes} 分钟。",
    en: "Starts a background process that keeps running outside the sandbox until it exits or is stopped, at most {minutes} minutes.",
  },
  /** A background escalation's line without a known deadline. */
  escalationBackground: {
    zh: "启动一个后台进程，它在沙箱外持续运行，直到自行退出或被停止。",
    en: "Starts a background process that keeps running outside the sandbox until it exits or is stopped.",
  },
  /** An approval card's line about the file the call takes (`{name}`, `{size}`, `{sha}`: 12 hex). */
  approvalFile: {
    zh: "文件：{name}（{size}，sha256 {sha}）",
    en: "File: {name} ({size}, sha256 {sha})",
  },
  /** An escalation card's working directory line (`{dir}`). */
  escalationCwd: { zh: "运行目录：{dir}", en: "Runs in: {dir}" },
  /** An escalation card's justification line (`{text}`: the agent's words, quoted). */
  escalationJustification: {
    zh: "智能体给出的理由：{text}",
    en: "Justification (from the agent): {text}",
  },
  /** A command review ask's 「once」 button. */
  commandAllowOnce: { zh: "允许一次", en: "Allow once" },
  /** A command review ask's 「session」 button: remembers the rule for the conversation. */
  commandAllowSession: { zh: "本会话允许同类", en: "Allow this kind for this conversation" },
  /** 提问卡片的随附文本。 */
  questionTitle: { zh: "需要你的回答", en: "Your input is needed" },
  /** 连接卡片的随附文本。 */
  connectTitle: { zh: "需要先完成连接器授权", en: "A connector needs to be connected first" },
  /** A person-field approval (secrets typed on the web) with one field: the bind card's text. */
  personFieldOnWeb: {
    zh: "需要在网页填写 1 项",
    en: "1 field to fill in on the web",
  },
  /** A person-field approval with several fields: the bind card's text; `{count}` fields. */
  personFieldsOnWeb: {
    zh: "需要在网页填写 {count} 项",
    en: "{count} fields to fill in on the web",
  },
  /** 部署未配置 http.publicUrl，无法给出网页链接与卡片时的退回文本。 */
  handleOnWeb: {
    zh: "有一条请求需要你到 {product} 网页上处理。",
    en: "A request is waiting for you in {product} on the web.",
  },
  /**
   * Phase D: `/name args` named an invocable skill, but the kernel refused to render it
   * (`validation_failed`: arguments or the rendered skill over the limits); the message was posted
   * as typed instead (batch 4 review m2).
   */
  skillNotRun: {
    zh: "技能没有运行：参数或技能内容过长。你的消息已按普通文本发送。",
    en: "The skill was not run: its arguments or instructions are too long. Your message was sent as plain text.",
  },
  /**
   * Project root spec §4.6: `/project:<name>` named a skill of the conversation's project, but the
   * kernel refused it (`skill.project_unavailable`, one phrase per reason); nothing was posted.
   */
  projectSkillGone: {
    zh: "项目技能没有运行：项目或它的 SKILL.md 已不在设备上。你的消息没有发送。",
    en: "The project skill was not run: the project is no longer on the device. Your message was not sent.",
  },
  projectSkillOutsideMode: {
    zh: "项目技能没有运行：设备当前的运行模式读不到它。你的消息没有发送。",
    en: "The project skill was not run: the device's current mode cannot read it. Your message was not sent.",
  },
  projectSkillUnreadable: {
    zh: "项目技能没有运行：读取设备上的 SKILL.md 失败，请稍后重试。你的消息没有发送。",
    en: "The project skill was not run: reading its SKILL.md on the device failed; try again later. Your message was not sent.",
  },
  projectSkillUnparsable: {
    zh: "项目技能没有运行：它的 SKILL.md 格式不正确，请在项目里修正。你的消息没有发送。",
    en: "The project skill was not run: its SKILL.md is not valid; fix it in the project. Your message was not sent.",
  },
  projectSkillUnsupported: {
    zh: "项目技能没有运行：这台设备不支持项目。你的消息没有发送。",
    en: "The project skill was not run: this device does not support projects. Your message was not sent.",
  },
  projectSkillRemoved: {
    zh: "项目技能没有运行：这个项目已从设备的项目中移除。你的消息没有发送。",
    en: "The project skill was not run: the project was removed from the device's projects. Your message was not sent.",
  },
  projectSkillToolOff: {
    zh: "项目技能没有运行：这个智能体不能加载项目技能，请为它打开 Skill 工具。你的消息没有发送。",
    en: "The project skill was not run: this agent cannot load project skills; turn on its Skill tool. Your message was not sent.",
  },
  /** A conversation file too large (or not sendable) for the IM chat; `{name}` is already code. */
  fileOnWeb: {
    zh: "{name}（{size}）在网页会话里：{url}",
    en: "{name} ({size}) is in the web conversation: {url}",
  },
  /** The same without a web link (no public base URL configured). */
  fileOnWebNoLink: {
    zh: "{name}（{size}）已交付，请在网页上打开 {product} 中的这个会话获取。",
    en: "{name} ({size}) was delivered; open the conversation in {product} on the web to get it.",
  },
  /**
   * The root message of a native file delivery (a scheduled group run's first post); `{name}` is
   * already code. Neutral about the outcome: the platform may still refuse the file, and then the
   * link line follows it.
   */
  fileRoot: { zh: "文件 {name}：", en: "File {name}:" },
  /** A run started, on a channel that cannot edit messages (no progress card, spec §6.2). */
  runStarted: { zh: "已开始处理", en: "Working on it" },
  /** The merged message of a run's handoff links after its answer (`{n}`: how many). */
  handoffs: { zh: "需要你处理（{n}）", en: "Needs your action ({n})" },
  /** 运行被中止（收尾挂着的草稿时附在已有文本之后）。 */
  runStopped: { zh: "已停止。", en: "Stopped." },
  /** 运行失败。 */
  runLoop: {
    zh: "运行重复执行且没有进展，已停止。",
    en: "Stopped because the run was repeating without progress.",
  },
  runFailed: {
    zh: "抱歉，出错了，请稍后再试。",
    en: "Sorry, something went wrong. Please try again later.",
  },
} as const satisfies Record<string, Record<ChannelLocale, string>>;

export type ChannelPhrase = keyof typeof CHANNEL_PHRASES;

/** The phrases that name the platform (`{product}`): {@link phrase} takes the name for them. */
export type ProductPhrase = {
  [K in ChannelPhrase]: (typeof CHANNEL_PHRASES)[K]["en"] extends `${string}{product}${string}`
    ? K
    : never;
}[ChannelPhrase];

/**
 * One phrase in `locale`. A phrase that names the platform takes its name (`productName(config)`,
 * read at each use: `platform.name` is hot), which replaces `{product}`.
 */
export function phrase<K extends ChannelPhrase>(
  key: K,
  locale: ChannelLocale,
  ...product: K extends ProductPhrase ? [product: string] : []
): string {
  const text: string = CHANNEL_PHRASES[key][locale];
  const name = product[0];
  // a function replacement: `$&` in a name is text, not a pattern
  return name === undefined ? text : text.replaceAll("{product}", () => name);
}
