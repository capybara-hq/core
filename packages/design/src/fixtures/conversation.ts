/**
 * Conversation-page fixtures (UI refresh B): the fixed sample data of the B reference blocks
 * (docs/design/reference/src) and, later, the `/dev/ui` conversation blocks. Pure data, no React.
 * Structure and counts follow the canvas conversation boards (tool calls, human in the loop,
 * sub-agents, files, right panel); every name is a placeholder (示例组织, 研究助手, Acme…).
 */

import type { ImageRatio } from "../conversation/image-ratios";
import type { PresetId } from "../display/avatar-presets";
import type { IconName } from "../icons/paths";

// ── Page, agent, models ─────────────────────────────────────────────────────

export type FixtureModelOption = { id: string; label: string; efforts?: string[] };
export type FixtureModelGroup = { provider: string; label: string; models: FixtureModelOption[] };

/**
 * A long model list (§6.16.3 state `long`): two providers of fifty models each, the checked one
 * deep in the second group, so the menu is capped, filtered and scrolled to the checked model.
 */
export const LONG_MODELS_FIXTURE: {
  groups: { provider: string; label: string; models: { id: string; label: string }[] }[];
  /** The checked model's id. */
  selected: string;
  /** What the filter field holds in the reference block (empty: the whole list). */
  query: string;
} = {
  groups: [
    { provider: "acme", label: "Acme Cloud" },
    { provider: "north", label: "North AI" },
  ].map((g, gi) => ({
    ...g,
    models: Array.from({ length: 50 }, (_, i) => {
      const n = gi * 50 + i + 1;
      return { id: `model-${n}`, label: `${g.provider}-chat-${String(n).padStart(3, "0")}` };
    }),
  })),
  selected: "model-80",
  query: "",
};

/**
 * The model menu's unavailable rows (§6.16.3 state `unavailable`): under the first provider of
 * CONV_FIXTURE, one model the org turned off that the member may ask for and one already asked
 * for (pending, no action).
 */
export const PICKER_UNAVAILABLE_FIXTURE: {
  /** The provider (CONV_FIXTURE.models) whose group the rows follow. */
  provider: string;
  rows: { id: string; label: string; status: string; action?: string }[];
} = {
  provider: "anthropic",
  rows: [
    { id: "claude-vision", label: "vision 5", status: "本组织未启用", action: "申请启用" },
    { id: "claude-audio", label: "audio 5", status: "已向组织管理员发送申请" },
  ],
};

export const CONV_FIXTURE: {
  title: string;
  /** A 60-character CJK title for the long-title block. */
  longTitle: string;
  /** Start time of an untitled conversation (`未命名会话 · MM-DD HH:mm`). */
  untitledAt: string;
  agent: { id: string; name: string };
  /** The agent dropdown of a new conversation. */
  agents: { id: string; name: string }[];
  /** Chat models of the org's providers, the agent's own model first (spec §5.2). */
  models: FixtureModelGroup[];
  effortLabels: Record<string, string>;
  selected: { provider: string; model: string; effort: string };
  /** The model with no declared effort (the composer hides the effort dropdown). */
  noEffortModel: { provider: string; model: string };
  path: string;
  stats: { turns: number; elapsed: string; context: string; status: string; version: string };
  user: { text: string; second: string };
} = {
  title: "分析 9 月示例表差异",
  longTitle:
    "请根据上一季度各事业部提交的经营数据汇总表逐项核对收入成本费用并给出差异原因分析和改进建议清单以及后续跟踪计划",
  untitledAt: "2026-10-26T14:32:00+08:00",
  agent: { id: "agt_research", name: "研究助手" },
  agents: [
    { id: "agt_research", name: "研究助手" },
    { id: "agt_support", name: "客服分流" },
    { id: "agt_weekly", name: "周报助手" },
  ],
  models: [
    {
      provider: "anthropic",
      label: "Anthropic",
      models: [
        { id: "claude-opus-5-5", label: "opus 5.5", efforts: ["low", "medium", "high", "max"] },
        { id: "claude-sonnet-5", label: "sonnet 5", efforts: ["low", "medium", "high"] },
      ],
    },
    {
      provider: "deepseek",
      label: "DeepSeek",
      models: [{ id: "deepseek-chat", label: "deepseek-chat" }],
    },
  ],
  effortLabels: { low: "低", medium: "中等", high: "高", xhigh: "很高", max: "最高" },
  selected: { provider: "anthropic", model: "claude-opus-5-5", effort: "medium" },
  noEffortModel: { provider: "deepseek", model: "deepseek-chat" },
  path: "grant@示例组织:/chat/9f3a",
  stats: { turns: 14, elapsed: "1 分 03 秒", context: "43%", status: "运行中", version: "v0.1.0" },
  user: {
    text: "帮我核对一下 9 月示例表的差异，列出原因",
    second: "看看文档目录的结构。",
  },
};

/** The composer's device picker (spec §6.16.2): the choices, one of them not usable. */
export const DEVICE_FIXTURE = {
  selected: "dev-docker",
  items: [
    { id: "dev-docker", label: "开发沙盒" },
    { id: "prod-cloud", label: "云端设备", tag: "未配置", disabled: true },
  ],
} as const;

/**
 * The composer's project picker (spec §6.16.2 "Top strip"): the device's projects after free mode
 * (no project), one name long enough to give way in a short strip.
 */
export const PROJECT_FIXTURE = {
  selected: "capybara-core",
  items: [
    { id: "free", label: "自由模式" },
    { id: "capybara-core", label: "capybara-core" },
    { id: "billing-reconciliation-service", label: "billing-reconciliation-service" },
  ],
} as const;

/**
 * The composer's permission picker (spec §6.16.3 state `permission`): three described rows with an
 * icon each, in the same neutral colors, all choosable (the Auto profile needs no device, its tag is the transient check); the
 * review note and an org admin's settings action.
 */
export const PERMISSION_FIXTURE = {
  label: "权限",
  selected: "approve-for-me",
  items: [
    {
      id: "request-approval",
      label: "请求批准",
      icon: "hand",
      description: "每一步都先问你",
    },
    {
      id: "approve-for-me",
      label: "帮我批准",
      icon: "shield-check",
      description: "审查模型替你判断，拿不准再问你",
    },
    {
      id: "full-access",
      label: "自动模式",
      icon: "lock-open",
      description: "不再询问，需要密钥或他人批准时除外",
      // the device's check is still running: a transient tag, the profile stays choosable
      tag: "检查中",
    },
  ],
  note: "设备启动时检查。",
  action: { label: "设置审查模型", icon: "settings" },
} as const;

/**
 * The composer's mode menu (§6.16.3a): the profiles of {@link PERMISSION_FIXTURE} (Auto
 * choosable here), the Shift+Tab hint, the effort segments and a locked reason.
 */
export const MODE_MENU_FIXTURE = {
  label: "权限",
  hint: { keys: ["⇧", "Tab"], text: "切换" },
  selected: "approve-for-me",
  /** The effort label; the efforts and the chosen one are the selected model's (`CONV_FIXTURE`). */
  effortLabel: "思考档位",
  locked: "跟随主对话的权限",
  /** The standing line after the head (the `notice` state): a device that cannot enforce its sandbox. */
  notice: "此设备的运行环境无法执行沙箱限制，设备工具暂时无法运行。",
} as const;

/** Composer, title bar and panel copy of the reference pages (zh; product copy goes through i18n). */
export const CONV_COPY = {
  placeholder: "输入消息，/ 使用命令",
  newPlaceholder: "想让 研究助手 做什么？",
  runningHint: "运行中发送的消息会在下一步交给智能体",
  attach: "添加附件",
  send: "发送",
  stop: "停止",
  agent: "切换智能体",
  model: "切换模型",
  effort: "思考档位",
  agentLocked: "发送第一条消息后不能再换智能体",
  device: "切换设备",
  deviceLocked: "发送第一条消息后不能再换设备",
  project: "切换项目",
  projectLocked: "发送第一条消息后不能再换项目",
  place: "运行位置",
  modelHint: "从下一条消息起生效",
  properties: "属性面板",
  files: "文件",
  more: "更多",
  rename: "重命名",
  copyLink: "复制链接",
  delete: "删除会话",
  close: "关闭",
  back: "返回",
  fullscreen: "全屏",
  download: "下载",
  openInPanel: "在右侧面板打开",
  collapse: "收起",
  retry: "重试",
  failedToLoad: "加载失败",
  copyOutput: "复制输出",
  viewAll: "查看全文",
  open: "打开",
} as const;

/**
 * The composer's prompt suggestion (spec §6.16.2 state `suggestion`): the placeholder text and the
 * touch button's label and accessible name.
 */
export const SUGGESTION_FIXTURE = {
  text: "把汇总表导出成 CSV",
  hint: "按 Tab 使用建议",
  use: "使用建议",
  useNamed: "使用建议：把汇总表导出成 CSV",
} as const;

// ── Tool calls ──────────────────────────────────────────────────────────────

export type FixtureDiffLine = {
  kind: "ctx" | "add" | "del";
  old?: number;
  new?: number;
  text: string;
};

