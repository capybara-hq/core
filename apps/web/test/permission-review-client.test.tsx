// The permission review of a plugin with client code (client extensions spec §5.4): components
// have their own row (not under "views / embeds"), and the client row's item is translated.
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionReview } from "../src/components/PermissionReview";
import type { PermissionGroup } from "../src/lib/extensions";
import { renderPage } from "./support/render";

afterEach(cleanup);

// what the kernel's permissionGroups returns for views, components and client code
const GROUPS: PermissionGroup[] = [
  {
    category: "ui",
    sensitive: false,
    items: ["view:tasks"],
    entries: [{ value: "view:tasks", sensitive: false }],
  },
  {
    category: "components",
    sensitive: true,
    items: ["brand", "hud"],
    entries: [
      { value: "brand", sensitive: true, reason: "ui_component" },
      { value: "hud", sensitive: true, reason: "ui_component" },
    ],
  },
  {
    category: "client",
    sensitive: true,
    items: ["client code"],
    entries: [{ value: "client code", sensitive: true, reason: "client_code" }],
  },
];

const review = (locale: "zh" | "en") =>
  renderPage(
    <PermissionReview
      plugin="theme-neon"
      groups={GROUPS}
      clientFiles={[{ path: "./dist/client/client.mjs", bytes: 8704 }]}
    />,
    { locale },
  );

describe("PermissionReview with client code", () => {
  for (const [locale, ui, components, client] of [
    ["zh", "界面（视图 / 嵌入页面）", "界面组件", "在浏览器中运行插件代码"],
    ["en", "Interface (views / embeds)", "Interface components", "Runs plugin code in the browser"],
  ] as const) {
    it(`${locale}: components have their own row and the client item is translated`, () => {
      review(locale);
      expect(screen.getByText(ui)).toBeTruthy();
      expect(screen.getByText(components)).toBeTruthy();
      expect(screen.getByText("· brand")).toBeTruthy();
      expect(screen.getByText("· hud")).toBeTruthy();
      expect(screen.getByText(`· ${client}`)).toBeTruthy();
      expect(screen.queryByText("· client code")).toBeNull();
      expect(screen.getByText("· ./dist/client/client.mjs · 8.5 KB")).toBeTruthy();
    });
  }
});

describe("PermissionReview with loopback port grants", () => {
  const groups: PermissionGroup[] = [
    {
      category: "deviceAccess",
      sensitive: true,
      items: ["browser", "local ports on the device (loopback)"],
      entries: [
        { value: "browser", sensitive: true, reason: "device_access" },
        {
          value: "local ports on the device (loopback)",
          sensitive: true,
          reason: "device_loopback_ports",
        },
      ],
    },
  ];
  for (const [locale, item, reason] of [
    ["zh", "该设备上的端口（回环）", "其设备服务可被授权访问本人设备上的端口"],
    [
      "en",
      "Ports on the device (loopback)",
      "its device services may be granted ports on the person's own device",
    ],
  ] as const) {
    it(`${locale}: the loopback item and its reason are translated`, () => {
      renderPage(<PermissionReview plugin="browser" groups={groups} />, { locale });
      expect(screen.getByText(`· ${item}`)).toBeTruthy();
      expect(screen.getByText(reason, { exact: false })).toBeTruthy();
      expect(screen.queryByText("· local ports on the device (loopback)")).toBeNull();
    });
  }
});

describe("PermissionReview with raw egress", () => {
  const purpose = { zh: "WebSocket 长连接", en: "WebSocket long connection" };
  // what the kernel's permissionGroups returns for `permissions.fullAccess.rawEgress`
  const groups: PermissionGroup[] = [
    {
      category: "fullAccess",
      sensitive: true,
      items: ["raw network egress"],
      entries: [{ value: "raw network egress", sensitive: true, reason: "raw_egress", purpose }],
    },
  ];
  for (const [locale, title, item] of [
    ["zh", "完全访问", "原始网络连接：WebSocket 长连接"],
    ["en", "Full access", "Raw network connections: WebSocket long connection"],
  ] as const) {
    it(`${locale}: a sensitive full-access row with the declared purpose`, () => {
      renderPage(<PermissionReview plugin="lark" groups={groups} />, { locale });
      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(`· ${item}`)).toBeTruthy();
      expect(screen.queryByText("· raw network egress")).toBeNull();
      expect(screen.getAllByText(locale === "zh" ? "敏感" : "Sensitive").length).toBeGreaterThan(0);
    });
  }
});

