import { expect, type Page, test } from "@playwright/test";
import zh from "../messages/zh.json" with { type: "json" };
import { composer, createAgent, currentOrg, replies } from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

/**
 * The document CSP (client extensions spec §9.5, with the review rulings): every document carries
 * `script-src <host>/_next/ <host>/api/v1/client/ <host>/_capybara/client-host/ 'nonce-<n>';
 * connect-src 'self' <the object store's origin>; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'` with a fresh
 * nonce (dev adds `'unsafe-eval'`). Next puts the server's nonce on its own scripts, so every page
 * boots without a single violation; a script without the nonce, or from a same-origin path outside
 * those prefixes, does not run.
 *
 * The specs run on the production build by default (`CAPYBARA_E2E_WEB`, e2e/global-setup.ts), as
 * CI does: there every policy is checked to carry no `'unsafe-eval'` or `'unsafe-inline'`, and a
 * script with the nonce still cannot eval, so the production policy itself is what the browser
 * enforces here (#147).
 */

/** The web tier is the production build (the default; `dev` is for local debugging only). */
const PRODUCTION = process.env.CAPYBARA_E2E_WEB !== "dev";

const VIOLATIONS = "__cspViolations";

/** Records every `securitypolicyviolation` from before the first script of each document. */
async function recordViolations(page: Page): Promise<void> {
  await page.addInitScript((key: string) => {
    const seen: string[] = [];
    (window as unknown as Record<string, string[]>)[key] = seen;
    document.addEventListener("securitypolicyviolation", (e) => {
      seen.push(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`);
    });
  }, VIOLATIONS);
}

const violations = (page: Page) =>
  page.evaluate(
    (key: string) => (window as unknown as Record<string, string[]>)[key] ?? [],
    VIOLATIONS,
  );

/**
 * Opens `path` and returns the nonce of the document's CSP response header, after checking the
 * policy's shape and that Next's scripts in the document carry that same (server) nonce.
 */
async function visit(page: Page, path: string): Promise<string> {
  const res = await page.goto(path);
  expect(res, path).not.toBeNull();
  const csp = (await res?.allHeaders())?.["content-security-policy"] ?? "";
  const host = new URL(page.url()).host;
  const sources = `script-src ${host}/_next/ ${host}/api/v1/client/ ${host}/_capybara/client-host/ 'nonce-`;
  expect(csp.startsWith(sources), `${path}: ${csp}`).toBe(true);
  const nonce = /'nonce-([A-Za-z0-9+/]+={0,2})'/.exec(csp)?.[1];
  expect(nonce, `${path}: ${csp}`).toBeDefined();
  expect(csp.split("; ")[0]).not.toContain("'self'");
  // the web origin and the store's own origin (e2e/global-setup.ts), nothing else
  expect(csp.split("; ")[1]).toMatch(/^connect-src 'self' http:\/\/[a-z0-9.]+:\d+$/);
  expect(csp).not.toContain("'unsafe-inline'");
  if (PRODUCTION) expect(csp, `${path}: the production policy`).not.toContain("'unsafe-eval'");
  for (const d of ["object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) {
    expect(csp).toContain(d);
  }
  expect(csp).toContain("form-action 'self'");
  // the browser hides nonce attributes; the `nonce` property keeps the value Next rendered
  const rendered = await page.evaluate(() =>
    [...document.scripts].map((s) => s.nonce).filter((n) => n !== ""),
  );
  expect(rendered.length, path).toBeGreaterThan(0);
  expect(new Set(rendered), path).toEqual(new Set([nonce]));
  return nonce as string;
}

test("every page boots under the CSP", async ({ page }) => {
  await recordViolations(page);
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap csp");
  const nonces = new Set<string>();

  // the new conversation: hydrated when the composer takes a message, which streams back over SSE
  nonces.add(await visit(page, `/?agent=${agentId}`));
  await hydrated(page);
  const input = composer(page);
  await expect(input).toHaveAttribute("aria-placeholder", /^[^—]+$/);
  await input.fill("echo:csp ok");
  await input.press("Enter");
  await expect(page).toHaveURL(/\/chat\/[^/?#]+(#.*)?$/);
  await expect(replies(page).last()).toContainText("csp ok");
  const conversation = new URL(page.url()).pathname;
  expect(await violations(page)).toEqual([]);

  // a conversation, loaded as a document
  nonces.add(await visit(page, conversation));
  await hydrated(page);
  await expect(replies(page).last()).toContainText("csp ok");
  await expect(composer(page)).toBeEditable();
  expect(await violations(page)).toEqual([]);

  // org settings and the admin console: the sidebar hydrates and its navigation answers a click
  for (const path of ["/settings/organization", "/admin"]) {
    nonces.add(await visit(page, path));
    await hydrated(page);
    expect(await violations(page), path).toEqual([]);
  }
  await page.getByRole("navigation", { name: "主导航" }).getByRole("link").first().click();
  await hydrated(page);
  expect(await violations(page)).toEqual([]);
  // the same document again: a new nonce (nothing serves a cached copy)
  nonces.add(await visit(page, "/admin"));
  await hydrated(page);
  expect(await violations(page)).toEqual([]);

  // the sign-in page (signed out, no choice, a dark system: dark): only hydrated React moves <html>
  // to the light scheme
  await page.context().clearCookies();
  nonces.add(await visit(page, "/login"));
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page
    .getByRole("radiogroup", { name: "配色" })
    .getByRole("radio", { name: "浅色", exact: true })
    .click();
  await expect(html).toHaveAttribute("data-theme", "light");
  expect(await violations(page)).toEqual([]);

  // no choice and a light system (#1226): the nonce'd head script paints light, writing no cookie
  await page.context().clearCookies();
  await page.emulateMedia({ colorScheme: "light" });
  nonces.add(await visit(page, "/login"));
  await expect(html).toHaveAttribute("data-theme", "light");
  expect((await page.context().cookies()).some((c) => c.name === "cb-theme")).toBe(false);
  expect(await violations(page)).toEqual([]);

  // a fresh nonce per document
  expect(nonces.size).toBe(7);
});

test("dotted and slash-less app paths render under the CSP with the server's nonce, never the client's", async ({
  page,
}) => {
  await recordViolations(page);
  await signIn(page);
  // a client-chosen nonce and policy, sent on every request of this page
  await page.setExtraHTTPHeaders({
    "x-nonce": "Zm9yZ2VkLW5vbmNlLXZhbHVl",
    "content-security-policy": "script-src 'nonce-Zm9yZ2VkLW5vbmNlLXZhbHVl'",
  });
  // dotted, and the slash-less /api and /plugin-ui (no route handler takes them: (app)/[...rest])
  for (const path of ["/chat/x.y", "/agents/a.b", "/api", "/plugin-ui"]) {
    const nonce = await visit(page, path);
    expect(nonce).not.toBe("Zm9yZ2VkLW5vbmNlLXZhbHVl");
    // the signed-in shell (its not-found page inside the frame) hydrated without a violation
    await hydrated(page);
    expect(await violations(page), path).toEqual([]);
  }
});

test("a page connects to its own origin only, redirects included", async ({ page }) => {
  const external = "https://unselected.invalid/probe";
  let reached = 0;
  await page.route(external, (route) => {
    reached++;
    return route.fulfill({ headers: { "access-control-allow-origin": "*" }, body: "reached" });
  });
  await page.route("/api/csp-local", (route) => route.fulfill({ body: "ok" }));
  await page.route("/api/csp-redirect", (route) =>
    route.fulfill({ status: 302, headers: { location: external } }),
  );
  await recordViolations(page);
  await visit(page, "/login");
  const read = (url: string) =>
    page.evaluate(
      (u) =>
        fetch(u).then(
          (r) => r.text(),
          () => "refused",
        ),
      url,
    );
  expect(await read("/api/csp-local")).toBe("ok");
  expect(await violations(page)).toEqual([]);
  for (const [i, url] of [external, "/api/csp-redirect"].entries()) {
    expect(await read(url), url).toBe("refused");
    await expect.poll(async () => (await violations(page)).length).toBe(i + 1);
    expect((await violations(page))[i]).toMatch(/^connect-src /);
  }
  expect(reached).toBe(0);
});

test("an upload to a store the deployment did not name says which setting is missing", async ({
  page,
}) => {
  await signIn(page);
  const orgId = await currentOrg(page);
  const agentId = await createAgent(page, orgId, "Cap csp upload");
  // the kernel's presigned upload, moved to an origin the policy does not name
  await page.route(`**/api/v1/orgs/${orgId}/files`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const res = await route.fetch();
    const body = (await res.json()) as { upload: { url: string } };
    body.upload.url = "https://unnamed-store.invalid/bucket";
    return route.fulfill({ response: res, json: body });
  });
  await visit(page, `/?agent=${agentId}`);
  await hydrated(page);
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "blocked.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("csp upload probe"),
    });
  await expect(
    page.getByRole("alert").filter({ hasText: zh.errors.file.upload_blocked }),
  ).toBeVisible();
});

test("an inline script without the nonce is blocked", async ({ page }) => {
  await recordViolations(page);
  await visit(page, "/login");
  await expect(page.getByRole("textbox").first()).toBeVisible();
  const ran = await page.evaluate(async () => {
    const w = window as unknown as Record<string, unknown>;
    const s = document.createElement("script");
    s.textContent = "window.__injected = true";
    document.body.append(s);
    // an inline event handler is inline script too
    const img = document.createElement("img");
    img.setAttribute("onerror", "window.__handler = true");
    img.src = "data:,";
    document.body.append(img);
    await new Promise((r) => setTimeout(r, 200));
    return { script: w.__injected === true, handler: w.__handler === true };
  });
  expect(ran).toEqual({ script: false, handler: false });
  const seen = await violations(page);
  expect(seen.some((v) => v.startsWith("script-src"))).toBe(true);
});

test("a script with the nonce cannot eval under the production policy", async ({ page }) => {
  test.skip(!PRODUCTION, "the dev policy allows eval (React's dev Flight client)");
  await recordViolations(page);
  const nonce = await visit(page, "/login");
  await expect(page.getByRole("textbox").first()).toBeVisible();
  // Appended from a timer, outside the evaluate call: DevTools lets code it runs eval
  // (`allowUnsafeEvalBlockedByCSP`), which a script run synchronously inside it would inherit.
  await page.evaluate((n: string) => {
    const s = document.createElement("script");
    s.nonce = n;
    s.textContent =
      "try { window.__evalOutcome = eval('1 + 1') === 2 ? 'ran' : 'odd'; } catch (e) { window.__evalOutcome = e instanceof EvalError ? 'blocked' : String(e); }";
    setTimeout(() => document.body.append(s), 0);
  }, nonce);
  const outcome = async () =>
    page.evaluate(() => (window as unknown as Record<string, unknown>).__evalOutcome);
  await expect.poll(outcome).not.toBeUndefined();
  expect(await outcome()).toBe("blocked");
  const seen = await violations(page);
  expect(seen.some((v) => v.startsWith("script-src") && v.includes("eval"))).toBe(true);
});

test("a same-origin script outside the allowed paths is blocked", async ({ page }) => {
  await recordViolations(page);
  await visit(page, "/login");
  await expect(page.getByRole("textbox").first()).toBeVisible();
  const loads = await page.evaluate(async () => {
    /** How a script element ends: `load`, `error` (fetched, failed) or `blocked` (CSP). */
    const attempt = (src: string) =>
      new Promise<string>((resolve) => {
        const s = document.createElement("script");
        const onViolation = (e: SecurityPolicyViolationEvent) => {
          if (e.blockedURI.endsWith(src)) resolve("blocked");
        };
        document.addEventListener("securitypolicyviolation", onViolation);
        s.onload = () => resolve("load");
        s.onerror = () => setTimeout(() => resolve("error"), 100);
        s.src = src;
        document.body.append(s);
      });
    return {
      // same origin, but user content or API space: never script
      icon: await attempt("/icon.svg"),
      api: await attempt("/api/v1/me"),
      // inside the allowed prefixes the browser fetches (`error` on a 404; the dev server may
      // answer a missing chunk with something loadable): anything but `blocked`
      next: await attempt("/_next/static/csp-probe-missing.js"),
      client: await attempt("/api/v1/client/csp-probe/missing.js"),
      host: await attempt("/_capybara/client-host/csp-probe/missing.mjs"),
    };
  });
  expect(loads.icon).toBe("blocked");
  expect(loads.api).toBe("blocked");
  expect(["load", "error"]).toContain(loads.next);
  expect(["load", "error"]).toContain(loads.client);
  expect(["load", "error"]).toContain(loads.host);
  const seen = await violations(page);
  expect(seen.filter((v) => v.includes("/icon.svg")).length).toBeGreaterThan(0);
  expect(seen.some((v) => v.includes("/_next/static/csp-probe-missing.js"))).toBe(false);
});