export type FixtureTool = {
  id: string;
  kind:
    | "command"
    | "read"
    | "edit"
    | "search"
    | "connector"
    | "meta"
    | "task"
    | "question"
    | "tool";
  /**
   * The bold name: a builtin's tool name ("Bash", "Read"), or the connector's / plugin's display
   * name of a connector or extension tool.
   */
  name: string;
  /** A connector or extension tool's local name, shown in brackets. */
  tool?: string;
  /** The tool's declared title (the row's tooltip). */
  tooltip?: string;
  /** A shell command's `description`. */
  description?: string;
  /** Key arguments, shown in body color. */
  keyArg?: string;
  /** The key argument is a guess not confirmed yet (the muted `tool.keyArgGuess` prefix, §6.16.9). */
  keyArgGuess?: boolean;
  /** Extra info after the key arguments (faint). */
  extra?: string;
  /** A finished command's exit code: named on the row only when not zero (§6.16.9). */
  exitCode?: number;
  /** `streaming`: the model is still writing the input (§6.16.9). */
  status: "streaming" | "running" | "done" | "failed";
  /** A streaming call's progress: lines when counted, the size, and the generic wording. */
  progress?: { lines?: number; bytes: number; generic?: boolean };
  /**
   * A streaming call's live diff form (§6.16.10 Live): the edit form (`gutter: "pending"`), the
   * writing form (`preview`), base lines not reached yet (`pending`), and for a live tail the whole
   * text's line count (`totalLines`: the earlier lines are left out).
   */
  live?: { gutter?: "pending"; pending?: number; preview?: boolean; totalLines?: number };
  /** A running call that waits for a person (§6.16.9): no spinner, no timer. */
  waiting?: "approval" | "input" | "connect";
  elapsed?: string;
  durationMs?: number;
  input?: [string, string][];
  command?: string;
  output?: string;
  outputBytes?: number;
  error?: string;
  diff?: FixtureDiffLine[];
  added?: number;
  removed?: number;
  /** A crossing Auto granted by itself (§6.16.9 "approved automatically"). */
  autoGranted?: "directory" | "host" | "outside-sandbox" | "sensitive" | "loopback-port";
  autoGrantedPort?: number;
  /** A command the review admitted to run outside the OS sandbox (§6.16.9). */
  outsideSandbox?: boolean;
  /** Who approved the call without asking the person (§6.16.9 "approved automatically"). */
  approvedBy?: "auto" | "review-model";
  /** Images the call's result carried (§6.16.9 result images): names only, drawn as empty thumbnails. */
  images?: string[];
  /** An ended question's answers (§6.16.9 question tool): each question and its answer, or none. */
  answers?: {
    outcome: "answered" | "skipped" | "none";
    pairs: { question: string; answer: string | null }[];
  };
};

const cmd = (
  id: string,
  description: string,
  status: FixtureTool["status"] = "done",
): FixtureTool => ({
  id,
  kind: "command",
  name: "Bash",
  description,
  status,
  ...(status === "failed" ? { error: "退出码 1" } : {}),
});

export const TOOL_FIXTURES: Record<
  | "single"
  | "running"
  | "done"
  | "doneFailed"
  | "oneObject"
  | "expanded"
  | "diff"
  | "largeOutput"
  | "images"
  | "hookDenied"
  | "waiting"
  | "answered"
  | "autoGranted"
  | "exitCode"
  | "autoApproved"
  | "reviewApproved"
  | "resultFacts"
  | "streaming"
  | "live",
  FixtureTool[]
