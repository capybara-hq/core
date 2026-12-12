import {
  defineExtension,
  platformOnly,
  type SecretReference,
  secret,
  type WebFetchProvider,
  WebProviderError,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/** More hops than the kernel's bound per fetch, so a redirect loop reaches the bound first. */
const MAX_HOPS = 20;
/** The reviewed origin its key is placed on (and the only host it may reach). */
const ORIGIN = "https://fetch.isolation.test";
/**
 * The paths its key is placed on. A credentialed request is never answered with a redirect (the
 * kernel refuses a 3xx even in manual mode, so a key never follows one), so the key goes only to
 * pages that answer directly, as a real provider's API does; redirecting pages get no key.
 */
const KEYED = "/keyed";

const DeploymentConfig = platformOnly(
  z.object({
    readerUrl: z
      .string()
      .url()
      .default(ORIGIN)
      .meta({
        purpose: {
          en: "Bind reader credentials to the platform reader URL.",
          zh: "将读取凭据绑定到平台指定的读取地址。",
        },
      }),
    apiKey: secret(z.string())
      .optional()
      .meta({
        purpose: {
          en: "Authenticate fixture page requests to the test page server.",
          zh: "向测试页面服务器验证测试页面请求。",
        },
      }),
  }),
);

/**
 * Fixture of `@capybara-hq/testing/isolation`: a `web-fetch@1` provider (catalog 12). It fetches the URL
 * through `ctx.net` itself, following up to 20 redirects by hand (`redirect: "manual"`, each hop
 * its own brokered request), and answers the final body as the page's markdown, titled `page from
 * process <pid>`. A refused hop or a status other than 2xx is an `unavailable` provider error. It
 * may reach `fetch.isolation.test` only.
 *
 * With its secret `apiKey` set (3.3a prerequisite (a)), every request to that origin under `/keyed`
 * carries it as a bearer: in isolation through one `web-fetch.fetch` credential placement reference
 * per request (the child never sees the key, only its presence); in process from the config.
 */
export default defineExtension({
  name: "isolation-web-fetch",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "web-fetch@1",
      purpose: {
        en: "Fetch fixture pages so the isolated harness has a fetch provider to call.",
        zh: "抓取测试页面，使隔离测试工具有一个可调用的抓取提供者。",
      },
    },
  ],
  config: { deployment: DeploymentConfig },
  permissions: {
    network: [
      {
        value: "fetch.isolation.test",
        purpose: {
          en: "Fetch the test pages and follow their redirects.",
          zh: "抓取测试页面并跟随其重定向。",
        },
      },
    ],
    credentialPlacements: [
      {
        id: "reader",
        operation: "web-fetch.fetch",
        scheme: "bearer",
        field: "apiKey",
        destination: { kind: "config-url", field: "readerUrl" },
        pathPrefix: KEYED,
        method: "POST",
        placement: { kind: "bearer" },
        purpose: {
          en: "In isolation, the platform attaches the fixture key to page requests; the extension never reads it.",
          zh: "隔离运行时由平台在页面请求上附加测试密钥，扩展本身读不到密钥。",
        },
      },
    ],
  },
  setup(ctx) {
    const provider: WebFetchProvider = {
      async fetch({ url, config, credentialPresent, signal }) {
        const apiKey = (config as { apiKey?: string } | undefined)?.apiKey;
        const configReference = ctx.secrets.configReference;
        // one reference per request: each is claimed once, and only for the reviewed origin
        const auth = async (
          target: string,
        ): Promise<{ headers?: Record<string, string>; secretRef?: SecretReference }> => {
          const at = new URL(target);
          if (at.origin !== ORIGIN || !at.pathname.startsWith(`${KEYED}/`)) return {};
          if (apiKey !== undefined) return { headers: { authorization: `Bearer ${apiKey}` } };
          if (credentialPresent?.apiKey === true && configReference)
            return { secretRef: await configReference.call(ctx.secrets, "reader") };
          return {};
        };
        let current = url;
        for (let hop = 0; hop < MAX_HOPS; hop++) {
          const { headers, secretRef } = await auth(current);
          const response = await ctx.net.fetch(
            current,
            {
              method: secretRef || headers ? "POST" : "GET",
              redirect: "manual",
              signal,
              ...(headers && { headers }),
            },
            secretRef ? { secretRef } : undefined,
          );
          const location = response.headers.get("location");
          if (response.status >= 300 && response.status < 400 && location) {
            await response.body?.cancel();
            current = new URL(location, current).href;
            continue;
          }
          if (!response.ok) {
            throw new WebProviderError(`The page answered ${response.status}`, {
              kind: "unavailable",
            });
          }
          return {
            finalUrl: current,
            title: `page from process ${process.pid}`,
            markdown: await response.text(),
            contentType: "text/markdown",
          };
        }
        throw new WebProviderError("Too many redirects", { kind: "unavailable" });
      },
    };
    ctx.provide("web-fetch@1", provider);
  },
});
