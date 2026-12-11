import { type Directory, defineExtension } from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest `directory@1` provider, an isolatable
 * point since catalog 10. One page with one active member of tenant `points` per org: external id
 * `member-<orgId>`, display name `Member from process <pid>` (the process that answered, so a test
 * can tell the sandboxed child from the kernel process). No config, no permissions.
 */
export default defineExtension({
  name: "isolation-directory",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "directory@1",
      purpose: {
        en: "List one fixture member so the isolated harness has a directory to read.",
        zh: "列出一个测试成员，使隔离测试工具有一个可读取的通讯录。",
      },
    },
  ],
  setup(ctx) {
    const directory: Directory = {
      async listMembers({ orgId }) {
        return {
          members: [
            {
              externalId: `member-${orgId ?? "none"}`,
              tenantId: "points",
              emailVerified: false,
              displayName: `Member from process ${process.pid}`,
              active: true,
            },
          ],
        };
      },
    };
    ctx.provide("directory@1", directory);
  },
});
