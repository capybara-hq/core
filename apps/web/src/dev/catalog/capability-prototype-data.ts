export const CAPABILITY_ROUTES = [
  "nav",
  "extensions",
  "extension",
  "marketplace",
  "market-sources",
  "models",
  "channels",
  "web-tools",
  "web-fetch",
  "devices",
  "login",
  "directory",
  "previews",
  "context",
  "local-agents",
  "triggers",
  "push",
  "storage",
  "usage",
  "org",
  "org-context",
  "org-web-fetch",
  "org-models",
  "org-previews",
  "org-triggers",
  "org-extensions",
  "member",
  "member-channels",
  "member-previews",
  "member-extensions",
  "org-channels",
  "org-market",
  "org-directory",
  "hub",
] as const;

export type CapabilityPrototypeView = (typeof CAPABILITY_ROUTES)[number];

type Provider = {
  name: string;
  extension: string;
  description: string;
  on: boolean;
};

type Capability = {
  title: string;
  description: string;
  section: string;
  providers: Provider[];
  selectable?: true;
};

export const PROVIDER_FIXTURES = {
  models: {
    title: "模型",
    description: "管理模型服务和平台可用的模型。",
    section: "模型服务",
    providers: [
      { name: "OpenAI", extension: "openai", description: "GPT-5.2 · GPT-5 mini", on: true },
      { name: "本地模型", extension: "local-model", description: "Qwen3 8B", on: false },
    ],
  },
  channels: {
    title: "渠道",
    description: "管理组织可接入的消息渠道。",
    section: "渠道提供方",
    providers: [
      { name: "飞书", extension: "lark", description: "8 个连接 · 3 个组织", on: true },
      { name: "Webhook", extension: "webhook", description: "尚无连接", on: false },
    ],
  },
  "web-tools": {
    title: "网页工具",
    description: "管理智能体使用的网页搜索和读取服务。",
    section: "搜索提供方",
    selectable: true,
    providers: [
      { name: "Jina", extension: "jina", description: "网页搜索与内容读取", on: true },
      { name: "Brave Search", extension: "brave", description: "通用网页搜索", on: true },
      { name: "Tavily", extension: "tavily", description: "面向智能体的搜索服务", on: false },
    ],
  },
  "web-fetch": {
    title: "网页工具",
    description: "管理智能体使用的网页搜索和读取服务。",
    section: "读取提供方",
    selectable: true,
    providers: [
      { name: "Jina", extension: "jina", description: "提取网页正文", on: true },
      { name: "浏览器读取", extension: "browser", description: "提取动态页面内容", on: false },
    ],
  },
  devices: {
    title: "设备",
    description: "管理可用于新设备的提供方。现有设备保留原有绑定。",
    section: "设备提供方",
    providers: [
      { name: "Docker", extension: "docker", description: "容器沙箱 · 16 台设备", on: true },
      { name: "本机设备", extension: "local-device", description: "已连接的个人电脑", on: true },
      { name: "Firecracker", extension: "firecracker", description: "微型虚拟机", on: false },
    ],
  },
  login: {
    title: "登录方式",
    description: "选择在平台登录页显示的方式。",
    section: "外部登录方式",
    providers: [
      {
        name: "Google 登录",
        extension: "google",
        description: "允许已绑定的 Google 账号登录",
        on: true,
      },
      { name: "飞书登录", extension: "lark", description: "启用后将出现在平台登录页", on: false },
    ],
  },
  directory: {
    title: "通讯录",
    description: "管理目录提供方，查看各组织的同步状态。",
    section: "通讯录提供方",
    providers: [
      {
        name: "飞书通讯录",
        extension: "lark",
        description: "2 个组织已配置 · 1 个组织需要处理",
        on: true,
      },
      {
        name: "Microsoft Entra ID",
        extension: "entra",
        description: "暂无组织启用同步",
        on: false,
      },
    ],
  },
  previews: {
    title: "文件预览",
    description: "管理文件详情可用的预览提供方。",
    section: "文件预览提供方",
    providers: [
      { name: "文档预览", extension: "documents", description: "PDF、Office 与纯文本", on: true },
      { name: "网页预览", extension: "html-preview", description: "沙箱中的 HTML 文件", on: false },
    ],
  },
  context: {
    title: "上下文",
    description: "管理智能体运行开始时可获得的上下文。",
    section: "上下文提供方",
    providers: [
      {
        name: "项目上下文",
        extension: "project-context",
        description: "当前项目与工作区信息",
        on: true,
      },
      { name: "组织词汇表", extension: "glossary", description: "组织维护的术语和缩写", on: true },
    ],
  },
  "local-agents": {
    title: "本机智能体",
    description: "管理新会话可使用的本机智能体提供方。",
    section: "本机会话提供方",
    providers: [
      { name: "Codex", extension: "local-codex", description: "在个人设备上运行会话", on: true },
      {
        name: "Claude Code",
        extension: "local-claude",
        description: "在个人设备上运行会话",
        on: false,
      },
    ],
  },
  triggers: {
    title: "触发源",
    description: "管理自动化可接收的扩展事件。",
    section: "事件提供方",
    providers: [
      {
        name: "GitHub",
        extension: "github-events",
        description: "议题、拉取请求与代码推送",
        on: true,
      },
      {
        name: "Webhook 事件",
        extension: "webhook-events",
        description: "外部系统发送的自定义事件",
        on: false,
      },
    ],
  },
  push: {
    title: "推送",
    description: "暂停或恢复移动端推送。暂停期间保留已有注册。",
    section: "推送提供方",
    providers: [
      { name: "APNs", extension: "apns", description: "Apple 设备", on: true },
      { name: "FCM", extension: "fcm", description: "Android 设备", on: false },
    ],
  },
  storage: {
    title: "存储",
    description: "查看文件和产物使用的对象存储。",
    section: "当前对象存储",
    providers: [
      { name: "Amazon S3", extension: "s3", description: "文件、共享附件与运行产物", on: true },
    ],
  },
} satisfies Record<string, Capability>;

