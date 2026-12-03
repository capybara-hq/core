import { describe, expect, it } from "vitest";
import { item } from "../../src/catalog/claude/report.js";
import {
  type PluginReviewAgentConnector,
  pluginReviewHash,
} from "../../src/catalog/plugin-import.js";

/**
 * The review digest covers the phase B fields on their own (review I1, M9): a change of only the
 * report, the license text, the format or a review flag gives another hash, with the files and
 * their content digest byte-identical.
 */

type HashInput = Parameters<typeof pluginReviewHash>[0];

const BASE: HashInput = {
  name: "solo",
  version: "1.0.0",
  contentDigest: "d".repeat(64),
  connectorTemplates: [],
  skills: [{ name: "one", path: "skills/one", files: 1 } as HashInput["skills"][number]],
  dependencies: [],
  source: { kind: "file", ref: "solo.tgz" },
  format: "claude-code",
  translation: {
    format: "claude-code",
    manifestPath: ".claude-plugin/plugin.json",
    sessionStart: false,
    items: [item("skill_imported", "skill", "one", { path: "skills/one" })],
  },
  licenseText: "MIT\n",
};
const FILES = [{ path: "skills/one/SKILL.md", sha256: "a".repeat(64) }];
const hash = (r: Partial<HashInput>) => pluginReviewHash({ ...BASE, ...r }, FILES);
const without = (k: "translation" | "licenseText"): HashInput => {
  const { [k]: _, ...rest } = BASE;
  return rest;
};

describe("pluginReviewHash", () => {
  it("is stable for the same input", () => {
    expect(hash({})).toBe(pluginReviewHash({ ...BASE }, [...FILES]));
    expect(hash({})).toMatch(/^[0-9a-f]{32}$/);
  });

  it("binds an official review to the publisher evidence and exact revision", () => {
    const name = "@capybara-hq/plugin-solo";
    const version = "1.0.0";
    const revision = { name, version, integrity: "sha512-example" };
    const proof = {
      revision,
      checked: true as const,
      repository: "https://github.com/capybara-hq/plugins",
      commit: "a".repeat(40),
      workflow: ".github/workflows/release.yml",
      buildType: "workflow/v1",
      evidenceDigest: "a".repeat(64),
      policyVersion: 1 as const,
    };
    const source = {
      kind: "marketplace" as const,
      ref: `official:${name}@${version}`,
      integrity: revision.integrity,
      marketplaceId: "official",
      detail: { registry: "https://registry.npmjs.org", publisherProof: proof },
    };
    const reviewed = hash({ source });
    expect(reviewed).not.toBe(hash({}));
    expect(
      hash({
        source: {
          ...source,
          detail: {
            ...source.detail,
            publisherProof: { ...proof, evidenceDigest: "b".repeat(64) },
          },
        },
      }),
    ).not.toBe(reviewed);
    expect(hash({ source: { ...source, integrity: "sha512-tampered" } })).not.toBe(reviewed);
  });

  it("changes with one more translation item, one changed detail, the license text and the format", () => {
    const base = hash({});
    const t = BASE.translation as NonNullable<HashInput["translation"]>;
    const hook = item("hooks_not_run", "hook", "Stop", { detail: { handlers: "command" } });
    const variants: Partial<HashInput>[] = [
      { translation: { ...t, items: [...t.items, hook] } },
      {
        translation: {
          ...t,
          items: [
            ...t.items,
            item("hooks_not_run", "hook", "Stop", { detail: { handlers: "prompt" } }),
          ],
        },
      },
      without("translation"),
      { licenseText: "Apache-2.0\n" },
      without("licenseText"),
      { format: "capybara" },
      { claudeManifestIgnored: true },
      { licenseTruncated: true },
    ];
    const seen = new Set([base]);
    for (const v of variants) {
      const h = "name" in v ? pluginReviewHash(v as HashInput, FILES) : hash(v);
      expect(h, JSON.stringify(v)).not.toBe(base);
      seen.add(h);
    }
    expect(seen.size).toBe(variants.length + 1);
  });

  it("covers agent templates (phase C) and leaves the digest of a plugin without any unchanged", () => {
    const base = hash({});
    expect(hash({ agentTemplates: [] })).toBe(base);
    const reviewer = {
      name: "reviewer",
      path: "agents/reviewer.md",
      description: "Reviews.",
      instructions: "Review.",
      model: "inherit" as const,
      connectors: [] as PluginReviewAgentConnector[],
    };
    const one = hash({ agentTemplates: [reviewer] });
    expect(one).not.toBe(base);
    expect(hash({ agentTemplates: [{ ...reviewer, model: "fast" }] })).not.toBe(one);
    expect(hash({ agentTemplates: [{ ...reviewer, tools: ["Read"] }] })).not.toBe(one);
    // the connectors it needs are part of what the super admin confirms
    expect(hash({ agentTemplates: [{ ...reviewer, connectors: [{ template: "gh" }] }] })).not.toBe(
      one,
    );
  });

  it("covers themes and leaves the digest of a plugin without any unchanged", () => {
    const base = hash({});
    // the digest of BASE before themes existed (over canonical JSON)
    expect(base).toBe("3f63a443424588630ce9b3c175adda79");
    expect(hash({ themes: [] })).toBe(base);
    const night = {
      id: "neon-grid",
      name: { en: "Neon Grid", zh: "霓虹网格" },
      schemes: ["dark" as const],
      fonts: 1,
      logo: true,
    };
    const one = hash({ themes: [night] });
    expect(one).not.toBe(base);
    expect(hash({ themes: [{ ...night, fonts: 2 }] })).not.toBe(one);
    expect(hash({ themes: [{ ...night, schemes: ["dark", "light"] }] })).not.toBe(one);
    // themes and agent templates never stand in for each other
    const reviewer = {
      name: "reviewer",
      path: "agents/reviewer.md",
      description: "Reviews.",
      instructions: "Review.",
      model: "inherit" as const,
      connectors: [] as PluginReviewAgentConnector[],
    };
    expect(hash({ agentTemplates: [reviewer], themes: [night] })).not.toBe(
      hash({ agentTemplates: [reviewer] }),
    );
  });
});