> = {
  // Two separate single calls (each one line, no box).
  single: [
    {
      id: "t_single_search",
      kind: "connector",
      name: "Acme 工单",
      tool: "search_tickets",
      tooltip: "搜索工单",
      keyArg: "#反馈 本周",
      extra: "42 条",
      status: "done",
    },
    {
      id: "t_single_read",
      kind: "read",
      name: "Read",
      keyArg: "reports/2026-09/示例表.xlsx",
      extra: "第 1–120 行",
      status: "done",
    },
  ],
  running: [
    cmd("t_run_1", "导出流程节点并搜索映射逻辑"),
    cmd("t_run_2", "检查计算节点配置"),
    { ...cmd("t_run_3", "按编号拉取计算代码", "running"), elapsed: "12 秒" },
  ],
  // 6 commands and 2 tools, none failed.
  done: [
    cmd("t_done_1", "读取示例表并定位差异行"),
    cmd("t_done_2", "按收款人汇总金额"),
    cmd("t_done_3", "导出差异明细"),
    cmd("t_done_4", "核对总账余额"),
    cmd("t_done_5", "生成对账报告"),
    cmd("t_done_6", "压缩输出文件"),
    {
      id: "t_done_7",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_metadata",
      tooltip: "获取文件元数据",
      status: "done",
    },
    {
      id: "t_done_8",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_permissions",
      tooltip: "获取文件权限",
      status: "done",
    },
  ],
  // The same counts with one failed command.
  doneFailed: [
    cmd("t_fail_1", "读取示例表并定位差异行"),
    cmd("t_fail_2", "按收款人汇总金额"),
    cmd("t_fail_3", "导出差异明细", "failed"),
    cmd("t_fail_4", "核对总账余额"),
    cmd("t_fail_5", "生成对账报告"),
    cmd("t_fail_6", "压缩输出文件"),
    {
      id: "t_fail_7",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_metadata",
      tooltip: "获取文件元数据",
      status: "done",
    },
    {
      id: "t_fail_8",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_permissions",
      tooltip: "获取文件权限",
      status: "done",
    },
  ],
  // One command and one read of a single file: the header names the file.
  oneObject: [
    cmd("t_one_1", "检查文件编码"),
    {
      id: "t_one_2",
      kind: "read",
      name: "Read",
      keyArg: "示例流程交付说明.pdf",
      status: "done",
    },
  ],
  // Meta, connector (expanded), connector, connector failed, command (expanded).
  expanded: [
    {
      id: "t_exp_meta",
      kind: "meta",
      name: "ToolSearch",
      extra: "Acme 文档 6 个",
      status: "done",
    },
    {
      id: "t_exp_conn",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_metadata",
      tooltip: "获取文件元数据",
      keyArg: "示例流程交付说明.pdf",
      status: "done",
      durationMs: 800,
      input: [
        ["fileId", "1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT-xyZ"],
        ["excludeContentSnippets", "true"],
      ],
      output:
        '{ "fileExtension": "pdf", "fileSize": "3836086", "mimeType": "application/pdf",\n  "modifiedTime": "2026-10-22T10:08:39Z", "title": "示例流程交付说明.pdf",\n  "viewUrl": "https://docs.acme.example/file/1aB2cD3…/view" }',
    },
    {
      id: "t_exp_perm",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_permissions",
      tooltip: "获取文件权限",
      status: "done",
    },
    {
      id: "t_exp_failed",
      kind: "connector",
      name: "Acme 文档",
      tool: "get_file_metadata",
      tooltip: "获取文件元数据",
      status: "failed",
      durationMs: 400,
      input: [["fileId", "9zY8xW7vU6tS5rQ4pO3nM2lK1jI0hG-abC"]],
      error: "404 文件不存在",
      output:
        'Error 404: file not found\n{ "error": { "code": 404, "message": "File not found: 9zY8xW7vU6tS5rQ4pO3nM2lK1jI0hG-abC" } }',
    },
    {
      id: "t_exp_cmd",
      kind: "command",
      name: "Bash",
      description: "更新草稿里的 PDF 链接",
      status: "done",
      exitCode: 0,
      durationMs: 2100,
      command: "python scripts/update_draft.py --channel 示例-支持 --pdf 示例流程交付说明.pdf",
      output:
        "draft 1792665 updated\nlink: https://docs.acme.example/file/1aB2cD3…/view\n[exit code: 0]",
    },
  ],
  // Three edited files; the first carries its diff.
  diff: [
    {
      id: "t_diff_1",
      kind: "edit",
      name: "Edit",
      keyArg: "scripts/calc.py",
      status: "done",
      added: 2,
      removed: 1,
      diff: [
        {
          kind: "ctx",
          old: 258,
          new: 258,
          text: '    c_name, c_acct = col_like("收款人名称"), col_like("费用科目")',
        },
        { kind: "del", old: 259, text: "    if nm and cat:" },
        { kind: "add", new: 259, text: "    if nm and cat and not is_blank_row(r):" },
        { kind: "add", new: 260, text: "        # 同收款人 + 同科目只留第一行" },
        {
          kind: "ctx",
          old: 260,
          new: 261,
          text: '        entries.append({"name": nm, "acct": acct})',
        },
      ],
    },
    {
      id: "t_diff_2",
      kind: "edit",
      name: "Edit",
      keyArg: "scripts/report.py",
      status: "done",
      added: 40,
      removed: 9,
    },
    {
      id: "t_diff_3",
      kind: "edit",
      name: "Edit",
      keyArg: "reports/对账报告.md",
      status: "done",
      added: 6,
      removed: 2,
    },
  ],
  largeOutput: [
    {
      id: "t_large",
      kind: "command",
      name: "Bash",
      keyArg: 'grep -rn "示例表" scripts/',
      status: "done",
      command: 'grep -rn "示例表" scripts/',
      outputBytes: 82 * 1024,
      output:
        'scripts/calc.py:88:    rp = load_sheet("示例表")\nscripts/calc.py:91:    rp_names = {norm_name(r[0]) for r in rp}\nscripts/calc.py:402:   if payee in rp_names or row["Related?"] == "Y":\nscripts/report.py:17:  src = open_book("示例表.xlsx")\n…',
    },
  ],
  // An extension tool whose result carried two images (tool result images design §4).
  images: [
    {
      id: "t_images",
      kind: "tool",
      name: "浏览器",
      tool: "browser_screenshot",
      status: "done",
      durationMs: 900,
      input: [["fullPage", "true"]],
      output:
        "Screenshot 1280x800 (viewport 1280x800).\n[Image (image/jpeg, 49.1 KB, 1280×800), file_id 7d1c…]\n[Image (image/jpeg, 31.4 KB, 1280×800), file_id 9a42…]",
      images: ["browser_screenshot.jpg", "browser_screenshot-2.jpg"],
    },
  ],
  hookDenied: [
    {
      id: "t_hook",
      kind: "connector",
      name: "Acme 工单",
      tool: "send_message",
      tooltip: "发送消息",
      keyArg: "#示例-支持",
      status: "failed",
      error: "被扩展「合规审查」拒绝",
      input: [
        ["channel", "#示例-支持"],
        ["text", "15 条流程已逐条核对完，可以交给你试运行……"],
      ],
      output: "合规审查: 外部频道的消息需要先经过审核（policy hook tool.preExecute）",
    },
  ],
  // An AskUserQuestion call waiting for the person's answer: "已提问 <header>", no timer.
  waiting: [
    {
      id: "t_wait_question",
      kind: "question",
      name: "AskUserQuestion",
      keyArg: "对账口径",
      status: "running",
      waiting: "input",
    },
  ],
  // The same question answered: its detail reads the questions and the answers in plain text.
  answered: [
    {
      id: "t_answered_question",
      kind: "question",
      name: "AskUserQuestion",
      keyArg: "对账口径",
      status: "done",
      answers: {
        outcome: "answered",
        pairs: [
          { question: "按哪个日期对账？", answer: "按到账日" },
          { question: "哪些渠道一起核对？", answer: "银行流水、支付宝" },
          { question: "差异超过多少要提醒？", answer: null },
        ],
      },
    },
  ],
  // A long command Auto let run outside the sandbox: the status words are the row's meta,
  // so the description yields with the ellipsis and the words stay whole.
  autoGranted: [
    {
      id: "t_auto_granted",
      kind: "command",
      name: "Bash",
      description:
        '抓取路由器管理页的状态码，确认内网服务在沙箱外可以访问：curl -sS -m 5 -o /dev/null -w "HTTP %{http_code}" http://192.168.3.1/',
      status: "done",
      exitCode: 0,
      outsideSandbox: true,
      autoGranted: "outside-sandbox",
    },
  ],
  // A command that exited non-zero: the row names the code in fail, the detail has the command.
  exitCode: [
    {
      id: "t_exit",
      kind: "command",
      name: "Bash",
      description: "运行单元测试",
      status: "done",
      exitCode: 1,
      durationMs: 8400,
      command: "pnpm test --filter report",
      output: "FAIL src/summary.test.ts\n  汇总金额 - 合并重复收款人\n[exit code: 1]",
    },
  ],
  // A platform call the Auto profile ran without asking: the neutral approved-automatically words.
  autoApproved: [
    {
      id: "t_auto_approved",
      kind: "connector",
      name: "Acme 工单",
      tool: "send_message",
      keyArg: "#示例-支持",
      status: "done",
      approvedBy: "auto",
    },
  ],
  // The same call the review model approved (Approve for me).
  reviewApproved: [
    {
      id: "t_review_approved",
      kind: "connector",
      name: "Acme 工单",
      tool: "send_message",
      keyArg: "#示例-支持",
      status: "done",
      approvedBy: "review-model",
    },
  ],
  // A finished connector call whose result is one small object: its key / value table (§6.16.9
  // "Result table"), a link value and a nested value drawn as one line of JSON.
  resultFacts: [
    {
      id: "t_facts",
      kind: "connector",
      name: "Slack",
      tool: "send_message",
      keyArg: "#finance",
      extra: "[Q3 经营报告] 数据核对开始",
      status: "done",
      durationMs: 600,
      input: [
        ["channel", "#finance"],
        ["text", "[Q3 经营报告] 数据核对开始"],
      ],
      output:
        '{"message_link":"https://example.slack.com/archives/C0FIN/p1797315312428879","message_ts":"1797315312.428879","channel_id":"C0FIN"}',
    },
  ],
  // Calls whose input the model is still writing (§6.16.9): a Write against its base (+a −b of
  // the aligned part), a connector tool (the generic form) and a Write whose content came before
  // its path, drawn against a guessed base (the guessed path, no +a −b).
  streaming: [
    {
      id: "t_stream_write",
      kind: "edit",
      name: "Write",
      keyArg: "reports/对账报告.md",
      added: 4,
      removed: 1,
      status: "streaming",
      progress: { lines: 86, bytes: 2765 },
      live: { pending: 42 },
      diff: [{ kind: "ctx", old: 1, new: 1, text: "# 9 月对账报告" }],
    },
    {
      id: "t_stream_conn",
      kind: "connector",
      name: "Acme 工单",
      tool: "create_ticket",
      keyArg: "对账差异：示例表第 118 行",
      status: "streaming",
      progress: { bytes: 1229, generic: true },
      input: [
        ["title", "对账差异：示例表第 118 行"],
        ["body", "收款人与科目重复"],
      ],
    },
    {
      id: "t_stream_guess",
      kind: "edit",
      name: "Write",
      keyArg: "reports/对账报告.md",
      keyArgGuess: true,
      status: "streaming",
      progress: { lines: 24, bytes: 812 },
      live: { pending: 104 },
      diff: [{ kind: "ctx", old: 1, new: 1, text: "# 9 月对账报告" }],
    },
  ],
  // The live diff block's forms (§6.16.10 Live), in state order: against a base, the writing
  // form, the edit form, a long text's live tail.
  live: [
    {
      id: "t_live_base",
      kind: "edit",
      name: "Write",
      keyArg: "reports/对账报告.md",
      added: 3,
      removed: 1,
      status: "streaming",
      progress: { lines: 5, bytes: 160 },
      live: { pending: 42 },
      diff: [
        { kind: "ctx", old: 1, new: 1, text: "# 9 月对账报告" },
        { kind: "del", old: 2, text: "生成时间：2026-09-30" },
        { kind: "add", new: 2, text: "生成时间：2026-10-01" },
        { kind: "ctx", old: 3, new: 3, text: "" },
        { kind: "add", new: 4, text: "## 差异汇总（共 12 行）" },
        { kind: "add", new: 5, text: "| 收款人 | 科目 | 差" },
      ],
    },
    {
      id: "t_live_writing",
      kind: "edit",
      name: "Write",
      keyArg: "scripts/dedupe.py",
      status: "streaming",
      progress: { lines: 6, bytes: 140 },
      live: { preview: true },
      diff: [
        { kind: "ctx", old: 1, new: 1, text: '"""同收款人 + 同科目只留第一行。"""' },
        { kind: "ctx", old: 2, new: 2, text: "" },
        { kind: "ctx", old: 3, new: 3, text: "def dedupe(entries):" },
        { kind: "ctx", old: 4, new: 4, text: "    seen = set()" },
        { kind: "ctx", old: 5, new: 5, text: "    out = []" },
        { kind: "ctx", old: 6, new: 6, text: "    for e in entries:" },
      ],
    },
    {
      id: "t_live_edit",
      kind: "edit",
      name: "Edit",
      keyArg: "scripts/calc.py",
      status: "streaming",
      progress: { lines: 3, bytes: 96 },
      live: { gutter: "pending" },
      diff: [
        { kind: "del", text: "    if nm and cat:" },
        { kind: "add", text: "    if nm and cat and not is_blank_row(r):" },
        { kind: "add", text: "        # 同收款人 + 同科目只留第一行" },
        { kind: "add", text: "        key = (nm, ca" },
      ],
    },
    {
      id: "t_live_cut",
      kind: "edit",
      name: "Write",
      keyArg: "data/payees.csv",
      status: "streaming",
      progress: { lines: 1210, bytes: 52_430 },
      live: { preview: true, totalLines: 1210 },
      diff: [
        { kind: "ctx", old: 1205, new: 1205, text: "P-1205,华东示例供应链有限公司,6602.01" },
        { kind: "ctx", old: 1206, new: 1206, text: "P-1206,示例物流（上海）有限公司,6601.03" },
        { kind: "ctx", old: 1207, new: 1207, text: "P-1207,示例数据服务有限公司,6602.07" },
        { kind: "ctx", old: 1208, new: 1208, text: "P-1208,北京示例咨询有限公司,6602.01" },
        { kind: "ctx", old: 1209, new: 1209, text: "P-1209,示例印务有限公司,6601.05" },
        { kind: "ctx", old: 1210, new: 1210, text: "P-1210,示例" },
      ],
    },
  ],
};

// ── Prose, thinking ─────────────────────────────────────────────────────────