export type CapabilityId = keyof typeof PROVIDER_FIXTURES;

export function isCapability(view: CapabilityPrototypeView): view is CapabilityId {
  return Object.hasOwn(PROVIDER_FIXTURES, view);
}

export type ExtensionRow = {
  id: string;
  name: string;
  state: "failed" | "setup" | "running" | "stopped";
  reason?: string;
  points: string;
  bundle: string;
  version: string;
};

const providerRows = new Map<string, ExtensionRow>();
for (const [id, capability] of Object.entries(PROVIDER_FIXTURES)) {
  const point =
    id === "web-tools" ? "网页搜索" : id === "web-fetch" ? "网页读取" : capability.title;
  for (const provider of capability.providers) {
    const existing = providerRows.get(provider.extension);
    providerRows.set(provider.extension, {
      id: provider.extension,
      name: existing?.name ?? provider.name,
      state: "running",
      points: existing ? `${existing.points} · ${point}` : point,
      bundle: `@capybara-hq/plugin-${provider.extension}`,
      version: "v0.1.0",
    });
  }
}

const extensionRows: ExtensionRow[] = [
  {
    id: "slack",
    name: "Slack",
    state: "failed",
    reason: "当前版本未通过信任准入",
    points: "渠道 · 登录方式 · 通讯录",
    bundle: "@capybara-hq/plugin-slack",
    version: "v0.1.0-rc.23",
  },
  {
    id: "bedrock",
    name: "Amazon Bedrock",
    state: "setup",
    reason: "缺少部署凭据",
    points: "模型",
    bundle: "@capybara-hq/plugin-bedrock",
    version: "v0.1.0-rc.8",
  },
  {
    id: "openapi",
    name: "OpenAPI",
    state: "stopped",
    points: "连接协议",
    bundle: "@capybara-hq/plugin-openapi",
    version: "v0.1.0-rc.5",
  },
  ...providerRows.values(),
];

export const EXTENSIONS = extensionRows.sort((a, b) => {
  const order = { failed: 0, setup: 1, running: 2, stopped: 2 };
  return order[a.state] - order[b.state] || a.name.localeCompare(b.name, "zh");
});
