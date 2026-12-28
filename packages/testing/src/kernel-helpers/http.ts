import { createHash } from "node:crypto";
import {
  AccountsModule,
  AccountsService,
  createLogger,
  type KernelHttp,
  type KernelSchemaDb,
  openKernelCliOverPool,
} from "@capybara-hq/kernel";
import type { TestKernel } from "./lifecycle.js";

/** The password `createLocalAccount` gives accounts (and `login` / `joinOrg` use by default). */
export const TEST_PASSWORD = "correct horse battery";

/** Options of a {@link KernelRequest} call (`http.inject` options; `csrf: false` drops the header). */
export type KernelRequestOptions = Parameters<KernelHttp["inject"]>[0] & { csrf?: boolean };
export type KernelResponse = Awaited<ReturnType<KernelHttp["inject"]>>;

/**
 * A signed-in user's request function: `http.inject` with the session cookies (kept from each
 * response) and the `X-Capybara-Csrf` header.
 */
export type KernelRequest = (opts: KernelRequestOptions) => Promise<KernelResponse>;

function toSetCookieList(header: string | number | string[] | undefined): string[] {
  if (header === undefined) return [];
  if (Array.isArray(header)) return header;
  return [String(header)];
}

/** A request function with its own cookie jar (signed out until a response sets cookies). */
export function cookieRequest(http: KernelHttp): KernelRequest {
  const jar = new Map<string, string>();
  return async ({ csrf = true, ...opts }) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const res = await http.inject({
      ...opts,
      headers: {
        ...(cookie !== "" && { cookie }),
        ...(csrf && { "x-capybara-csrf": "1" }),
        ...(opts.headers as Record<string, string> | undefined),
      },
    });
    for (const raw of toSetCookieList(res.headers["set-cookie"])) {
      const [pair = "", ...attrs] = raw.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = decodeURIComponent(pair.slice(eq + 1).trim());
      const gone = value === "" || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a));
      if (gone) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
}

function expectStatus(res: KernelResponse, status: number, what: string): void {
  if (res.statusCode !== status) {
    throw new Error(`${what}: expected HTTP ${status}, got ${res.statusCode}: ${res.body}`);
  }
}

/**
 * Creates a local account with {@link TEST_PASSWORD}; returns its id. `opts.superAdmin` makes it a
 * super admin (the platform's admin routes, e.g. revoking an extension's grant).
 */
export async function createLocalAccount(
  db: KernelSchemaDb,
  login: string,
  displayName = login,
  opts: { superAdmin?: boolean; password?: string } = {},
): Promise<string> {
  // the accounts module over the caller's Kysely; closing the context leaves it open
  const app = await openKernelCliOverPool(db, {
    logger: createLogger("error"),
    modules: [AccountsModule],
  });
  try {
    return (
      await app.get(AccountsService).createLocal({
        login,
        password: opts.password ?? TEST_PASSWORD,
        displayName,
        ...(opts.superAdmin === true && { superAdmin: true }),
      })
    ).id;
  } finally {
    await app.close();
  }
}

/** Signs in over HTTP and returns the user's request function. */
export async function login(
  k: Pick<TestKernel, "http">,
  name: string,
  password = TEST_PASSWORD,
): Promise<KernelRequest> {
  const req = cookieRequest(k.http);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: name, password },
  });
  expectStatus(res, 200, `login ${name}`);
  return req;
}

/** Creates an org as `req`'s user (who becomes its owner); returns its id. */
export async function createOrg(req: KernelRequest, name = "Acme"): Promise<string> {
  const res = await req({ method: "POST", url: "/api/v1/orgs", payload: { name } });
  expectStatus(res, 201, "create org");
  return (res.json() as { org: { id: string } }).org.id;
}

