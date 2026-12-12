/**
 * `/dev/ui` 目录页的路由表（纯数据：服务端页面、jsdom 单测与 Playwright 截图共用，不得引入 React 组件）。
 * 模板路由与 `PAGE_TEMPLATES` 一一对应（单测核对），名称为组件名去掉 `Page` 后的 kebab 形式。
 */
export const TEMPLATE_ROUTES = [
  "templates/overview",
  "templates/list",
  "templates/detail",
  "templates/form",
  "templates/settings",
  "templates/inbox",
  "templates/conversation",
  "templates/trace",
  "templates/wizard",
  "templates/auth",
  "templates/status",
  "templates/onboarding",
  "templates/setup",
  "templates/shared-file",
  "templates/library",
] as const;

export const OVERLAY_ROUTES = [
  "overlays/dialog",
  "overlays/dialog-fullscreen",
  "overlays/danger",
  "overlays/sheet",
  "overlays/menu",
  "overlays/command",
  "overlays/toast",
  "overlays/image-viewer",
] as const;

/** Layout proposals for maintainer review, outside the visual baseline matrix. */
export const SIGNING_ROUTES = [
  "pages/signing-prompt-command",
  "pages/signing-prompt-delegation-narrow",
  "pages/signing-prompt-delegation-outside",
  "pages/signing-prompt-delegation-replace",
  "pages/signing-prompt-machine-outside",
  "pages/signing-prompt-machine-combined",
  "pages/signing-prompt-machine-updated",
  "pages/signing-prompt-project-missing",
  "pages/signing-prompt-project-failed",
  "pages/signing-prompt-waiting",
  "pages/signing-prompt-cancelled",
  "pages/signing-prompt-error",
  "pages/signing-prompt-signed",
  "pages/signing-prompt-device",
  "pages/signing-prompt-device-requests",
  "pages/signing-prompt-logged-out",
  "pages/signing-prompt-link",
  "pages/signing-prompt-link-registered",
] as const;
export type SigningRoute = (typeof SIGNING_ROUTES)[number];

/**
 * Real app pages drawn from a seeded query cache in the admin console's shell (`pages.tsx`): no
 * kernel behind them. Screenshotted by their own visual specs (`visual/admin-overview.spec.ts`,
 * `visual/schedules-calendar.spec.ts`), so they are not catalog routes.
 */
export const PAGE_ROUTES = [
  ...SIGNING_ROUTES,
  "pages/admin-overview",
  "pages/admin-overview-isolation-available",
  "pages/admin-overview-isolation-failing",
  "pages/admin-overview-isolation-unknown",
  "pages/plugin-permission-review",
  "pages/plugin-permission-restore",
  "pages/app-reauthentication",
  // a device with an owner: rules, approvals and keep awake (device model simplification §6.8)
  "pages/device-owner",
  // one private endpoint state each (#1536; `visual/permission-private-endpoints.spec.ts`)
  "pages/plugin-permission-endpoints-configured",
  "pages/plugin-permission-endpoints-missing",
  "pages/plugin-permission-endpoints-undeclared",
  "pages/automations-calendar",
  "pages/automations-calendar-month",
  "pages/automations-calendar-admin",
  // the member pages of the responsive matrix (`member-pages.tsx`)
  "pages/member-agents",
  "pages/member-skills",
  "pages/member-connectors",
  "pages/member-plugins",
  "pages/member-appearance",
  "pages/member-automations",
  "pages/member-files",
  "pages/member-conversations",
  "pages/member-inbox",
  "pages/member-profile",
  // the composer's model picker drawn open, a model off in the org asked for ("Ask to turn on")
  "pages/member-model-picker",
  // a plugin package page and its extension page as a member reads them (no switch, no config)
  "pages/member-plugin",
  "pages/member-extension",
  "pages/member-org-extensions",
  "pages/member-file-previews",
  // the org admin pages of phase 2 (`admin-pages.tsx`)
  "pages/org-members",
  "pages/org-tokens",
  "pages/org-automations",
  "pages/org-audit",
  "pages/org-plugins",
  "pages/org-appearance",
  "pages/org-models",
  "pages/org-marketplace",
  "pages/org-extensions",
  "pages/org-capability-models",
  "pages/org-file-previews",
  "pages/org-web-tools",
  "pages/org-context",
  "pages/org-trigger-sources",
  "pages/org-directory",
  // the Plugins surface's detail: a package's overview, its extension's page, a deployment
  // extension's page
  "pages/org-plugin",
  "pages/org-plugin-permissions",
  "pages/org-security",
  "pages/org-extension",
  "pages/plugin-full-access-disclosure",
  "pages/org-deployment-extension",
  "pages/org-slack-extension",
  "pages/org-trajectories",
  "pages/org-evals",
  "pages/org-eval-set",
  "pages/org-eval-run",
  // three super admin pages of the sizing audit (`super-admin-pages.tsx`)
  "pages/platform-agent-templates",
  "pages/platform-agent-template",
  // one agent of any org, read-only: its connectors, pending connectors and sub-agents as rows
  "pages/platform-agent",
  "pages/platform-settings",
  // the super admin's Plugins surface (org usability spec, layout A): a plugin package's page
  // (组件 and 权限), its extension's page and a deployment extension's page (english-comments-ok: zh UI labels)
  "pages/platform-plugins",
  "pages/platform-permission-inventory",
  "pages/platform-permission-pending",
  "pages/platform-plugin",
  "pages/platform-plugin-permissions",
  "pages/platform-extension",
  "pages/platform-browser-kills",
  "pages/platform-deployment-extension",
  // Slack's capability sections (multi-capability extension pages spec §1) and its 登录 Sheet (english-comments-ok: zh UI label)
  "pages/platform-slack-extension",
  "pages/platform-slack-login-sheet",
  // the platform audit log with one filter set: the search leading the filter row (item #47)
  "pages/platform-audit",
  // the orgs table: a head without tabs whose search stands alone above the table
  "pages/platform-orgs",
  "pages/platform-extensions-list",
  "pages/platform-marketplace",
  "pages/platform-marketplace-sources",
  "pages/platform-capability-models",
  "pages/platform-capability-model-detail",
  "pages/platform-capability-web-tools",
  "pages/platform-capability-directory",
  "pages/platform-capability-channels",
  "pages/platform-capability-login",
  "pages/platform-push",
  "pages/platform-storage",
  // the collab plugin redesign prototype (`collab-prototype.tsx`), no visual spec
  "pages/collab-projects",
  "pages/collab-project",
  "pages/collab-item",
] as const;