export const PROSE_FIXTURE: {
  markdown: string;
  streaming: string;
  thinking: string;
  thinkingSeconds: number;
  /**
   * A live thinking text in Markdown, longer than the three lines its tail shows (§6.16.5): the
   * row draws its last lines with the top one fading.
   */
  thinkingLive: string;
  /** Prose that mentions file paths: chips only for paths naming a file output. */
  withPaths: string;
  /** An answer with its reply actions (§6.16.4): the Markdown and the local wall-clock time. */
  reply: { markdown: string; time: string; wallClock: string };
} = {
  reply: {
    markdown:
      "收到：先评估方案、估排期，不动数据。三路核对正在后台跑，结果回来后我给你一份评估：拆成几块、每块改哪里、风险点，以及按人天估的排期。",
    time: "14:15",
    wallClock: "2026-10-26T14:15",
  },
  markdown: [
    "差异主要来自两笔**内部换汇**，都发生在 9 月 18 日，示例表只记了换出的一腿：",
    "",
    "| 币种 | 差额 | 原因 |",
    "| --- | ---: | --- |",
    "| USD | −2,900.00 | 只记了换出一腿 |",
    "| HKD | −109.51 | 只记了换出一腿 |",
    "",
    "## 下一步",
    "",
    "1. 在总账补记换入的一腿；",
    "2. 用 `calc.py --month 2026-09` 重跑汇总；",
    "3. 核对后再导出 [对账说明](https://docs.acme.example/recon)。",
  ].join("\n"),
  streaming:
    "差异主要来自两笔内部换汇：HKD 少记 109.51，USD 少记 2,900.00。两笔都发生在 9 月 18 日",
  thinking: "两种说法都可能对。先看代码里遇到重复收款人时怎么取，再去映射表核对实际行……",
  thinkingSeconds: 12,
  thinkingLive: [
    "**当前状态**：报表已经读完，汇总表还缺两列。",
    "",
    "先核对映射表里重复的收款人，再决定是合并成一行还是保留两行；合并的话汇总公式也要一起改。",
    "",
    "最后跑一遍单元测试，确认两边的数字对得上。",
  ].join("\n"),
  withPaths:
    "我改的是 `scripts/calc.py` 第 259 行，结果写在 reports/9月差异明细.xlsx，说明在 reports/对账报告.md。",
};

// ── Human in the loop ───────────────────────────────────────────────────────

export const HITL_FIXTURE: {
  approval: {
    /** "<connector>: <title>" as the head shows it. */
    tool: string;
    /** The model-visible tool key, always shown after the title (design spec §6.16.11). */
    toolKey: string;
    /** Every input property, the tool's keyArgs first. */
    args: [string, string][];
    scopes: ("once" | "session" | "always")[];
    policy: string;
    denyReason: string;
    /** The kernel-rendered one-sentence summary of a call (the `pending-summary` state). */
    summary: string;
  };
  /** A secure input request (§6.16.11): what the values are saved to and the secret fields. */
  secureInput: {
    target: string;
    fields: { path: string; label: string; description?: string; multiline: boolean }[];
    at: string;
  };
  question: { question: string; options: string[]; selected: number; other: string };
  questionUrl: { question: string; url: string };
  /** A confirm question (buttons from `choices`): a short title, the reason as body, an action. */
  questionConfirm: { title: string; body: string; yes: string; no: string; action: string };
  connect: { service: string; reason: string; note: string };
  /**
   * A network ask (network ask spec §6.5): one host, several hosts, and the org / address facts;
   * a private address a device with an owner asks about (device model simplification §5.2).
   */
  network: {
    host: string;
    hosts: string[];
    command: string;
    description: string;
    orgHost: string;
    addressHost: string;
    privateHost: string;
    privateCommand: string;
  };
  /**
   * Command asks with their in-card details (design spec §6.16.11, "Details inside the card"): a
   * per-call sandbox escalation (the reason, the working root, the hint and the background note) and
   * a permission crossing (its facts), and the decided line's crossing phrase.
   */
  command: {
    command: string;
    lead: string;
    reason: string;
    workingRoot: string;
    hint: string;
    note: string;
    scopeLead: string;
    scopeCommand: string;
    facts: { label: string; values: string[] }[];
    scopeHint: string;
    decidedNote: string;
    at: string;
    /**
     * A directory crossing on a device with an owner: approved, the directory is writable for the
     * conversation (the lead names it, the allow button and its hint say so).
     */
    directory: {
      path: string;
      file: string;
      lead: string;
      allow: string;
      hint: string;
    };
  };
  decided: {
    who: string;
    approved: { tool: string; toolKey: string; at: string; scope: string };
    denied: { tool: string; toolKey: string; at: string; reason: string };
    answered: { answer: string };
    connected: { service: string; at: string };
  };
} = {
  approval: {
    tool: "Acme 工单: 发送消息",
    toolKey: "mcp__acme_tickets__send_message",
    args: [
      ["channel", "#示例-支持"],
      ["text", "15 条流程已逐条核对完，可以交给你试运行……"],
      ["notify_all", "true"],
      ["attachments", '[{"name":"流程核对.xlsx","bytes":48213}]'],
    ],
    scopes: ["once", "session", "always"],
    policy: "策略：发消息需审批",
    denyReason: "先别发，等财务确认",
    summary: "添加市场源 https://plugins.acme.example",
  },
  secureInput: {
    target: "Anthropic: deployment config",
    fields: [
      {
        path: "apiKey",
        label: "API 密钥",
        description: "在服务商控制台创建。",
        multiline: false,
      },
    ],
    at: "10:32",
  },
  question: {
    question: "示例表里同一收款人有两行映射，流程应该保留哪一个类别？",
    options: ["服务费（按费用科目）", "办公租金（按字面理解）"],
    selected: 0,
    other: "写下你的答案",
  },
  questionUrl: {
    question: "Acme 门户需要你在浏览器里确认授权",
    url: "https://portal.acme.example/oauth/consent?session=7f3a2c",
  },
  questionConfirm: {
    title: "请在浏览器中完成：登录 Acme 门户",
    body: "Acme 门户的登录页已在浏览器里打开。登录需要你的账号，智能体不会代填密码；登录完成后点「完成」，智能体从这里继续。",
    yes: "完成",
    no: "取消",
    action: "打开浏览器",
  },
  connect: {
    service: "Acme 文档",
    reason: "连接 Acme 文档 后才能读取这个文件",
    note: "用你自己的账号授权，只对你生效",
  },
  network: {
    host: "files.slack.com",
    hosts: ["files.slack.com", "registry.npmjs.org", "files.slack.com.evil.io"],
    command:
      "curl -sSL -o export.zip https://files.slack.com/files-pri/T0123/export.zip && unzip -o export.zip -d export",
    description: "下载 Slack 导出的对账文件",
    orgHost: "api.foo.com",
    addressHost: "10.0.0.5",
    privateHost: "db.internal:5432",
    privateCommand: "psql -h db.internal -p 5432 -U ledger -c 'select count(*) from entries'",
  },
  command: {
    command: "docker compose -f docker/compose.dev.yaml up -d postgres",
    lead: "智能体想让这条命令在沙箱外运行一次：它会以你的身份在这台设备上运行。",
    reason: "沙箱里没有 Docker 套接字，本地数据库只能在沙箱外启动；启动后我再回到沙箱里跑迁移。",
    workingRoot:
      "/Users/grant/Projects/acme-ledger/services/reconciliation-worker/packages/importer",
    hint: "仅这一次调用；下次仍在沙箱内运行",
    note: "批准后会启动一个后台进程，它在沙箱外持续运行，直到自行退出或被停止，最长 30 分钟。",
    scopeLead: "这条命令需要智能体现在范围之外的目录。允许后，仅这一次调用获得下面列出的访问范围。",
    scopeCommand: "rsync -a /Users/grant/Downloads/statements/ ./data/statements/",
    facts: [
      { label: "读写", values: ["/Users/grant/Projects/acme-ledger/data"] },
      { label: "只读", values: ["/Users/grant/Downloads/statements", "/Users/grant/.config/acme"] },
    ],
    scopeHint: "仅这一次调用；每个目录包含其中的全部内容",
    decidedNote: "在沙箱外运行",
    at: "23:56",
    directory: {
      path: "/Users/grant/Projects/acme-ledger-reports",
      file: "/Users/grant/Projects/acme-ledger-reports/2026-11/summary.md",
      lead: "允许智能体在本次会话中写入 /Users/grant/Projects/acme-ledger-reports？",
      allow: "在本次会话中允许",
      hint: "本次会话内可写入，最长 24 小时；目录包括其中的所有内容",
    },
  },
  decided: {
    who: "grant",
    approved: {
      tool: "Acme 工单: 发送消息",
      toolKey: "mcp__acme_tickets__send_message",
      at: "10:32",
      scope: "仅这一次",
    },
    denied: {
      tool: "Acme 表格: 写入单元格",
      toolKey: "mcp__acme_sheets__write_cells",
      at: "10:35",
      reason: "先别写，等财务确认",
    },
    answered: { answer: "服务费（按费用科目）" },
    connected: { service: "Acme 文档", at: "10:36" },
  },
};

/** Two queued messages (shown translucent, dashed, below the sent bubble). */
export const QUEUE_FIXTURE: { text: string }[] = [
  { text: "顺便把 PDF 也重新生成一下" },
  { text: "再按收款人汇总一张表" },
];

export type FixturePaletteItem = {
  id: string;
  label: string;
  hint?: string;
  tags?: string[];
  description?: string;
  search?: string;
  source?: string;
};

/**
 * Phase D: the skill chip in the composer and the `/` palette (design spec §6.16.2 state `skill`,
 * §6.7 `command-palette`). Skills are sorted by name; `filtered` is the palette with `query`.
 */