/** A file {@link uploadLibraryFile} uploads. */
export interface LibraryFileUpload {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

/**
 * Uploads a file to `req`'s user's file library in `orgId` as the web does (`POST
 * /api/v1/orgs/:orgId/files` with purpose `library` and the bytes' sha256, the bytes through the
 * presigned form the kernel answers, then `POST .../files/:id/finalize`) and returns its `fileId`,
 * ready. Needs a kernel with an object store (`fake-object-store`, or the isolation harness's
 * `storage` option) whose presigned address this process can reach.
 */
export async function uploadLibraryFile(
  req: KernelRequest,
  orgId: string,
  file: LibraryFileUpload,
): Promise<string> {
  const base = `/api/v1/orgs/${encodeURIComponent(orgId)}/files`;
  const created = await req({
    method: "POST",
    url: base,
    payload: {
      name: file.name,
      contentType: file.contentType,
      size: file.bytes.byteLength,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
      purpose: "library",
    },
  });
  expectStatus(created, 201, `create library file ${file.name}`);
  const { file: view, upload } = created.json() as {
    file: { id: string; status: string };
    upload: {
      method: "PUT" | "POST";
      url: string;
      headers: Record<string, string>;
      fields?: Record<string, string>;
    } | null;
  };
  // the caller already owns these bytes: the kernel made the file on its blob, ready at once
  if (upload === null) return view.id;
  const body = Buffer.from(file.bytes);
  let sent: Response;
  if (upload.method === "PUT") {
    sent = await fetch(upload.url, { method: "PUT", headers: upload.headers, body });
  } else {
    // a POST policy form: the fields first, the file last
    const form = new FormData();
    for (const [key, value] of Object.entries(upload.fields ?? {})) form.append(key, value);
    form.append("file", new Blob([body], { type: file.contentType }));
    sent = await fetch(upload.url, { method: "POST", headers: upload.headers, body: form });
  }
  if (!sent.ok) {
    throw new Error(
      `upload library file ${file.name}: the store answered HTTP ${sent.status}: ${await sent.text()}`,
    );
  }
  const finalized = await req({ method: "POST", url: `${base}/${view.id}/finalize` });
  expectStatus(finalized, 200, `finalize library file ${file.name}`);
  return view.id;
}

/**
 * Enables a loaded extension in one test org through the org admin HTTP switch.
 * Pass an org admin's request function. For a catalog-backed extension, enable its plugin first.
 */
export async function enableOrgExtension(
  req: KernelRequest,
  orgId: string,
  name: string,
): Promise<void> {
  const on = await req({
    method: "PUT",
    url: `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions/${encodeURIComponent(name)}`,
    payload: { enabled: true },
  });
  expectStatus(on, 200, `enable ${name}`);
}

/**
 * Switches on in `orgId`, through the org's extension switch (`PUT
 * /api/v1/orgs/:orgId/extensions/:name`; `req` is an org admin), every model provider the kernel
 * loaded that is not on there yet, and returns their names. A model provider is on only in the
 * orgs that enabled it (like every other extension), so a test that saves or runs an agent in a
 * new org calls this first; `only` limits it to those providers.
 */
export async function enableModelProviders(
  req: KernelRequest,
  orgId: string,
  only?: readonly string[],
): Promise<string[]> {
  const list = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
  expectStatus(list, 200, "list the org's extensions");
  const { extensions } = list.json() as {
    extensions: { plugin: string; enabled: boolean; available: boolean; provides: string[] }[];
  };
  const enabled: string[] = [];
  for (const e of extensions) {
    if (e.enabled || !e.available) continue;
    if (!e.provides.some((p) => p.startsWith("model-provider@"))) continue;
    if (only !== undefined && !only.includes(e.plugin)) continue;
    await enableOrgExtension(req, orgId, e.plugin);
    enabled.push(e.plugin);
  }
  return enabled;
}

/**
 * A new account joins the org through an invitation (created by `owner`, accepted with `login`
 * and {@link TEST_PASSWORD}); returns the account id and its signed-in request function.
 */
export async function joinOrg(
  k: Pick<TestKernel, "http">,
  owner: KernelRequest,
  orgId: string,
  name: string,
  role: "member" | "admin" = "member",
): Promise<{ accountId: string; req: KernelRequest }> {
  const inv = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/invitations`,
    payload: { role },
  });
  expectStatus(inv, 201, "create invitation");
  const req = cookieRequest(k.http);
  const accepted = await req({
    method: "POST",
    url: `/api/v1/invitations/${(inv.json() as { token: string }).token}/accept`,
    payload: { login: name, password: TEST_PASSWORD, displayName: name },
  });
  expectStatus(accepted, 200, "accept invitation");
  return { accountId: (accepted.json() as { account: { id: string } }).account.id, req };
}

/**
 * Creates an org-visible agent; returns its id. An agent has every tool the org offers unless
 * `disabledTools` turns it off (tools default-on spec), and every skill on in the org unless
 * `disabledSkills` turns it off (skills default-on spec); with several tools model-fake answers
 * ordinary messages instead of calling one.
 */
export async function createAgent(
  req: KernelRequest,
  orgId: string,
  opts: {
    model?: { provider: string; model: string };
    disabledTools?: unknown[];
    disabledSkills?: unknown[];
  } = {},
): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: opts.model ?? { provider: "model-fake", model: "fake-1" },
        disabledTools: opts.disabledTools ?? [],
        ...(opts.disabledSkills !== undefined && { disabledSkills: opts.disabledSkills }),
      },
      visibility: "org",
    },
  });
  expectStatus(res, 201, "create agent");
  return (res.json() as { agent: { id: string } }).agent.id;
}

/** Creates a conversation with the agent; returns its id. */
export async function createConversation(
  req: KernelRequest,
  orgId: string,
  agentId: string,
): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId },
  });
  expectStatus(res, 201, "create conversation");
  return (res.json() as { conversation: { id: string } }).conversation.id;
}

/** Posts a user message; returns its event seq. */
export async function postMessage(
  req: KernelRequest,
  orgId: string,
  conversationId: string,
  text: string,
): Promise<number> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/messages`,
    payload: { text },
  });
  expectStatus(res, 202, "post message");
  return (res.json() as { event: { seq: number } }).event.seq;
}
