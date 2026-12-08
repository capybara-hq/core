import { DIRECTORY_EXTENSION_POINT, type Directory } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { codecValue, type ExtensionCodec } from "./index.js";

export const DIRECTORY_PAGE_TIMEOUT_MS = 60_000;

export const directoryCodec = {
  point: DIRECTORY_EXTENSION_POINT,
  methods: {
    configured: { maxTimeoutMs: 2_000 },
    listMembers: { maxTimeoutMs: DIRECTORY_PAGE_TIMEOUT_MS },
  },
} as const satisfies ExtensionCodec;

const request = z.strictObject({
  orgId: z.string().min(1),
  cursor: z.string().optional(),
  config: z.record(z.string(), z.unknown()),
  credentialPresent: z.record(z.string(), z.boolean()).optional(),
});
const reply = z.object({
  members: z.array(
    z.object({
      externalId: z.string().min(1),
      tenantId: z.string().min(1),
      email: z.string().optional(),
      emailVerified: z.boolean(),
      displayName: z.string(),
      active: z.boolean(),
    }),
  ),
  next: z.string().optional(),
});

export const directoryRequest = (value: unknown) => codecValue(request, value);

export const directoryReply = (value: unknown): Awaited<ReturnType<Directory["listMembers"]>> => {
  const { next, members } = codecValue(reply, value);
  return {
    members: members.map(({ email, ...member }) => ({
      ...member,
      ...(email !== undefined && { email }),
    })),
    ...(next !== undefined && { next }),
  };
};