export const SKILL_FIXTURE: {
  chip: { label: string; hint: string };
  /** A sent invocation (user bubble, state `skill`): its arguments and the disclosure's title. */
  bubble: { arguments: string; details: string };
  groups: { label: string; items: FixturePaletteItem[] }[];
  query: string;
} = {
  chip: { label: "/fix-issue", hint: "[issue-number]" },
  bubble: { arguments: "123", details: "技能说明" },
  groups: [
    {
      label: "技能",
      items: [
        {
          id: "skill:brainstorming",
          label: "/brainstorming",
          search: "superpowers:brainstorming",
          source: "superpowers",
          description: "动手之前先梳理需求和方案",
        },
        {
          id: "skill:fix-issue",
          label: "/fix-issue",
          hint: "[issue-number]",
          description: "按团队规范修复一个 GitHub issue",
        },
        {
          id: "skill:release-check",
          label: "/release-check",
          tags: ["手动"],
          description: "运行发布前的检查脚本",
        },
        {
          id: "skill:review",
          label: "/review",
          hint: "[path]",
          tags: ["子智能体"],
          search: "dev-kit:review",
          source: "dev-kit",
          description: "在子智能体里审查代码改动",
        },
      ],
    },
    {
      label: "GitHub",
      items: [
        {
          id: "prompt:github:review-pr",
          label: "/github:review-pr",
          search: "review-pr",
          description: "审查一个 PR 并给出意见",
        },
      ],
    },
  ],
  query: "review",
};

export const DIVIDER_FIXTURE: {
  stopped: { who: string; at: string };
  failed: { reason: string };
  compacted: { saved: string; summary: string };
  fallback: { from: string; to: string };
  hookDenied: { extension: string; reason: string };
} = {
  stopped: { who: "grant", at: "10:41" },
  failed: { reason: "模型 60 秒无响应" },
  compacted: {
    saved: "64%",
    summary:
      "用户要求核对 9 月示例表差异。已定位两笔内部换汇只记一腿，已导出差异明细；待补记总账并重跑汇总。",
  },
  fallback: { from: "sonnet 5", to: "opus 5.5" },
  hookDenied: { extension: "合规审查", reason: "外部频道的消息需要先经过审核" },
};

// ── Sub-agents ──────────────────────────────────────────────────────────────

export type FixtureSubagent = {
  id: string;
  agentType: string;
  description: string;
  status: "running" | "done" | "failed";
  toolCalls: number;
  duration: string;
  /** The dispatch prompt, the call block's IN. */
  prompt: string;
  /** The current tool summary of a running sub-agent. */
  current?: string;
  tokens: number;
};

export const SUBAGENT_FIXTURE: {
  running: FixtureSubagent[];
  done: FixtureSubagent[];
  /** The id of the sub-agent open in the right panel. */
  open: string;
  totals: { calls: number; duration: string };
  panel: {
    task: string;
    meta: string;
    tools: string;
    prose: string;
    current: string;
    footer: string;
    context: string;
  };
} = {
  running: [
    {
      id: "sa_tree",
      agentType: "调研",
      description: "列出示例文档目录树",
      status: "running",
      toolCalls: 20,
      duration: "2 分 28 秒",
      prompt:
        "只读地列出文档文件夹「示例项目」下的完整目录树。不要移动、改名、删除、共享或修改任何文件。输出：写成 JSON 到 docs/tree.json；最终回复给出文件总数、目录深度，以及一、二级目录名称。",
      current: "Bash 列出「02 流程 / 10 现金预算」下的子目录",
      tokens: 48_200,
    },
    {
      id: "sa_dedupe",
      agentType: "调研",
      description: "读流程 v12 的去重代码",
      status: "running",
      toolCalls: 5,
      duration: "48 秒",
      prompt:
        "读流程 v12 里处理重复收款人的代码，说明去重规则：按哪些字段判重、重复时保留哪一行。只读，不要改代码。",
      current: "Read flows/v12/dedupe.py",
      tokens: 21_300,
    },
  ],
  done: [
    {
      id: "sa_map",
      agentType: "调研",
      description: "核对映射表里的重复收款人",
      status: "done",
      toolCalls: 8,
      duration: "1 分 12 秒",
      prompt:
        "核对映射表里收款人重复的行：按收款人和科目分组，说明流程遇到重复时取哪一行，并列出受影响的供应商。只读，不要改表。",
      tokens: 63_400,
    },
    {
      id: "sa_ids",
      agentType: "调研",
      description: "收集流程引用的文档 ID",
      status: "done",
      toolCalls: 9,
      duration: "41 秒",
      prompt: "收集流程 v12 引用的全部文档和文件夹 ID，按引用位置列出。",
      tokens: 30_100,
    },
    {
      id: "sa_draft",
      agentType: "起草",
      description: "给财务的确认消息",
      status: "failed",
      toolCalls: 4,
      duration: "1 分 07 秒",
      prompt: "起草一条给财务的确认消息，说明重复收款人的处理规则，请他们确认。",
      tokens: 12_800,
    },
  ],
  open: "sa_tree",
  totals: { calls: 21, duration: "2 分 40 秒" },
  panel: {
    task: "只读地列出文档文件夹「示例项目」下的完整目录树。不要移动、改名、删除、共享或修改任何文件。输出：写成 JSON 到 docs/tree.json；最终回复给出文件总数、目录深度，以及一、二级目录名称。",
    meta: "研究助手 · 子智能体 · opus 5.5 · 只读工具",
    tools: "Acme 文档 6 个",
    prose: "已展开 6 层，共 214 个文件夹。正在处理「02 流程 / 10 现金预算」下的子目录……",
    current: "parentId = 1sEaKw6E…",
    footer: "子智能体只读 · 不能和它对话",
    context: "31%",
  },
};

// ── Files ───────────────────────────────────────────────────────────────────

export type FixtureFile = {
  id: string;
  name: string;
  type: string;
  size: string;
  version?: number;
  removed?: boolean;
};

export type FixtureAttachment = {
  kind: "image" | "file";
  name: string;
  type: string;
  size: string;
  /** Upload progress in percent while uploading. */
  progress?: number;
  /** Why it was rejected. */
  error?: string;
};

const file = (
  id: string,
  name: string,
  type: string,
  size: string,
  version?: number,
): FixtureFile => ({
  id,
  name,
  type,
  size,
  ...(version === undefined ? {} : { version }),
});

export const FILE_FIXTURE: {
  attachments: FixtureAttachment[];
  outputs: FixtureFile[];
  many: FixtureFile[];
  image: FixtureFile & { dimensions: string };
  text: FixtureFile & { head: string };
  removed: FixtureFile & { reason: string };
  /**
   * Generating image placeholders: a single one, two in a call that asked for several (index 1 of
   * `count`), and a wide one shown above a delivered image.
   */
  generating: {
    ratio: ImageRatio;
    several: { ratio: "3:4"; count: 2 };
    wide: { ratio: "16:9" };
  };
  /** Paths mentioned in prose that name file outputs. */
  paths: string[];
  /** The markdown file's rendered preview and the plain-text preview. */
  markdownPreview: string;
  textPreview: string;
  /** The preview panel's sheet tabs and the file switcher's "updated" label. */
  sheets: string[];
  updated: string;
} = {
  attachments: [
    { kind: "image", name: "截图.png", type: "PNG", size: "220 KB" },
    { kind: "file", name: "示例流程交付说明.pdf", type: "PDF", size: "3.8 MB" },
    { kind: "file", name: "9月流水.xlsx", type: "XLSX", size: "1.2 MB", progress: 62 },
    { kind: "file", name: "全年凭证.zip", type: "ZIP", size: "86 MB", error: "超过 50 MB" },
  ],
  outputs: [
    file("fo_detail", "9月差异明细.xlsx", "XLSX", "48 KB", 2),
    file(
      "fo_long",
      "2026年第三季度各事业部经营数据汇总与收入成本费用差异逐项核对明细表及改进建议清单与后续跟踪计划财务部最终确认版本v3.xlsx",
      "XLSX",
      "2.4 MB",
      1,
    ),
  ],
  many: [
    file("fo_report", "对账报告.md", "MD", "6 KB", 1),
    file("fo_rows", "差异行.csv", "CSV", "12 KB", 1),
    file("fo_pdf", "示例流程交付说明.pdf", "PDF", "3.8 MB", 1),
    file("fo_chart", "月度差异趋势.png", "PNG", "84 KB", 1),
    file("fo_summary", "汇总.txt", "TXT", "2 KB", 1),
    file("fo_detail2", "9月差异明细.xlsx", "XLSX", "48 KB", 2),
  ],
  image: { ...file("fo_chart", "月度差异趋势.png", "PNG", "84 KB", 1), dimensions: "1280×720" },
  text: {
    ...file("fo_report", "对账报告.md", "MD", "6 KB", 1),
    head: "# 9 月对账报告\n## 结论\n差异合计 USD 2,900.00、HKD 109.51，均来自 9 月 18 日的两笔内部换汇……\n## 明细\n| 日期 | 收款人 | 差额 |",
  },
  removed: {
    ...file("fo_old", "8月差异明细.xlsx", "XLSX", "51 KB", 1),
    removed: true,
    reason: "文件已不可用",
  },
  generating: { ratio: "1:1", several: { ratio: "3:4", count: 2 }, wide: { ratio: "16:9" } },
  paths: ["reports/9月差异明细.xlsx", "reports/对账报告.md"],
  markdownPreview: [
    "# 9 月对账报告",
    "",
    "## 结论",
    "",
    "差异合计 **USD 2,900.00**、**HKD 109.51**，均来自 9 月 18 日的两笔内部换汇。",
    "",
    "## 明细",
    "",
    "- 两笔换汇只记了换出的一腿；",
    "- 映射表里有 4 个收款人存在重复行；",
    "- 其余差异来自跨月和未入账的手续费。",
  ].join("\n"),
  textPreview:
    "9 月对账汇总\n============\n差异行数     14\n涉及收款人   9\n合计 USD     -4,185.00\n合计 HKD     -30,768.80\n合计 JPY     -150,000\n\n生成时间 2026-10-26 10:41",
  sheets: ["差异明细", "按收款人汇总"],
  updated: "刚刚",
};