/** The member pages drawn at `pages/member-<page>` (`member-pages.tsx`). */
export const MEMBER_PAGES = PAGE_ROUTES.filter((r) => r.startsWith("pages/member-")).map((r) =>
  r.slice("pages/member-".length),
) as readonly MemberPage[];
export type MemberPage =
  Extract<(typeof PAGE_ROUTES)[number], `pages/member-${string}`> extends `pages/member-${infer P}`
    ? P
    : never;

/** The org admin pages drawn at `pages/org-<page>` (`admin-pages.tsx`). */
export const ADMIN_PAGES = PAGE_ROUTES.filter((r) => r.startsWith("pages/org-")).map((r) =>
  r.slice("pages/org-".length),
) as readonly AdminPage[];
export type AdminPage =
  Extract<(typeof PAGE_ROUTES)[number], `pages/org-${string}`> extends `pages/org-${infer P}`
    ? P
    : never;

/** The super admin pages drawn at `pages/platform-<page>` (`super-admin-pages.tsx`). */
export const SUPER_ADMIN_PAGES = PAGE_ROUTES.filter((r) => r.startsWith("pages/platform-")).map(
  (r) => r.slice("pages/platform-".length),
) as readonly SuperAdminPage[];
export type SuperAdminPage =
  Extract<
    (typeof PAGE_ROUTES)[number],
    `pages/platform-${string}`
  > extends `pages/platform-${infer P}`
    ? P
    : never;

export const CATALOG_ROUTES = [
  "components",
  "table",
  ...OVERLAY_ROUTES,
  ...TEMPLATE_ROUTES,
  "stress",
  // every graphic a theme's brand replaces, with the fixture brand (theme brand coverage §3)
  "brand/fixture",
] as const;

/**
 * Components of the reference set (every state list in docs/design/spec.md; a unit test keeps the
 * two equal). `/dev/ui/reference/<component>` renders one block per state with the reference ids,
 * for the measuring spec and the side-by-side page; it is not part of the screenshot routes.
 */
