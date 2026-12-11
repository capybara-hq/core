import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import {
  EMBED_TICKET_SKEW_SECONDS,
  EMBED_TICKET_TTL_SECONDS,
  EmbedTickets,
  isEmbedTicket,
} from "../../src/ui/embed-tickets.js";

/**
 * 嵌入令牌（审查重点 3）：`base64url(JSON 声明).base64url(HMAC-SHA256)`，密钥由主密钥经 HKDF 派生。
 * 给别的插件用、过期、篡改、格式不严格（填充、标准 base64 字符、多一段、JWT 头）一律返回 null。
 */

const K1 = Buffer.alloc(32, 1);
const K2 = Buffer.alloc(32, 2);
const T0 = 1_800_000_000_000;

const CLAIMS = {
  plugin: "example-board",
  scope: "org" as const,
  orgId: "11111111-1111-4111-8111-111111111111",
  accountId: "22222222-2222-4222-8222-222222222222",
  contribution: "board",
  role: "member" as const,
};

const tokens = (now: number, ring = createKeyring(K1, [])) => {
  return new EmbedTickets(ring, () => now);
};

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

const PREFIX = "cap_emb_";
const INFO = "capybara-embed-ticket/1";

/** Signs a claims part with the K1-derived ticket key (`info`: another derivation, old tokens). */
const signPart = (p: string, info = INFO, prefix = PREFIX): string => {
  const key = createKeyring(K1, []).deriveKey(info).current;
  return `${prefix}${p}.${b64(createHmac("sha256", key).update(`${info}.${p}`).digest())}`;
};

/**
 * Signs arbitrary claims with the K1-derived key (a ticket the kernel could not have issued); an
 * object without `v` gets `v: 1`, so a refusal is about the field under test.
 */
const signK1 = (claims: unknown): string => {
  const withV =
    typeof claims === "object" && claims !== null && !Array.isArray(claims) && !("v" in claims)
      ? { v: 1, ...claims }
      : claims;
  return signPart(b64(JSON.stringify(withV)));
};

/** The claims part and MAC of a ticket (without its prefix). */
const parts = (ticket: string): [string, string] =>
  ticket.slice(PREFIX.length).split(".") as [string, string];

