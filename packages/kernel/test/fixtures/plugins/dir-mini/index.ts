import { type Directory, defineExtension, secret } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";
import { makeFakeImDirectory } from "../../../../../testing/fixtures/extensions/fake-im/src/index.js";

/**
 * A test extension that only provides `directory@1`: the fake-im implementation under another name
 * (identity source key `dir-mini:<tenant>`). Its deployment field `directoryUrl` (a book of
 * startFakeChannelServer()) is required and org-overridable: the platform leaves it empty, so an
 * org needs its own copy before it syncs (`needs_config` until then). The optional secret
 * `botToken` stands for a platform token: a failed listing echoes the org's token, else the
 * platform's, in its error message, as a careless extension might, so tests can check that the
 * kernel never stores either.
 */
export default defineExtension(
  withFixturePurposes({
    name: "dir-mini",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["directory@1"],
    config: {
      deployment: z.object({
        directoryUrl: z.string().url(),
        botToken: secret(z.string().min(1)).optional(),
      }),
    },
    setup(ctx) {
      const directory = makeFakeImDirectory(ctx);
      const wrapped: Directory = {
        ...directory,
        async listMembers(input) {
          try {
            return await directory.listMembers(input);
          } catch (err) {
            // the org's own token, else the platform's (an org copy runs without it)
            const token =
              (input.config as { botToken?: string }).botToken ??
              (ctx.config as { botToken?: string }).botToken;
            if (token === undefined) throw err;
            throw new Error(`invalid_auth for ${token}: ${(err as Error).message}`);
          }
        },
      };
      ctx.provide("directory@1", wrapped);
    },
  }),
);