export const REFERENCE_COMPONENTS = [
  "page-header",
  // the head rhythm across the templates (spec §4.2, acceptance item S)
  "head-rhythm",
  "action-row",
  "template-list",
  "template-form",
  "template-detail",
  "template-overview",
  "template-inbox",
  // the Files page's template (file library spec §6; design spec §5.13)
  "template-library",
  "template-trace",
  "template-settings",
  "template-wizard",
  "template-auth",
  "button",
  "input",
  "select",
  "switch",
  "segmented",
  "table",
  "icon",
  "sidebar",
  "stat-cards",
  "filter-chip",
  "prose",
  "thinking-row",
  // the process block, its rail and the pending-actions list (process blocks spec §1.3, §4)
  "process-block",
  "user-bubble",
  "run-divider",
  "tool-group",
  "tool-row",
  "diff-block",
  "approval-block",
  // what a command was refused that no card lifts (network ask spec §6.5)
  "network-facts",
  "question-block",
  "connect-block",
  "queued-message",
  "file-card",
  "file-outputs",
  "attachment-strip",
  "file-preview",
  // file sharing: the HTML document frame, the copy field and the shared file page (T14)
  "html-frame",
  "copy-field",
  // the one line people copy (spec §6.58), the line CopyField labels
  "copy-code",
  "shared-file-page",
  "subagent-group",
  "title-bar",
  "composer",
  // the composer's +, / and @ menus (composer menus spec §1)
  "composer-menu",
  // the composer's Lexical editor with inline tokens (composer inline tokens spec §1, §2)
  "composer-editor",
  // the composer's project files picker (composer menus spec §5)
  "project-file-picker",
  "picker-menu",
  "mode-menu",
  "command-palette",
  "inline-card",
  "property-section",
  "background-task",
  "task-output-panel",
  "right-panel",
  "template-conversation",
  // the role pass
  "no-access",
  "danger-zone",
  "secret-reveal",
  // plugin and component management acceptance: the detail / review section
  "content-section",
  // unslop fixes
  "error-detail",
  "file-picker",
  "run-row",
  "working-line",
  // the empty state's theme-art states (theme brand coverage §3; the built-in art has no list)
  "empty-state",
  // the new conversation page (agent profile design §4)
  "greeting",
  "agent-row",
  "quick-actions",
  // the agent map (agent map spec §9) and its entry in the composer (AC3)
  "agent-map",
  "agents-chip",
  // agent avatars (agent profile design §2.3)
  "avatar",
  // people and agents on something (spec §6.71)
  "avatar-stack",
  "person-name",
  // object rows naming a person in their meta (account profile, spec §6.17)
  "object-list",
  // config forms
  "repeater",
  "field-row",
  "key-value-editor",
  // loading states
  "skeleton",
  // one box is enough (acceptance item AB): the groupings inside a box
  "item-list",
  // the providers of a capability page (provider list design 2026-12-10, spec §6.33a)
  "provider-list",
  "subsection",
  "callout",
  // what a change would do, in its confirmation Dialog (text-pile pass, 2026-11-07)
  "impact-preview",
  // cards on the page ground (plugin scope phase 4, ruling P4-15)
  "card-grid",
  // one section of an overview page in its own state (admin overview design §10.2)
  "overview-section",
  // the usage chart: two panels on one x-axis, never a second y-scale (admin overview design §10.1)
  "trend-chart",
  // the automations calendar: week, month and the phone agenda (automations calendar design §6)
  "schedule-calendar",
  // the kanban board: columns, a held card, a locked column, the phone form (spec §6.69)
  "board",
  // the people and agents picker: field, panel states, the phone sheet (spec §6.70)
  "principal-picker",
  // tools with their policy next to them (the agent page's 工具 section, 2026-11-08)
  "tool-policy-list",
  // skills to choose, grouped with a select-all per group (maintainer acceptance 2026-11-12)
  "check-list",
  // theme picker card (themes spec §10)
  "theme-swatch",
  // the theme picker: the cards in one radio group (themes spec §10)
  "theme-swatch-group",
  // a device's head and its two modes (auto mode design §4, plan Task 10)
  "device-nameplate",
  // the touch components (design spec §6.51–§6.53; mobile app plan Task 25)
  "floating-button",
  "drawer",
  "nav-row",
  // the two-level stack and the two panes (mobile layout spec §5.2, design spec §6.47)
  "list-detail",
  // the follow-finger bottom sheet's drag states (spec §6.7; mobile layout spec §7.4)
  "sheet",
  "dialog",
  // an object's actions on compact: the action sheet at rest (spec §6.61)
  "action-sheet",
  // the app icon on a light and a dark ground (spec §6.49; mobile layout spec §10.2.1)
  "icon-preview",
] as const;

export type ReferenceComponent = (typeof REFERENCE_COMPONENTS)[number];

export const REFERENCE_ROUTES = REFERENCE_COMPONENTS.map((c) => `reference/${c}` as const);

export type CatalogRoute = (typeof CATALOG_ROUTES)[number];
export type TemplateRoute = (typeof TEMPLATE_ROUTES)[number];
export type OverlayRoute = (typeof OVERLAY_ROUTES)[number];
export type PageRoute = (typeof PAGE_ROUTES)[number];

export function isPageRoute(r: string): r is PageRoute {
  return (PAGE_ROUTES as readonly string[]).includes(r);
}

export function isCatalogRoute(r: string): r is CatalogRoute {
  return (CATALOG_ROUTES as readonly string[]).includes(r);
}

/** The component of a `reference/<component>` route, or null. */
export function referenceComponentOf(r: string): ReferenceComponent | null {
  const c = r.startsWith("reference/") ? r.slice("reference/".length) : "";
  return (REFERENCE_COMPONENTS as readonly string[]).includes(c) ? (c as ReferenceComponent) : null;
}

export function isOverlayRoute(r: string): r is OverlayRoute {
  return (OVERLAY_ROUTES as readonly string[]).includes(r);
}

export function isTemplateRoute(r: string): r is TemplateRoute {
  return (TEMPLATE_ROUTES as readonly string[]).includes(r);
}

/** 生产构建默认关闭目录页；截图回归用 `CAPYBARA_DEV_UI=1` 打开。 */
export function devUiEnabled(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.CAPYBARA_DEV_UI === "1";
}