// ── File sharing (file sharing design §5, §6) ──────────────────────────────

/**
 * A shared file's page and the HTML document frame. `document` is an agent-written report page:
 * English (inside the frame the self-hosted fonts are not available), no script, no network, no
 * background of its own (the frame's light ground shows). Its colors are named CSS colors: it is
 * a document the frame shows, not design styling.
 */
export const SHARE_FIXTURE: {
  name: string;
  badge: string;
  /** The page's meta line, already localized. */
  meta: string;
  link: string;
  linkLabel: string;
  document: string;
} = {
  name: "季度报告.html",
  badge: "HTML",
  meta: "张三 分享 · 2026-11-25 过期",
  link: "https://capybara.example.com/s/k3Rf9TqW2a",
  linkLabel: "链接",
  document: [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Quarterly report</title><style>',
    "body{margin:0;padding:24px 28px;font:14px/1.5 sans-serif;color:black}",
    "h1{margin:0 0 4px;font-size:20px;line-height:28px}",
    "p{margin:0 0 20px;color:dimgray}",
    ".bars{display:flex;align-items:flex-end;gap:16px;height:160px;border-bottom:1px solid silver}",
    ".bars div{flex:1;background:steelblue}",
    ".axis{display:flex;gap:16px;margin-top:6px;color:dimgray;font-size:12px}",
    ".axis span{flex:1;text-align:center}",
    "</style></head><body>",
    "<h1>Quarterly report</h1><p>Q3 2026 &middot; revenue by month, in thousands</p>",
    '<div class="bars"><div style="height:46%"></div><div style="height:62%"></div>',
    '<div style="height:55%"></div><div style="height:78%"></div><div style="height:70%"></div>',
    '<div style="height:92%"></div></div>',
    '<div class="axis"><span>Apr</span><span>May</span><span>Jun</span><span>Jul</span>',
    "<span>Aug</span><span>Sep</span></div>",
    "</body></html>",
  ].join(""),
};

/** CopyCode (spec §6.72): a command, its card title, and a value too long for its block. */
export const COPY_CODE_FIXTURE: {
  label: string;
  command: string;
  cardTitle: string;
  long: string;
} = {
  label: "安装",
  command: "npm install -g @capybara-hq/device@next",
  cardTitle: "在这台机器上运行",
  long: "capybara-device login --url https://capybara.example.com --org 6f1c2d9e-4b7a-4e15-9c3d-2a8b7e5f0c41",
};

// ── Properties panel, right panel, extension slots ──────────────────────────

export const PANEL_FIXTURE: {
  context: {
    ratio: number;
    model: string;
    device: string;
    lastRun: string[];
    connectors: string[];
  };
  tasks: {
    done: number;
    total: number;
    items: { text: string; state: "done" | "current" | "todo" }[];
  };
  background: { running: { name: string; duration: string }[]; completed: number };
  /** The CSV preview: a header row then data rows. */
  csvRows: string[][];
  extensions: {
    todo: { name: string; view: string };
    board: {
      name: string;
      columns: { title: string; cards: { text: string; current?: boolean }[] }[];
    };
    failed: { name: string; reason: string };
  };
  /** The right-panel switcher: what can be open (extension panels, then files). */
  switcher: { label: string; kind: "extension" | "file"; type?: string }[];
} = {
  context: {
    ratio: 43,
    model: "opus 5.5",
    device: "个人设备 · 在线",
    lastRun: ["27 秒", "236,137 token"],
    connectors: ["Acme 文档", "Acme 工单"],
  },
  tasks: {
    done: 2,
    total: 4,
    items: [
      { text: "读取示例表", state: "done" },
      { text: "定位差异行", state: "done" },
      { text: "导出差异明细", state: "current" },
      { text: "写回总账", state: "todo" },
    ],
  },
  background: { running: [{ name: "列出示例文档目录树", duration: "2:28" }], completed: 6 },
  csvRows: [
    ["日期", "收款人", "币种", "差额", "原因"],
    ["09-18", "Acme 内部换汇", "HKD", "−109.51", "只记了换出一腿"],
    ["09-18", "Acme 内部换汇", "USD", "−2,900.00", "只记了换出一腿"],
    ["09-05", "示例供应商 A", "USD", "−1,240.00", "映射表重复行"],
    ["09-07", "示例供应商 B", "HKD", "−8,800.00", "映射表重复行"],
    ["09-11", "示例供应商 C", "JPY", "−150,000", "映射表重复行"],
    ["09-12", "示例供应商 D", "HKD", "−22,000.00", "类别取最后一行"],
    ["09-20", "示例供应商 E", "EUR", "−560.00", "发票号缺失"],
    ["09-24", "示例银行 手续费", "USD", "−12.00", "未入账"],
    ["09-26", "示例银行 利息", "HKD", "+31.20", "未入账"],
    ["09-30", "示例服务 月费", "USD", "−45.00", "跨月"],
  ],
  extensions: {
    todo: { name: "待办", view: "tasks" },
    board: {
      name: "任务看板",
      columns: [
        { title: "待开始 2", cards: [{ text: "13 费用预提" }, { text: "14 关联方对账" }] },
        { title: "进行中 1", cards: [{ text: "10 现金预算 · 本会话", current: true }] },
        { title: "已通过 12", cards: [{ text: "5 余额核对" }, { text: "7 付款申请" }] },
      ],
    },
    failed: { name: "任务看板", reason: "扩展 10 秒内没有响应" },
  },
  switcher: [
    { label: "待办", kind: "extension" },
    { label: "任务看板", kind: "extension" },
    { label: "9月差异明细.xlsx", kind: "file", type: "XLSX" },
    { label: "对账报告.md", kind: "file", type: "MD" },
    { label: "差异行.csv", kind: "file", type: "CSV" },
  ],
};

// ── New conversation: greeting, agents row, quick actions (§6.16.25–§6.16.27) ──

export type FixtureAgent = {
  id: string;
  name: string;
  description: string;
  /** A preset of the avatars (§6.30), or null for the initial. */
  preset: PresetId | null;
};

export const NEW_CONVERSATION_FIXTURE: {
  greeting: string;
  agents: FixtureAgent[];
  selected: string;
  /** Most recent first: the panel's 最近用过 group. */
  recent: string[];
  quickActions: { id: string; title: string }[];
  /** A search that matches nothing (the panel's no-match state). */
  noMatch: string;
} = {
  greeting: "下午好，grant",
  agents: [
    {
      id: "ag1",
      name: "研究助手",
      description: "检索资料、核对数据并整理成报告。",
      preset: "capybara",
    },
    {
      id: "ag2",
      name: "财务对账",
      description: "按月核对总账与银行流水，列出差异。",
      preset: "owl",
    },
    {
      id: "ag3",
      name: "合同审阅",
      description: "审合同条款，标出风险和要改的地方。",
      preset: "elephant",
    },
    { id: "ag4", name: "周报整理", description: "汇总一周的进展，写成周报。", preset: "rabbit" },
    { id: "ag5", name: "客服助手", description: "回答工单里的常见问题。", preset: "panda" },
    { id: "ag6", name: "发布说明", description: "从合并记录写发布说明。", preset: null },
    { id: "ag7", name: "数据看板", description: "查询指标并画成图表。", preset: "whale" },
    { id: "ag8", name: "翻译", description: "中英互译，保留术语。", preset: "fox" },
  ],
  selected: "ag1",
  recent: ["ag2", "ag1", "ag4"],
  quickActions: [
    { id: "q1", title: "核对上月总账与银行流水" },
    { id: "q2", title: "整理本周进展，按项目写成周报并列出下周计划和风险" },
    { id: "q3", title: "查一个供应商的背景" },
    { id: "q4", title: "汇总差异明细" },
    { id: "q5", title: "写一份会议纪要" },
    { id: "q6", title: "翻译一份合同" },
  ],
  noMatch: "报销",
};

/** A long user message (§6.16.6 states `long` / `expanded`): taller than eight prose lines. */
export const LONG_MESSAGE_FIXTURE: { text: string } = {
  text: [
    "请按下面的步骤核对 9 月的示例表：",
    "1. 先读 finance/q3/summary.csv，按事业部汇总收入和成本；",
    "2. 再和总账导出的 ledger-2026-09.xlsx 逐行比对；",
    "3. 差异超过 500 元的行单独列出，写明可能的原因；",
    "4. 每个差异找到对应的凭证号；",
    "5. 汇总成一张表：事业部、科目、账面金额、表内金额、差异、原因；",
    "6. 表下写三条改进建议；",
    "7. 结果存成 reports/2026-09-diff.md；",
    "8. 最后用三句话总结这个月的整体情况。",
    "金额保留两位小数，日期统一写成 YYYY-MM-DD。",
    "拿不准的地方先列出来，不要猜。",
  ].join("\n"),
};

/** The composer's agents chip (§6.16.29): the tree's sub-agents, how many run and wait. */
export const AGENTS_CHIP_FIXTURE: { count: number; running: number; waiting: number } = {
  count: 3,
  running: 1,
  waiting: 1,
};