describe("EmbedTickets", () => {
  it("签发：有效期 300 秒，校验返回声明（只含已知字段）", () => {
    const t = tokens(T0);
    const issued = t.issue(CLAIMS);
    expect(EMBED_TICKET_TTL_SECONDS).toBe(300);
    expect(issued.expiresAt.getTime()).toBe(T0 + 300_000);
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(t.verify(issued.token, "example-board")).toEqual({
      ...CLAIMS,
      exp: (T0 + 300_000) / 1000,
    });
  });

  it("带对话的令牌：声明里有 conversationId", () => {
    const t = tokens(T0);
    const conv = "33333333-3333-4333-8333-333333333333";
    const { token } = t.issue({ ...CLAIMS, contribution: "board-conv", conversationId: conv });
    expect(t.verify(token, "example-board")).toMatchObject({ conversationId: conv });
  });

  it("agentId round-trips in the claims", () => {
    const t = tokens(T0);
    const agentId = "44444444-4444-4444-8444-444444444444";
    const { token } = t.issue({ ...CLAIMS, contribution: "notes", agentId });
    expect(t.verify(token, "example-board")).toEqual({
      ...CLAIMS,
      contribution: "notes",
      agentId,
      exp: (T0 + 300_000) / 1000,
    });
    // an agent token names no conversation; a non-string agentId is refused
    const exp = (T0 + 300_000) / 1000;
    const conv = "33333333-3333-4333-8333-333333333333";
    expect(
      t.verify(signK1({ ...CLAIMS, exp, agentId, conversationId: conv }), CLAIMS.plugin),
    ).toBeNull();
    expect(t.verify(signK1({ ...CLAIMS, exp, agentId: 1 }), CLAIMS.plugin)).toBeNull();
    expect(() => t.issue({ ...CLAIMS, agentId, conversationId: conv })).toThrow(/invalid/);
  });

  it("platform claims with an orgId do not parse", () => {
    const t = tokens(T0);
    const exp = (T0 + 300_000) / 1000;
    const { orgId, ...rest } = CLAIMS;
    const platform = { ...rest, scope: "platform", role: "superAdmin", contribution: "home", exp };
    expect(t.verify(signK1(platform), CLAIMS.plugin)).toEqual(platform);
    expect(t.verify(signK1({ ...platform, orgId }), CLAIMS.plugin)).toBeNull();
    // a platform claim names no conversation, agent or file
    const conv = "33333333-3333-4333-8333-333333333333";
    for (const extra of [{ conversationId: conv }, { agentId: conv }, { fileId: conv }]) {
      expect(t.verify(signK1({ ...platform, ...extra }), CLAIMS.plugin)).toBeNull();
    }
    // not expressible in the type; refused at run time too
    const bad = { ...rest, scope: "platform", role: "superAdmin", orgId } as never;
    expect(() => t.issue(bad)).toThrow(/invalid/);
  });

  it("org claims without an orgId do not parse", () => {
    const t = tokens(T0);
    const exp = (T0 + 300_000) / 1000;
    const { orgId: _orgId, ...noOrg } = CLAIMS;
    expect(t.verify(signK1({ ...CLAIMS, exp }), CLAIMS.plugin)).not.toBeNull();
    expect(t.verify(signK1({ ...noOrg, exp }), CLAIMS.plugin)).toBeNull();
    // the scope is required and one of the two
    const { scope: _scope, ...noScope } = CLAIMS;
    expect(t.verify(signK1({ ...noScope, exp }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ ...CLAIMS, exp, scope: "deployment" }), CLAIMS.plugin)).toBeNull();
  });

  it("share claims round-trip: org, share and generation, no account or role", () => {
    const t = tokens(T0);
    const share = {
      plugin: CLAIMS.plugin,
      scope: "share" as const,
      orgId: CLAIMS.orgId,
      shareId: "44444444-4444-4444-8444-444444444444",
      generation: 2,
      contribution: "docx-embed",
    };
    const issued = t.issue(share);
    expect(issued.claims).toEqual({ ...share, exp: (T0 + 300_000) / 1000 });
    expect(t.verify(issued.token, CLAIMS.plugin)).toEqual({ ...share, exp: (T0 + 300_000) / 1000 });
  });

  it("share claims are parsed strictly; an org or platform claim never carries share fields", () => {
    const t = tokens(T0);
    const exp = (T0 + 300_000) / 1000;
    const share = {
      plugin: CLAIMS.plugin,
      scope: "share",
      orgId: CLAIMS.orgId,
      shareId: "44444444-4444-4444-8444-444444444444",
      generation: 1,
      contribution: "docx-embed",
      exp,
    };
    expect(t.verify(signK1(share), CLAIMS.plugin)).toEqual(share);
    const conv = "33333333-3333-4333-8333-333333333333";
    const { orgId: _o, ...noOrg } = share;
    const { shareId: _s, ...noShare } = share;
    const { generation: _g, ...noGeneration } = share;
    for (const bad of [
      { ...share, accountId: CLAIMS.accountId },
      { ...share, role: "member" },
      { ...share, conversationId: conv },
      { ...share, agentId: conv },
      { ...share, fileId: conv },
      { ...share, generation: 0 },
      { ...share, generation: -1 },
      { ...share, generation: 1.5 },
      { ...share, generation: "1" },
      { ...share, generation: Number.MAX_SAFE_INTEGER + 1 },
      { ...share, shareId: "" },
      noOrg,
      noShare,
      noGeneration,
    ]) {
      expect(t.verify(signK1(bad), CLAIMS.plugin)).toBeNull();
    }
    // an org token with a share id or a generation, a platform token with one: refused
    expect(t.verify(signK1({ ...CLAIMS, exp, shareId: share.shareId }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ ...CLAIMS, exp, generation: 1 }), CLAIMS.plugin)).toBeNull();
    const { orgId: _po, ...platformBase } = CLAIMS;
    const platform = { ...platformBase, scope: "platform", role: "superAdmin", exp };
    expect(t.verify(signK1(platform), CLAIMS.plugin)).not.toBeNull();
    expect(t.verify(signK1({ ...platform, shareId: share.shareId }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ ...platform, generation: 1 }), CLAIMS.plugin)).toBeNull();
    // not expressible in the type; refused at issuance too
    expect(() => t.issue({ ...share, accountId: CLAIMS.accountId } as never)).toThrow(/invalid/);
  });

  it("skill file claims round-trip in the org scope and are parsed strictly", () => {
    const t = tokens(T0);
    const exp = (T0 + 300_000) / 1000;
    const skillFile = {
      skillId: "55555555-5555-4555-8555-555555555555",
      version: 3,
      path: "scripts/读我.md",
    };
    const issued = t.issue({ ...CLAIMS, contribution: "docx-embed", skillFile });
    expect(t.verify(issued.token, CLAIMS.plugin)).toEqual({
      ...CLAIMS,
      contribution: "docx-embed",
      skillFile,
      exp,
    });
    // the longest path a manifest allows (512 code points, 4 bytes each) still fits a token
    const longest = { ...skillFile, path: "😀".repeat(512) };
    const long = t.issue({ ...CLAIMS, skillFile: longest });
    expect(t.verify(long.token, CLAIMS.plugin)).toMatchObject({ skillFile: longest });
    const conv = "33333333-3333-4333-8333-333333333333";
    const org = { ...CLAIMS, exp };
    for (const bad of [
      { ...org, skillFile: { ...skillFile, extra: 1 } },
      { ...org, skillFile: { skillId: skillFile.skillId, version: 1 } },
      { ...org, skillFile: { ...skillFile, version: 0 } },
      { ...org, skillFile: { ...skillFile, version: 1.5 } },
      { ...org, skillFile: { ...skillFile, version: "3" } },
      { ...org, skillFile: { ...skillFile, path: "" } },
      { ...org, skillFile: { ...skillFile, path: "a".repeat(513) } },
      { ...org, skillFile: { ...skillFile, skillId: "" } },
      { ...org, skillFile: [skillFile] },
      { ...org, skillFile: "k@1/a" },
      // never with a conversation, file or agent
      { ...org, conversationId: conv, skillFile },
      { ...org, conversationId: conv, fileId: conv, skillFile },
      { ...org, agentId: conv, skillFile },
    ]) {
      expect(t.verify(signK1(bad), CLAIMS.plugin)).toBeNull();
    }
    const { orgId: _po, ...platformBase } = CLAIMS;
    const platform = { ...platformBase, scope: "platform", role: "superAdmin", exp };
    expect(t.verify(signK1({ ...platform, skillFile }), CLAIMS.plugin)).toBeNull();
    const share = {
      plugin: CLAIMS.plugin,
      scope: "share",
      orgId: CLAIMS.orgId,
      shareId: "44444444-4444-4444-8444-444444444444",
      generation: 1,
      contribution: "docx-embed",
      exp,
    };
    expect(t.verify(signK1({ ...share, skillFile }), CLAIMS.plugin)).toBeNull();
    expect(() => t.issue({ ...CLAIMS, conversationId: conv, skillFile })).toThrow(/invalid/);
  });

  it("a fileId without a conversation is a library file; never with an agent or a skill file", () => {
    const t = tokens(T0);
    const exp = (T0 + 300_000) / 1000;
    const fileId = "66666666-6666-4666-8666-666666666666";
    const { token } = t.issue({ ...CLAIMS, contribution: "docx-embed", fileId });
    expect(t.verify(token, CLAIMS.plugin)).toEqual({
      ...CLAIMS,
      contribution: "docx-embed",
      fileId,
      exp,
    });
    const org = { ...CLAIMS, exp };
    expect(t.verify(signK1({ ...org, fileId, agentId: fileId }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ ...org, fileId: "" }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ ...org, fileId: 7 }), CLAIMS.plugin)).toBeNull();
    const skillFile = { skillId: fileId, version: 1, path: "a.md" };
    expect(t.verify(signK1({ ...org, fileId, skillFile }), CLAIMS.plugin)).toBeNull();
  });

  it("superAdmin role only with platform scope", () => {
    const t = tokens(T0);
    const exp = (T0 + 300_000) / 1000;
    const { orgId: _orgId, ...noOrg } = CLAIMS;
    expect(t.verify(signK1({ ...CLAIMS, exp, role: "superAdmin" }), CLAIMS.plugin)).toBeNull();
    expect(
      t.verify(signK1({ ...noOrg, exp, scope: "platform", role: "member" }), CLAIMS.plugin),
    ).toBeNull();
    expect(
      t.verify(signK1({ ...noOrg, exp, scope: "platform", role: "superAdmin" }), CLAIMS.plugin),
    ).toMatchObject({ scope: "platform", role: "superAdmin" });
  });

  it("给别的插件用 → null", () => {
    const t = tokens(T0);
    const { token } = t.issue(CLAIMS);
    expect(t.verify(token, "other-plugin")).toBeNull();
    expect(t.verify(token, "")).toBeNull();
  });

  it("过期 → null（容许至多 30 秒时钟偏差）", () => {
    const { token } = tokens(T0).issue(CLAIMS);
    expect(EMBED_TICKET_SKEW_SECONDS).toBeLessThanOrEqual(30);
    const exp = T0 + 300_000;
    expect(tokens(exp - 1).verify(token, "example-board")).not.toBeNull();
    expect(
      tokens(exp + EMBED_TICKET_SKEW_SECONDS * 1000 - 1).verify(token, "example-board"),
    ).not.toBeNull();
    expect(
      tokens(exp + EMBED_TICKET_SKEW_SECONDS * 1000).verify(token, "example-board"),
    ).toBeNull();
    expect(tokens(exp + 3_600_000).verify(token, "example-board")).toBeNull();
  });

  it("篡改声明或签名 → null", () => {
    const t = tokens(T0);
    const { token } = t.issue(CLAIMS);
    const [payload, mac] = parts(token);
    // 改声明（换插件 / 组织 / 延长过期），签名照旧
    const forged = (over: Record<string, unknown>) =>
      `${PREFIX}${b64(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), ...over }))}.${mac}`;
    expect(t.verify(forged({ orgId: "99999999-9999-4999-8999-999999999999" }), CLAIMS.plugin)).toBe(
      null,
    );
    expect(t.verify(forged({ exp: T0 / 1000 + 86_400 }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(forged({ plugin: "todo" }), "todo")).toBeNull();
    // 改签名一位
    const flipped = Buffer.from(mac, "base64url");
    flipped[0] = (flipped[0] as number) ^ 1;
    expect(t.verify(`${PREFIX}${payload}.${b64(flipped)}`, CLAIMS.plugin)).toBeNull();
    // 截短签名
    expect(t.verify(`${PREFIX}${payload}.${mac.slice(0, 20)}`, CLAIMS.plugin)).toBeNull();
    expect(t.verify(`${PREFIX}${payload}.`, CLAIMS.plugin)).toBeNull();
  });

  it("only the ticket format verifies: prefix, v: 1 and the ticket key (plan task 3.2c)", () => {
    const t = tokens(T0);
    const exp = T0 / 1000 + 60;
    expect(t.issue(CLAIMS).token.startsWith(PREFIX)).toBe(true);
    expect(t.verify(signK1({ ...CLAIMS, exp }), CLAIMS.plugin)).not.toBeNull();
    // a pre-3.2c token: no prefix, the old key derivation and no v
    const old = b64(JSON.stringify({ ...CLAIMS, exp }));
    expect(t.verify(signPart(old, "capybara-embed/1", ""), CLAIMS.plugin)).toBeNull();
    // the old key under the new prefix, and the new key without a prefix
    expect(
      t.verify(
        signPart(b64(JSON.stringify({ v: 1, ...CLAIMS, exp })), "capybara-embed/1"),
        CLAIMS.plugin,
      ),
    ).toBeNull();
    expect(
      t.verify(signPart(b64(JSON.stringify({ v: 1, ...CLAIMS, exp })), INFO, ""), CLAIMS.plugin),
    ).toBeNull();
    // no v, or another version
    expect(t.verify(signPart(b64(JSON.stringify({ ...CLAIMS, exp }))), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ v: 2, ...CLAIMS, exp }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signK1({ v: "1", ...CLAIMS, exp }), CLAIMS.plugin)).toBeNull();
    // the verified claims carry no format field
    expect(t.verify(signK1({ ...CLAIMS, exp }), CLAIMS.plugin)).not.toHaveProperty("v");
    expect(isEmbedTicket(t.issue(CLAIMS).token)).toBe(true);
    expect(isEmbedTicket("cap_pat_x")).toBe(false);
  });

  it("别的主密钥签的 → null；轮换后上一把主密钥签的仍可校验", () => {
    const old = tokens(T0, createKeyring(K2, [])).issue(CLAIMS).token;
    expect(tokens(T0, createKeyring(K1, [])).verify(old, CLAIMS.plugin)).toBeNull();
    expect(tokens(T0, createKeyring(K1, [K2])).verify(old, CLAIMS.plugin)).not.toBeNull();
  });

  it("格式严格：填充、标准 base64 字符、多段、JWT 头、非 JSON、缺字段、多字段、非字符串输入 → null", () => {
    const t = tokens(T0);
    const { token } = t.issue(CLAIMS);
    const [payload, mac] = parts(token);
    for (const bad of [
      `${PREFIX}${payload}=.${mac}`,
      `${PREFIX}${payload}.${mac}=`,
      `${PREFIX}${payload.replace(/-/g, "+").replace(/_/g, "/")}x.${mac}`,
      `${PREFIX}${payload}.${mac}.x`,
      `${PREFIX}x.${payload}.${mac}`,
      // the ticket without its prefix, or with another one
      `${payload}.${mac}`,
      `cap_pat_${payload}.${mac}`,
      ` ${token}`,
      `${token}\n`,
      "",
      ".",
      "a.b",
      "x".repeat(10_000),
    ]) {
      expect(t.verify(bad, CLAIMS.plugin), bad.slice(0, 40)).toBeNull();
    }
    for (const bad of [null, undefined, 42, {}, ["a"]]) {
      expect(t.verify(bad as unknown as string, CLAIMS.plugin)).toBeNull();
    }
    // 用同一把派生密钥正确签名、但内容不合规的声明：仍然拒绝（声明逐字段核对）
    // the implementation's derivation (HKDF info capybara:capybara-embed-ticket/1), with v: 1
    const signWithSameKey = (claims: unknown): string =>
      typeof claims === "string" ? signPart(b64(claims)) : signK1(claims);
    const exp = T0 / 1000 + 60;
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp }), CLAIMS.plugin)).not.toBeNull();
    expect(t.verify(signWithSameKey("not json"), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey([CLAIMS]), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey({ ...CLAIMS }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp: String(exp) }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp: exp + 0.5 }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp, admin: true }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp, orgId: 1 }), CLAIMS.plugin)).toBeNull();
    // 角色（A38）：必须是四种之一，缺了也拒绝
    const { role: _role, ...noRole } = CLAIMS;
    expect(t.verify(signWithSameKey({ ...noRole, exp }), CLAIMS.plugin)).toBeNull();
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp, role: "root" }), CLAIMS.plugin)).toBeNull();
    for (const role of ["owner", "admin", "member", "guest"]) {
      expect(t.verify(signWithSameKey({ ...CLAIMS, exp, role }), CLAIMS.plugin)).toMatchObject({
        role,
      });
    }
    expect(
      t.verify(signWithSameKey({ ...CLAIMS, exp, conversationId: null }), CLAIMS.plugin),
    ).toBeNull();
    // 声明的过期时间远超签发有效期（不可能由内核签出）
    expect(t.verify(signWithSameKey({ ...CLAIMS, exp: exp + 86_400 }), CLAIMS.plugin)).toBeNull();
    // JWT 形状（alg 头）：三段，直接拒绝
    const jwtish = `${b64('{"alg":"none"}')}.${b64(JSON.stringify({ ...CLAIMS, exp }))}.`;
    expect(t.verify(jwtish, CLAIMS.plugin)).toBeNull();
  });
});