describe("pluginReviewHash survives the jsonb round trip of the stored review", () => {
  it("a connector template's auth and endpoint give the same hash with their keys reordered", () => {
    // The review is stored as jsonb, which reorders object keys; the confirm step recomputes the
    // hash from the stored review (plugin.review_stale on every import of slack 0.1.0-rc.4).
    const tpl = {
      id: "slack",
      plugin: "connector-mcp",
      connector: "slack",
      endpoint: { url: "https://mcp.slack.com/mcp", transport: "http" },
      auth: {
        type: "oauth_code",
        ownership: "personal",
        discovery: "mcp",
        client: "manual",
        tokenAuthMethod: "client_secret_post",
        scopes: ["search:read.public", "chat:write"],
      },
      editableEndpoint: false,
    } as unknown as HashInput["connectorTemplates"][number];
    const reordered = {
      editableEndpoint: false,
      auth: {
        scopes: ["search:read.public", "chat:write"],
        client: "manual",
        type: "oauth_code",
        discovery: "mcp",
        ownership: "personal",
        tokenAuthMethod: "client_secret_post",
      },
      endpoint: { transport: "http", url: "https://mcp.slack.com/mcp" },
      connector: "slack",
      plugin: "connector-mcp",
      id: "slack",
    } as unknown as HashInput["connectorTemplates"][number];
    expect(hash({ connectorTemplates: [reordered] })).toBe(hash({ connectorTemplates: [tpl] }));
    // a real change still changes it
    const other = { ...tpl, auth: { ...(tpl.auth as object), scopes: ["chat:write"] } };
    expect(hash({ connectorTemplates: [other as typeof tpl] })).not.toBe(
      hash({ connectorTemplates: [tpl] }),
    );
  });
});