// ── Agent map (§6.16.28) ────────────────────────────────────────────────────

export type FixtureAgentNode = {
  id: string;
  description: string;
  model: string;
  durationMs: number;
  tokens: number;
  status: "running" | "waiting" | "completed" | "failed" | "aborted";
  children: FixtureAgentNode[];
};

export type FixtureAgentTask = {
  id: string;
  description: string;
  status: "running" | "completed";
  /** How long it has run (running) or ran (finished). */
  durationMs: number;
};

const agentNode = (
  id: string,
  description: string,
  model: string,
  durationMs: number,
  tokens: number,
  status: FixtureAgentNode["status"],
  children: FixtureAgentNode[] = [],
): FixtureAgentNode => ({ id, description, model, durationMs, tokens, status, children });

export type FixtureAgentCall = {
  id: string;
  tool: string;
  summary: string;
  running: boolean;
  /** How long the running call has run. */
  durationMs?: number;
  range?: string;
};

export type FixtureAgentDetail = {
  agentType: string;
  spawnedBy: { id: string; label: string };
  latestText: string;
  task: string;
  /** A message the parent sent the agent while it worked (a bubble labelled with the parent). */
  message: string;
  background: FixtureAgentTask[];
  /** In call order, oldest first (the component lists them newest first). */
  toolCalls: FixtureAgentCall[];
  contextPercent: number;
};

/** The agent map: a root with four children, one of them with a child, and two background tasks. */
export const AGENT_MAP_FIXTURE: {
  root: FixtureAgentNode;
  /** The node open at level 2 (drawn selected). */
  selected: string;
  background: FixtureAgentTask[];
  /** Three levels below the root: four columns. */
  deep: FixtureAgentNode;
  /** Level 2 and 3 of the selected node (`am_invoice`). */
  detail: FixtureAgentDetail;
} = {
  root: agentNode("am_root", "整理季度经营报告", "opus 5.5", 2_538_000, 392_700, "running", [
    agentNode("am_sales", "汇总各区域销售数据", "opus 5.5", 724_000, 188_200, "completed"),
    agentNode("am_invoice", "核对供应商发票与付款记录", "opus 5.5", 985_000, 266_500, "running", [
      agentNode("am_review", "复查发票核对结果", "sonnet 5.5", 67_000, 108_800, "running"),
    ]),
    agentNode("am_summary", "起草管理层摘要", "opus 5.5", 280_000, 41_000, "waiting"),
    agentNode("am_chart", "绘制季度趋势图", "opus 5.5", 96_000, 18_600, "aborted"),
    agentNode("am_appendix", "翻译附录表格", "haiku 5.5", 192_000, 30_400, "failed"),
  ]),
  selected: "am_invoice",
  background: [
    { id: "bg_dev", description: "启动本地预览服务", status: "running", durationMs: 482_000 },
    { id: "bg_test", description: "跑全量数据校验", status: "completed", durationMs: 221_000 },
  ],
  deep: agentNode("am_d0", "整理季度经营报告", "opus 5.5", 2_538_000, 392_700, "running", [
    agentNode("am_d1", "核对供应商发票与付款记录", "opus 5.5", 985_000, 266_500, "running", [
      agentNode("am_d2", "复查发票核对结果", "sonnet 5.5", 312_000, 108_800, "running", [
        agentNode("am_d3", "抽查十张大额发票", "haiku 5.5", 41_000, 12_300, "running"),
      ]),
    ]),
    agentNode("am_d1b", "汇总各区域销售数据", "opus 5.5", 724_000, 188_200, "completed"),
  ]),
  detail: {
    agentType: "财务助手",
    spawnedBy: { id: "am_root", label: "整理季度经营报告" },
    latestText: "三月份还差 4 笔付款没对上，现在跑一遍核对脚本。",
    task: "核对第一季度供应商发票与付款记录：以 ERP 导出的付款流水为准，逐笔匹配发票号、金额和收款方，列出未匹配和金额不一致的记录，按供应商汇总后交回。",
    message: "先核对三月份，一二月的已经由财务确认过。",
    background: [
      { id: "bg_sync", description: "同步 ERP 付款流水", status: "running", durationMs: 95_000 },
    ],
    toolCalls: [
      { id: "tc1", tool: "Read", summary: "finance/q1/README.md", running: false },
      { id: "tc2", tool: "Bash", summary: "列出一季度发票文件", running: false },
      { id: "tc3", tool: "Grep", summary: "invoice_no", running: false },
      {
        id: "tc4",
        tool: "Read",
        summary: "finance/q1/payments-2026-03.csv",
        running: false,
        range: "第 1–180 行",
      },
      { id: "tc5", tool: "Bash", summary: "按供应商汇总付款金额", running: false },
      { id: "tc6", tool: "Edit", summary: "finance/q1/reconcile.py", running: false },
      { id: "tc7", tool: "Bash", summary: "运行核对脚本", running: true, durationMs: 12_000 },
    ],
    contextPercent: 31,
  },
};

// ── Composer menus (§6.16.30) ───────────────────────────────────────────────

export type FixtureComposerMenuItem = {
  id: string;
  label: string;
  description?: string;
  icon?: IconName;
  mark?: { text: string };
  file?: { name: string };
  hint?: string;
  badge?: string;
  disabled?: boolean;
  keywords?: string[];
  /** The label of the trailing → button (a connector with a resources level). */
  drill?: string;
};
export type FixtureComposerMenuGroup = {
  id: string;
  label: string;
  items: FixtureComposerMenuItem[];
};

/**
 * The composer's +, / and @ menus (§6.16.30): the + groups (Add and Capabilities as one-line rows, one
 * described row per connector with its resources drill, one waiting for setup), the / groups (skills by source, a connector's prompts, the command last)
 * and the @ results for the query "quarter" (matching files, then resources by connector); the empty and
 * loading states search the @ menu.
 */
export const COMPOSER_MENU_FIXTURE: {
  plus: FixtureComposerMenuGroup[];
  slash: FixtureComposerMenuGroup[];
  at: FixtureComposerMenuGroup[];
  /** The @ menu's Conversations group for the same query, drawn after the files (state `conversations`). */
  conversations: FixtureComposerMenuGroup;
  /**
   * The @ menu's first level (inline tokens §4): connectors first (one waiting for setup), then
   * files, then conversations.
   */
  atConnectors: FixtureComposerMenuGroup[];
  /** The @ menu's second level: one connector's resources, under the head "‹ title". */
  resources: { title: string; groups: FixtureComposerMenuGroup[] };
  /** The / menu with a skill already in the draft: its skills are disabled with the one-skill line. */
  slashOneSkill: FixtureComposerMenuGroup[];
  atQuery: string;
  emptyQuery: string;
  empty: { slash: string; at: string };
} = {
  plus: [
    {
      id: "add",
      label: "添加",
      items: [
        { id: "upload", label: "上传文件", icon: "upload" },
        { id: "library", label: "文件库", icon: "file-text" },
        { id: "project", label: "项目文件", icon: "folder" },
      ],
    },
    {
      id: "abilities",
      label: "能力",
      items: [{ id: "skills", label: "技能", icon: "skills" }],
    },
    {
      id: "connectors",
      label: "连接器",
      items: [
        {
          id: "github",
          label: "GitHub",
          mark: { text: "GitHub" },
          description: "仓库、issue 和拉取请求",
          drill: "查看 GitHub 的资源",
        },
        {
          id: "docs",
          label: "飞书文档",
          mark: { text: "飞书文档" },
          description: "团队的文档和知识库",
          drill: "查看 飞书文档 的资源",
        },
        {
          id: "jira",
          label: "Jira",
          mark: { text: "Jira" },
          description: "项目和工单",
          badge: "待配置",
          disabled: true,
        },
      ],
    },
  ],
  slash: [
    {
      id: "project-skills",
      label: "项目技能",
      items: [
        {
          id: "fix-issue",
          label: "fix-issue",
          icon: "skills",
          hint: "[issue-number]",
          description: "按团队规范修复一个 GitHub issue",
        },
        {
          id: "release-check",
          label: "release-check",
          icon: "skills",
          description: "运行发布前的检查脚本",
        },
      ],
    },
    {
      id: "plugin-skills",
      label: "插件技能",
      items: [
        {
          id: "brainstorming",
          label: "brainstorming",
          icon: "skills",
          keywords: ["superpowers:brainstorming"],
          description: "动手之前先梳理需求和方案",
        },
      ],
    },
    {
      id: "prompts-github",
      label: "GitHub",
      items: [
        {
          id: "create-issue",
          label: "create-issue",
          mark: { text: "GitHub" },
          hint: "[title]",
          description: "按模板新建一个 issue",
        },
      ],
    },
    {
      id: "commands",
      label: "命令",
      items: [
        {
          id: "compact",
          label: "compact",
          icon: "terminal",
          description: "压缩这段对话的上下文",
        },
      ],
    },
  ],
  at: [
    {
      id: "files",
      label: "匹配的文件",
      items: [
        {
          id: "f1",
          label: "2026年第三季度报告.xlsx",
          file: { name: "2026年第三季度报告.xlsx" },
          description: "2026-11-24 上传",
        },
        {
          id: "f2",
          label: "季度复盘.md",
          file: { name: "季度复盘.md" },
          description: "研究助手 2026-11-20 生成",
        },
      ],
    },
    {
      id: "res-docs",
      label: "飞书文档",
      items: [
        {
          id: "r1",
          label: "第四季度计划",
          mark: { text: "飞书文档" },
          description: "产品组 / 计划",
        },
      ],
    },
    {
      id: "res-github",
      label: "GitHub",
      items: [
        {
          id: "r2",
          label: "docs/quarterly-review.md",
          mark: { text: "GitHub" },
          description: "acme/acme-web",
        },
      ],
    },
  ],
  conversations: {
    id: "conversations",
    label: "会话",
    items: [
      {
        id: "c_q3",
        label: "第三季度差异核对",
        icon: "chats",
        description: "财务对账 · 2 小时前",
      },
      {
        id: "c_review",
        label: "季度复盘提纲",
        icon: "chats",
        description: "研究助手 · 昨天",
      },
    ],
  },
  atConnectors: [
    {
      id: "connectors",
      label: "连接器",
      items: [
        {
          id: "slack",
          label: "Slack",
          mark: { text: "Slack" },
          description: "团队消息和频道",
          drill: "查看 Slack 的资源",
        },
        {
          id: "docs",
          label: "飞书文档",
          mark: { text: "飞书文档" },
          description: "需要连接你的账号",
          drill: "查看 飞书文档 的资源",
        },
        {
          id: "jira",
          label: "Jira",
          mark: { text: "Jira" },
          description: "项目和工单",
          badge: "待配置",
          disabled: true,
        },
      ],
    },
    {
      id: "files",
      label: "文件",
      items: [
        {
          id: "f1",
          label: "2026年第三季度报告.xlsx",
          file: { name: "2026年第三季度报告.xlsx" },
          description: "2026-11-24 上传",
        },
      ],
    },
    {
      id: "conversations",
      label: "会话",
      items: [
        {
          id: "c_q3",
          label: "第三季度差异核对",
          icon: "chats",
          description: "财务对账 · 2 小时前",
        },
      ],
    },
  ],
  resources: {
    title: "Slack · 资源",
    groups: [
      {
        id: "resources",
        label: "资源",
        items: [
          {
            id: "r1",
            label: "#产品组 的频道摘要",
            mark: { text: "Slack" },
            description: "slack://channel/C01/summary",
          },
          {
            id: "r2",
            label: "本周发布公告",
            mark: { text: "Slack" },
            description: "slack://canvas/F02",
          },
        ],
      },
    ],
  },
  slashOneSkill: [
    {
      id: "project-skills",
      label: "项目技能",
      items: [
        {
          id: "fix-issue",
          label: "fix-issue",
          icon: "skills",
          hint: "[issue-number]",
          description: "一条消息只能使用一个技能",
          disabled: true,
        },
        {
          id: "release-check",
          label: "release-check",
          icon: "skills",
          description: "一条消息只能使用一个技能",
          disabled: true,
        },
      ],
    },
  ],
  atQuery: "季度",
  emptyQuery: "预算表2019",
  empty: { slash: "没有匹配的技能或命令", at: "没有匹配的文件或资源" },
};