describe("PermissionReview with an identity policy's emailVerified rule", () => {
  const groups: PermissionGroup[] = [
    {
      category: "secrets",
      sensitive: true,
      items: ["credential-exchange:https://oauth2.googleapis.com/token"],
      entries: [
        {
          value: "credential-exchange:https://oauth2.googleapis.com/token",
          sensitive: true,
          reason: "secrets",
          emailVerifiedRequireAny: [
            { claimPresent: "hd" },
            { emailDomain: ["gmail.com", "googlemail.com"] },
          ],
        },
      ],
    },
  ];
  for (const [locale, rule, claim, domain] of [
    [
      "zh",
      "身份源报告邮箱已验证，并且满足以下任一条件时，邮箱才算已验证；否则可以登录，但邮箱不算已验证：",
      "- 身份字段 hd 有值",
      "- 邮箱域名是 gmail.com、googlemail.com",
    ],
    [
      "en",
      "The email counts as verified only when the identity source reports it verified and one of these holds; otherwise sign-in works but the email is not verified:",
      "- the identity field hd has a value",
      "- the email domain is gmail.com, googlemail.com",
    ],
  ] as const) {
    it(`${locale}: lists each condition under the exchange entry`, () => {
      renderPage(<PermissionReview plugin="google" groups={groups} />, { locale });
      expect(
        screen.getByText("· credential-exchange:https://oauth2.googleapis.com/token"),
      ).toBeTruthy();
      expect(screen.getByText(rule)).toBeTruthy();
      expect(screen.getByText(claim)).toBeTruthy();
      expect(screen.getByText(domain)).toBeTruthy();
    });
  }
});

describe("PermissionReview shows what the kernel enforces on a route (plan task 3.2c)", () => {
  const groups: PermissionGroup[] = [
    {
      category: "embedRoutes",
      sensitive: true,
      items: ["GET /ui/events (embed)"],
      entries: [
        {
          value: "GET /ui/events (embed)",
          sensitive: true,
          reason: "embed_routes",
          route: {
            access: "embed",
            surfaces: ["board", "board-conv"],
            response: "stream",
            headers: ["x-board-version"],
            limits: { perMinute: 60, messageBytes: 16384 },
          },
        },
      ],
    },
  ];
  for (const [locale, lines] of [
    [
      "zh",
      [
        "由这些嵌入页面调用：board、board-conv",
        "流式响应",
        "额外请求头：x-board-version",
        "限额：每个调用方每分钟 60 次、单条消息不超过 16 KB",
      ],
    ],
    [
      "en",
      [
        "Called from the embed pages: board, board-conv",
        "Streamed response",
        "Extra request headers: x-board-version",
        "Limits: 60 requests a minute per caller, messages up to 16 KB",
      ],
    ],
  ] as const) {
    it(`${locale}: surfaces, response, headers and limits beside the route`, () => {
      renderPage(<PermissionReview plugin="example-board" groups={groups} />, { locale });
      expect(screen.getByText("· GET /ui/events (embed)")).toBeTruthy();
      for (const line of lines) expect(screen.getByText(line)).toBeTruthy();
    });
  }
});

describe("PermissionReview highlights a changed response mode (#1856 L3)", () => {
  const groups: PermissionGroup[] = [
    {
      category: "embedRoutes",
      sensitive: true,
      items: ["GET /ui/cards (embed)"],
      entries: [
        {
          value: "GET /ui/cards (embed)",
          sensitive: true,
          reason: "embed_routes",
          route: {
            access: "embed",
            surfaces: ["board"],
            response: "stream",
            responseChanged: { from: "unary" },
          },
        },
      ],
    },
  ];
  for (const [locale, mark, line] of [
    ["zh", "已变更", "响应方式与已批准版本不同：普通响应 → 流式响应"],
    [
      "en",
      "Changed",
      "Response mode changed since the approved version: Single response → Streamed response",
    ],
  ] as const) {
    it(`${locale}: a marked line instead of the plain mode`, () => {
      renderPage(<PermissionReview plugin="example-board" groups={groups} />, { locale });
      expect(screen.getByText(mark)).toBeTruthy();
      expect(screen.getByText(line)).toBeTruthy();
    });
  }
});

it.each([
  ["zh", "设备引擎", "执行命令"],
  ["en", "Device Engines", "run commands"],
] as const)("explains device Engine authority in %s", (locale, label, warning) => {
  renderPage(
    <PermissionReview
      plugin="device-docker"
      groups={[
        {
          category: "deviceEngine",
          sensitive: true,
          items: ["docker"],
          entries: [{ value: "docker", sensitive: true, reason: "device_engine" }],
        },
      ]}
    />,
    { locale },
  );
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByText(new RegExp(warning))).toBeTruthy();
});
