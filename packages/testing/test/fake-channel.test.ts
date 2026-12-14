import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeChannelServer,
  fakeDirectoryMember,
  fakeDm,
  startFakeChannelServer,
} from "../src/index.js";

let im: FakeChannelServer | undefined;
afterEach(async () => {
  await im?.stop();
  im = undefined;
});

const post = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pid": "42" },
    body: JSON.stringify(body),
  });

const msg = (key?: string) => ({
  appId: "app",
  target: { chatId: "c1", chatType: "dm" },
  message: { text: "hi" },
  ...(key !== undefined && { idempotencyKey: key }),
});

describe("startFakeChannelServer", () => {
  it("/send 按 (appId, idempotencyKey) 去重：重复请求返回同一 messageId，记进 duplicateSends", async () => {
    im = await startFakeChannelServer();
    const a = (await (await post(`${im.url}/send`, msg("k1"))).json()) as { messageId: string };
    const b = (await (await post(`${im.url}/send`, msg("k1"))).json()) as { messageId: string };
    const c = (await (await post(`${im.url}/send`, msg())).json()) as { messageId: string };
    expect(b.messageId).toBe(a.messageId);
    expect(c.messageId).not.toBe(a.messageId);
    expect(im.sent.map((s) => s.messageId)).toEqual([a.messageId, c.messageId]);
    expect(im.sent[0]?.pid).toBe(42);
    expect(im.duplicateSends).toHaveLength(1);
  });

  it("returns distinct message IDs for repeated sends when dedupeSends is false", async () => {
    im = await startFakeChannelServer({ dedupeSends: false });
    await post(`${im.url}/send`, msg("k1"));
    await post(`${im.url}/send`, msg("k1"));
    expect(im.sent).toHaveLength(2);
    expect(im.sent[0]?.messageId).not.toBe(im.sent[1]?.messageId);
    expect(im.duplicateSends).toEqual([]);
  });

  it("failNext 让接下来几次失败且不记录；finalText 取最后一次更新", async () => {
    im = await startFakeChannelServer();
    im.failNext("/send", 429, 1, 50);
    const r = await post(`${im.url}/send`, msg());
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ retryAfterMs: 50, reason: null });
    // 不可重试的失败可带原因（测试插件据此设 ChannelSendError.reason）
    im.failNext("/send", 403, 1, undefined, "target_gone");
    const gone = await post(`${im.url}/send`, msg());
    expect(gone.status).toBe(403);
    expect(await gone.json()).toEqual({ retryAfterMs: null, reason: "target_gone" });
    const { messageId } = (await (await post(`${im.url}/send`, msg())).json()) as {
      messageId: string;
    };
    await post(`${im.url}/update`, { ...msg(), messageId, message: { text: "final" } });
    const s = im.sent[0];
    if (!s) throw new Error("no message");
    expect(im.finalText(s)).toBe("final");
  });

  it("failNext with a chatId fails only requests to that chat", async () => {
    im = await startFakeChannelServer();
    im.failNext("/send", 403, 1, undefined, "target_gone", undefined, "dm-gone");
    const other = await post(`${im.url}/send`, msg());
    expect(other.status).toBe(200);
    const gone = await post(`${im.url}/send`, {
      ...msg(),
      target: { chatId: "dm-gone", chatType: "dm" },
    });
    expect(gone.status).toBe(403);
    expect(await gone.json()).toEqual({ retryAfterMs: null, reason: "target_gone" });
    const again = await post(`${im.url}/send`, {
      ...msg(),
      target: { chatId: "dm-gone", chatType: "dm" },
    });
    expect(again.status).toBe(200);
    expect(im.sent.map((s) => s.target.chatId)).toEqual([msg().target.chatId, "dm-gone"]);
  });

  it("failNext with a text match fails only the message whose text contains it", async () => {
    im = await startFakeChannelServer();
    im.failNext("/send", 403, 1, undefined, "target_gone", undefined, {
      chatId: "c1",
      textIncludes: "note",
    });
    const reply = await post(`${im.url}/send`, { ...msg(), message: { text: "the reply" } });
    expect(reply.status).toBe(200);
    const note = await post(`${im.url}/send`, { ...msg(), message: { text: "a note" } });
    expect(note.status).toBe(403);
    expect(im.sent.map((s) => s.message.text)).toEqual(["the reply"]);
  });

  it("长连接收到推送的事件；统计并发峰值", async () => {
    im = await startFakeChannelServer();
    const ac = new AbortController();
    const res = await fetch(`${im.url}/connect?connection=c1`, {
      signal: ac.signal,
      headers: { "x-pid": "7", "x-app-id": "app" },
    });
    expect(im.active("c1")).toMatchObject([{ pid: 7, appId: "app" }]);
    expect(im.push("c1", fakeDm("m1", "u1", "hello"))).toBe(1);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let buf = "";
    while (!buf.includes("hello")) buf += new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(buf.trim())).toMatchObject({ type: "message", text: "hello" });
    expect(im.maxConcurrent("c1")).toBe(1);
    ac.abort();
  });

  it("OAuth：authorize 带授权码回跳，token 换出用户与 nonce；授权码单次有效", async () => {
    im = await startFakeChannelServer();
    im.users.set("u1", { externalId: "u1", tenantId: "t1", displayName: "U1" });
    const q = new URLSearchParams({
      client_id: "cid",
      redirect_uri: "https://cap.example/cb",
      state: "s1",
      nonce: "n1",
      as: "u1",
    });
    const authz = await fetch(`${im.url}/oauth/authorize?${q}`, { redirect: "manual" });
    expect(authz.status).toBe(302);
    const back = new URL(authz.headers.get("location") ?? "");
    expect(back.searchParams.get("state")).toBe("s1");
    const code = back.searchParams.get("code");
    const tok = await post(`${im.url}/oauth/token`, { code, clientId: "cid", clientSecret: "x" });
    expect(await tok.json()).toMatchObject({ nonce: "n1", user: { externalId: "u1" } });
    const again = await post(`${im.url}/oauth/token`, { code, clientId: "cid", clientSecret: "x" });
    expect(again.status).toBe(400);
    q.set("as", "nobody");
    const denied = await fetch(`${im.url}/oauth/authorize?${q}`, { redirect: "manual" });
    expect(new URL(denied.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "access_denied",
    );
  });

  it("OAuth PKCE：授权时带 code_challenge 的，换 token 须带对应的 codeVerifier", async () => {
    im = await startFakeChannelServer();
    im.users.set("u1", { externalId: "u1", tenantId: "t1", displayName: "U1" });
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const codeFor = async () => {
      const q = new URLSearchParams({
        client_id: "cid",
        redirect_uri: "https://cap.example/cb",
        state: "s1",
        nonce: "n1",
        as: "u1",
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      const authz = await fetch(`${im?.url}/oauth/authorize?${q}`, { redirect: "manual" });
      return new URL(authz.headers.get("location") ?? "").searchParams.get("code");
    };
    const base = { clientId: "cid", clientSecret: "x" };
    const missing = await post(`${im.url}/oauth/token`, { ...base, code: await codeFor() });
    expect(missing.status).toBe(400);
    const wrong = await post(`${im.url}/oauth/token`, {
      ...base,
      code: await codeFor(),
      codeVerifier: "w".repeat(43),
    });
    expect(wrong.status).toBe(400);
    const ok = await post(`${im.url}/oauth/token`, {
      ...base,
      code: await codeFor(),
      codeVerifier: verifier,
    });
    expect(ok.status).toBe(200);
  });

  it("通讯录分页；failOnPage 让该页 500", async () => {
    im = await startFakeChannelServer();
    const b = im.book("org");
    b.members = ["a", "b", "c"].map((id) => fakeDirectoryMember(id));
    b.pageSize = 2;
    const p0 = (await (await fetch(`${b.url}/members`)).json()) as { next?: string };
    expect(p0.next).toBe("1");
    const p1 = (await (await fetch(`${b.url}/members?cursor=1`)).json()) as {
      members: unknown[];
      next?: string;
    };
    expect(p1.members).toHaveLength(1);
    expect(p1.next).toBeUndefined();
    b.failOnPage = 1;
    expect((await fetch(`${b.url}/members?cursor=1`)).status).toBe(500);
    expect(b.starts()).toBe(1);
  });

  describe("/send-file", () => {
    const bytes = Buffer.from("hello file");
    const fileBody = (key?: string, name = "report.txt") => ({
      appId: "app",
      target: { chatId: "c1", chatType: "dm" },
      file: { name, contentType: "text/plain", kind: "file", data: bytes.toString("base64") },
      locale: "en",
      ...(key !== undefined && { idempotencyKey: key }),
    });

    it("records the file with its decoded bytes and sha256", async () => {
      im = await startFakeChannelServer();
      const res = await post(`${im.url}/send-file`, fileBody("k1"));
      const { messageId } = (await res.json()) as { messageId: string };
      expect(messageId).toMatch(/^of_\d+$/);
      expect(im.sentFiles).toHaveLength(1);
      const f = im.sentFiles[0];
      expect(f).toMatchObject({
        appId: "app",
        name: "report.txt",
        contentType: "text/plain",
        kind: "file",
        messageId,
        pid: 42,
        idempotencyKey: "k1",
        locale: "en",
        target: { chatId: "c1", chatType: "dm" },
      });
      expect(f?.data.equals(bytes)).toBe(true);
      expect(f?.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    });

    it("dedupes on (appId, idempotencyKey) when dedupeSends is true", async () => {
      im = await startFakeChannelServer();
      const a = (await (await post(`${im.url}/send-file`, fileBody("k"))).json()) as {
        messageId: string;
      };
      const b = (await (await post(`${im.url}/send-file`, fileBody("k"))).json()) as {
        messageId: string;
      };
      expect(b.messageId).toBe(a.messageId);
      expect(im.sentFiles).toHaveLength(1);
      expect(im.duplicateFiles).toHaveLength(1);
    });

    it("records both sends when dedupeSends is false", async () => {
      im = await startFakeChannelServer({ dedupeSends: false });
      await post(`${im.url}/send-file`, fileBody("k"));
      await post(`${im.url}/send-file`, fileBody("k"));
      expect(im.sentFiles).toHaveLength(2);
      expect(im.duplicateFiles).toHaveLength(0);
    });

    it("failNext answers the reason without recording; textIncludes matches the file name", async () => {
      im = await startFakeChannelServer();
      im.failNext("/send-file", 400, 1, undefined, "rejected", undefined, {
        textIncludes: "secret",
      });
      const other = await post(`${im.url}/send-file`, fileBody("a", "plain.txt"));
      expect(other.status).toBe(200);
      const res = await post(`${im.url}/send-file`, fileBody("b", "secret.txt"));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ reason: "rejected" });
      expect(im.sentFiles.map((f) => f.name)).toEqual(["plain.txt"]);
    });

    it("delayNext records at arrival and answers late", async () => {
      im = await startFakeChannelServer();
      im.delayNext("/send-file", 300);
      const start = performance.now();
      const pending = post(`${im.url}/send-file`, fileBody("d"));
      await expect.poll(() => im?.sentFiles.length).toBe(1);
      const res = await pending;
      const answeredAfter = performance.now() - start;
      expect(res.status).toBe(200);
      expect(answeredAfter).toBeGreaterThanOrEqual(290);
    });

    it("keeps text and file idempotency keys apart", async () => {
      im = await startFakeChannelServer();
      await post(`${im.url}/send`, msg("same"));
      await post(`${im.url}/send-file`, fileBody("same"));
      expect(im.sent).toHaveLength(1);
      expect(im.sentFiles).toHaveLength(1);
      expect(im.duplicateSends).toHaveLength(0);
      expect(im.duplicateFiles).toHaveLength(0);
      await post(`${im.url}/send`, msg("same"));
      expect(im.duplicateSends).toHaveLength(1);
    });
  });
});