// ── Referenced conversations (§6.16.6, §6.16.21) ────────────────────────────

export type FixtureConversationRef = {
  id: string;
  /** Empty: a conversation without a title (the chip reads "Untitled conversation"). */
  title: string;
  href: string;
};

/**
 * Conversations a message references (@ conversations spec §3): the chips of the composer's strip
 * (one long title that truncates, one refused at send with its reason) and of a sent bubble.
 */
export const CONVERSATION_REF_FIXTURE: {
  refs: FixtureConversationRef[];
  long: FixtureConversationRef;
  refused: { ref: FixtureConversationRef; error: string };
  message: string;
} = {
  refs: [
    { id: "c_pricing", title: "定价方案讨论", href: "/chat/c_pricing" },
    { id: "c_q3", title: "第三季度差异核对", href: "/chat/c_q3" },
  ],
  long: {
    id: "c_long",
    title: "2026年欧盟与北美两套价格表的定价方案讨论与折扣规则逐项核对",
    href: "/chat/c_long",
  },
  refused: {
    ref: { id: "c_gone", title: "旧版报价单整理", href: "/chat/c_gone" },
    error: "会话已不可用",
  },
  message: "按定价那段会话里定的方案，做一份欧盟版",
};

// ── Project file picker (§6.16.31) ──────────────────────────────────────────

export type FixtureProjectFileEntry = {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
};

/**
 * The project file picker (§6.16.31): the project "acme-web" root, its `src/components`
 * folder (a listing stopped at its cap), the root filtered by "read", two files chosen, and the
 * error a device whose provider cannot list files shows.
 */
export const PROJECT_FILES_FIXTURE: {
  project: string;
  root: FixtureProjectFileEntry[];
  folderPath: string;
  folder: FixtureProjectFileEntry[];
  filter: string;
  filtered: FixtureProjectFileEntry[];
  selected: string[];
  emptyPath: string;
  max: number;
  unsupported: string;
} = {
  project: "acme-web",
  root: [
    { name: "docs", path: "docs", kind: "dir" },
    { name: "scripts", path: "scripts", kind: "dir" },
    { name: "src", path: "src", kind: "dir" },
    { name: "package.json", path: "package.json", kind: "file", size: 1843 },
    { name: "README.md", path: "README.md", kind: "file", size: 6420 },
    { name: "tsconfig.json", path: "tsconfig.json", kind: "file", size: 512 },
    { name: "vite.config.ts", path: "vite.config.ts", kind: "file", size: 968 },
  ],
  folderPath: "src/components",
  folder: [
    { name: "forms", path: "src/components/forms", kind: "dir" },
    { name: "Button.tsx", path: "src/components/Button.tsx", kind: "file", size: 2210 },
    { name: "Dialog.tsx", path: "src/components/Dialog.tsx", kind: "file", size: 5304 },
    { name: "Header.tsx", path: "src/components/Header.tsx", kind: "file", size: 3172 },
    { name: "Invoice.tsx", path: "src/components/Invoice.tsx", kind: "file", size: 8840 },
    { name: "Sidebar.tsx", path: "src/components/Sidebar.tsx", kind: "file", size: 4096 },
    { name: "Table.tsx", path: "src/components/Table.tsx", kind: "file", size: 7012 },
    { name: "Toast.tsx", path: "src/components/Toast.tsx", kind: "file", size: 1536 },
  ],
  filter: "read",
  filtered: [{ name: "README.md", path: "README.md", kind: "file", size: 6420 }],
  selected: ["README.md", "src/components/Invoice.tsx"],
  emptyPath: "scripts",
  max: 10,
  unsupported: "这台设备的连接方式不支持列出文件。",
};

// ── Composer inline tokens (composer inline tokens spec §1) ─────────────────

/** An inline token as the composer and the bubble draw it (`ComposerTokenData`). */
export type FixtureInlineToken = {
  kind: "connector" | "resource" | "file" | "projectFile" | "conversation" | "skill";
  id: string;
  label: string;
  icon?: { src?: string; initial?: string; fileType?: string };
  state?: "refused";
  reason?: string;
};

/**
 * The composer editor's blocks (`composer-editor`): a sentence with tokens of every kind, the
 * refused connector, the skill with its argument hint.
 */
export const COMPOSER_EDITOR_FIXTURE: {
  placeholder: string;
  tokens: {
    slack: FixtureInlineToken;
    resource: FixtureInlineToken;
    file: FixtureInlineToken;
    projectFile: FixtureInlineToken;
    conversation: FixtureInlineToken;
    skill: FixtureInlineToken;
    refused: FixtureInlineToken;
  };
  hint: string;
} = {
  placeholder: "输入消息，/ 使用命令",
  tokens: {
    slack: { kind: "connector", id: "conn-slack", label: "Slack", icon: { initial: "S" } },
    resource: {
      kind: "resource",
      id: "conn-slack:slack://channel/general",
      label: "#general",
      icon: { initial: "S" },
    },
    file: { kind: "file", id: "file-1", label: "季度报告.pdf", icon: { fileType: "PDF" } },
    projectFile: { kind: "projectFile", id: "src/app.ts", label: "src/app.ts" },
    conversation: { kind: "conversation", id: "conv-1", label: "发票对账的讨论" },
    skill: { kind: "skill", id: "fix-issue", label: "fix-issue" },
    refused: {
      kind: "connector",
      id: "conn-lark",
      label: "Lark",
      icon: { initial: "L" },
      state: "refused",
      reason: "这个连接器已不存在或已停用",
    },
  },
  hint: "[issue-number]",
};

/**
 * A sent message with inline tokens (composer inline tokens spec §1, user bubble): text with
 * tokens mid-sentence, and a skill invocation whose arguments hold a token.
 */
export const BUBBLE_TOKENS_FIXTURE: {
  text: (string | FixtureInlineToken)[];
  skill: { label: string; arguments: (string | FixtureInlineToken)[] };
} = {
  text: [
    "把 ",
    COMPOSER_EDITOR_FIXTURE.tokens.file,
    " 的结论发给 ",
    COMPOSER_EDITOR_FIXTURE.tokens.slack,
    " 里的 ",
    COMPOSER_EDITOR_FIXTURE.tokens.resource,
    "，再看看 ",
    COMPOSER_EDITOR_FIXTURE.tokens.projectFile,
    " 有没有要改的",
  ],
  skill: {
    label: "/fix-issue",
    arguments: [COMPOSER_EDITOR_FIXTURE.tokens.conversation, " 123"],
  },
};
