import { defineExtension, platformOnly, secret } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const purpose = { en: "Verify a fixture directory tenant.", zh: "核对测试通讯录租户。" };
export const placement = {
  id: "tenant",
  operation: "directory.listMembers",
  scheme: "bearer",
  platformCredential: true,
  destination: { kind: "config-url", field: "apiUrl" },
  field: "token",
  method: "GET",
  pathPrefix: "/tenant",
  placement: { kind: "bearer" },
  purpose,
} as const;
export function sensitiveDirectory(name: string) {
  return defineExtension({
    name,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [{ value: "directory@1", purpose }],
    permissions: {
      credentialPlacements: [placement],
      network: [{ value: "example.org", purpose }],
    },
    config: {
      deployment: z.object({
        apiUrl: platformOnly(z.string().url().default("https://example.org")).meta({ purpose }),
        token: platformOnly(secret(z.string().optional())).meta({ purpose }),
      }),
    },
    setup(ctx) {
      ctx.provide("directory@1", {
        async listMembers() {
          return { members: [] };
        },
      });
    },
  });
}
export default sensitiveDirectory("sensitive-directory");
