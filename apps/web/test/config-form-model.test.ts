import { describe, expect, it } from "vitest";
import {
  type ArrayNode,
  buildTree,
  type ConfigNode,
  type Draft,
  fromDraft,
  isEditedPath,
  isMissingIssue,
  issueText,
  itemTitle,
  mapIssues,
  newItemDraft,
  nodeId,
  nonMissingIssues,
  type ObjectNode,
  toDraft,
} from "../src/components/config-form/model";
import type { JsonSchema } from "../src/lib/json-schema";
import SCHEMA from "./support/openai-compatible-schema.json";

// The openai-compatible schema of the config forms spec §6, as `configJsonSchema` emits it.
const schema = SCHEMA as JsonSchema;

const child = (n: ConfigNode, key: string): ConfigNode => {
  if (n.kind !== "object") throw new Error(`${n.key} is not an object`);
  const c = n.children.find((x) => x.key === key);
  if (!c) throw new Error(`no ${key}`);
  return c;
};

const VALUE = {
  endpoints: [
    {
      name: "deepseek",
      baseUrl: "https://api.deepseek.com",
      dialect: "deepseek",
      models: [{ id: "deepseek-chat", contextWindow: 128000, maxOutputTokens: 8192 }],
    },
    {
      name: "a.b",
      baseUrl: "http://vllm.internal/v1",
      dialect: "generic",
      models: [
        { id: "m1", contextWindow: 1000, maxOutputTokens: 100 },
        { id: "m2", contextWindow: 2000, maxOutputTokens: 200, documents: true },
      ],
    },
  ],
};

describe("buildTree", () => {
  it("draws endpoints as a repeater of objects, the key after baseUrl, models as rows", () => {
    const root = buildTree(schema, "zh");
    // apiKeys is drawn per endpoint, not on its own
    expect(root.children.map((c) => c.key)).toEqual(["endpoints"]);
    const endpoints = child(root, "endpoints") as ArrayNode;
    expect(endpoints.kind).toBe("array");
    expect(endpoints.label).toBe("端点");
    expect(endpoints.title).toBe("{name}");
    expect(endpoints.subtitle).toBe("{baseUrl}");
    expect(endpoints.addLabel).toBe("添加端点");
    expect(endpoints.reorder).toBe(true);
    expect(endpoints.minItems).toBe(1);
    expect(endpoints.presets.map((p) => p.label)).toEqual(["DeepSeek", "其他兼容服务"]);
    const item = endpoints.item as ObjectNode;
    expect(item.children.map((c) => c.key)).toEqual([
      "name",
      "baseUrl",
      "$secret:apiKeys",
      "dialect",
      "midConversationSystem",
      "models",
    ]);
    const key = child(item, "$secret:apiKeys");
    expect(key).toMatchObject({
      kind: "itemSecret",
      path: "apiKeys",
      keyBy: "name",
      label: "API 密钥",
    });
    expect(child(item, "dialect")).toMatchObject({ kind: "scalar", widget: "select" });
    expect(
      (child(item, "dialect") as { options: { label: string }[] }).options.map((o) => o.label),
    ).toEqual(["通用（vLLM 等）", "DeepSeek", "通义千问（百炼）", "火山方舟"]);
    expect(child(item, "midConversationSystem")).toMatchObject({
      widget: "tristate",
      advanced: true,
    });
    const models = child(item, "models") as ArrayNode;
    const row = models.item as ObjectNode;
    expect(row.layout).toBe("row");
    expect(child(row, "contextWindow")).toMatchObject({
      type: "integer",
      unit: "tokens",
      required: true,
    });
    expect(child(row, "vision")).toMatchObject({ widget: "checkbox", required: false });
    expect(child(row, "streamIdleTimeoutMs")).toMatchObject({ advanced: true, unit: "毫秒" });
    // every node under the array belongs to the field `endpoints`
    expect(child(row, "vision").fieldPath).toBe("endpoints");
    expect(key.fieldPath).toBe("apiKeys");
  });

  it("labels in the page locale, else title, else the key", () => {
    const en = buildTree(schema, "en");
    expect(child(en, "endpoints").label).toBe("Endpoints");
    const plain = buildTree(
      {
        type: "object",
        properties: { region: { type: "string" }, zone: { type: "string", title: "Zone" } },
      },
      "zh",
    );
    expect(plain.children.map((c) => c.label)).toEqual(["region", "Zone"]);
  });

  it("orders by x-ui.order, then declaration; keeps sections on the root", () => {
    const root = buildTree(
      {
        type: "object",
        "x-ui": {
          sections: [
            { id: "conn", label: { zh: "连接", en: "Connection" } },
            { id: "keys", label: { zh: "凭据", en: "Credentials" } },
          ],
        },
        properties: {
          a: { type: "string" },
          b: { type: "string", "x-ui": { order: -1, section: "keys" } },
          c: { type: "string", "x-ui": { order: 2 } },
          d: { type: "string", "x-ui": { section: "conn" } },
        },
      },
      "en",
    );
    expect(root.children.map((c) => c.key)).toEqual(["b", "a", "d", "c"]);
    expect(root.sections.map((s) => s.label)).toEqual(["Connection", "Credentials"]);
    expect(child(root, "b").section).toBe("keys");
  });

  it("unions, tuples and x-unsupported are JSON; records of scalars key / value; nullable is its member", () => {
    const root = buildTree(
      {
        type: "object",
        properties: {
          u: { anyOf: [{ type: "string" }, { type: "number" }] },
          t: { type: "array", prefixItems: [{ type: "string" }], items: { type: "string" } },
          x: { "x-unsupported": true },
          headers: { type: "object", additionalProperties: { type: "string" } },
          n: { anyOf: [{ type: "integer" }, { type: "null" }] },
          tags: { type: "array", items: { type: "string" } },
        },
      },
      "en",
    );
    expect(root.children.map((c) => c.kind)).toEqual([
      "json",
      "json",
      "json",
      "record",
      "scalar",
      "array",
    ]);
  });
});

describe("drafts", () => {
  const root = buildTree(schema, "en");

  it("round-trips a value", () => {
    const draft = toDraft(root, VALUE);
    const { value, problems } = fromDraft(root, draft);
    expect(problems).toEqual([]);
    expect(value).toEqual(VALUE);
  });

  it("an emptied number is a required problem, never NaN", () => {
    const draft = toDraft(root, VALUE) as Extract<Draft, { t: "object" }>;
    const endpoints = draft.fields.endpoints as Extract<Draft, { t: "array" }>;
    const first = endpoints.items[0]?.draft as Extract<Draft, { t: "object" }>;
    const models = first.fields.models as Extract<Draft, { t: "array" }>;
    const model = models.items[0]?.draft as Extract<Draft, { t: "object" }>;
    model.fields.contextWindow = { t: "text", text: "" };
    const { value, problems } = fromDraft(root, draft);
    expect(problems).toEqual([
      expect.objectContaining({
        id: nodeId(["endpoints", 0, "models", 0, "contextWindow"]),
        kind: "required",
        label: "Context window",
      }),
    ]);
    expect(JSON.stringify(value)).not.toContain("NaN");
  });

  it("a new endpoint with an empty name is a problem on name; a preset prefills", () => {
    const endpoints = child(root, "endpoints") as ArrayNode;
    const blank = newItemDraft(endpoints);
    const { problems } = fromDraft(endpoints.item, blank, {}, ["endpoints", 2]);
    expect(problems.map((p) => p.id)).toContain(nodeId(["endpoints", 2, "name"]));
    expect(problems.find((p) => p.id === nodeId(["endpoints", 2, "name"]))?.kind).toBe("required");
    const preset = newItemDraft(endpoints, endpoints.presets[0]?.values);
    const r = fromDraft(endpoints.item, preset);
    expect(r.value).toMatchObject({
      name: "deepseek",
      baseUrl: "https://api.deepseek.com",
      dialect: "deepseek",
    });
  });

  it("checks types and limits", () => {
    const models = (child(root, "endpoints") as ArrayNode).item as ObjectNode;
    const row = (child(models, "models") as ArrayNode).item;
    const draft = toDraft(row, { id: "x", contextWindow: 1, maxOutputTokens: 1 }) as Extract<
      Draft,
      { t: "object" }
    >;
    draft.fields.contextWindow = { t: "text", text: "1.5" };
    draft.fields.maxOutputTokens = { t: "text", text: "0" };
    expect(fromDraft(row, draft).problems.map((p) => p.kind)).toEqual(["integer", "gt"]);
  });

  it("optional minItems arrays left empty have no problem and are absent; partial or required arrays still report minItems", () => {
    const arraySchema: JsonSchema = {
      type: "object",
      properties: {
        effortLevels: { type: "array", minItems: 2, items: { type: "string" } },
        optionalItems: {
          type: "array",
          minItems: 2,
          items: { type: "object", properties: { id: { type: "string" } } },
        },
        requiredTags: { type: "array", minItems: 1, items: { type: "string" } },
        requiredItems: {
          type: "array",
          minItems: 1,
          items: { type: "object", properties: { id: { type: "string" } } },
        },
      },
      required: ["requiredTags", "requiredItems"],
    };
    const tree = buildTree(arraySchema, "en");

    // Empty optional arrays are absent with no problems; empty required arrays report minItems.
    const empty = fromDraft(tree, toDraft(tree, {}));
    expect(empty.value).toEqual({ requiredTags: [], requiredItems: [] });
    expect(empty.problems).toEqual([
      expect.objectContaining({ id: "requiredTags", kind: "minItems", limit: 1 }),
      expect.objectContaining({ id: "requiredItems", kind: "minItems", limit: 1 }),
    ]);

    // Optional arrays with 0 < n < minItems still report minItems.
    const partial = fromDraft(
      tree,
      toDraft(tree, {
        effortLevels: ["low"],
        optionalItems: [{ id: "a" }],
        requiredTags: ["t"],
        requiredItems: [{ id: "x" }],
      }),
    );
    expect(partial.problems).toEqual([
      expect.objectContaining({ id: "effortLevels", kind: "minItems", limit: 2 }),
      expect.objectContaining({ id: "optionalItems", kind: "minItems", limit: 2 }),
    ]);

    // Optional arrays meeting minItems pass without problems.
    const ok = fromDraft(
      tree,
      toDraft(tree, {
        effortLevels: ["low", "high"],
        optionalItems: [{ id: "a" }, { id: "b" }],
        requiredTags: ["t"],
        requiredItems: [{ id: "x" }],
      }),
    );
    expect(ok.problems).toEqual([]);
    expect(ok.value).toEqual({
      effortLevels: ["low", "high"],
      optionalItems: [{ id: "a" }, { id: "b" }],
      requiredTags: ["t"],
      requiredItems: [{ id: "x" }],
    });
  });
});

describe("mapIssues", () => {
  const root = buildTree(
    {
      ...schema,
      "x-ui": {
        messages: {
          pdfDialect: {
            zh: "该方言不支持 PDF，请取消勾选",
            en: "This dialect does not accept PDF",
          },
        },
      },
    },
    "zh",
  );

  it("maps segments to the node, record keys to the item's key input, arrays to the repeater", () => {
    const { byNode, form } = mapIssues(root, VALUE, [
      {
        path: "endpoints.1.models.1.documents",
        segments: ["endpoints", 1, "models", 1, "documents"],
        message: "invalid value",
        messageKey: "pdfDialect",
      },
      { path: "apiKeys.a.b", segments: ["apiKeys", "a.b"], message: "too small (minimum 1)" },
      { path: "endpoints", segments: ["endpoints"], message: "invalid value" },
      { path: "nope.x", segments: ["nope", "x"], message: "unrecognized keys" },
      { path: "", segments: [], message: "invalid value" },
    ]);
    expect(byNode.get(nodeId(["endpoints", 1, "models", 1, "documents"]))).toBe(
      "该方言不支持 PDF，请取消勾选",
    );
    expect(byNode.get(nodeId(["endpoints", 1, "$secret:apiKeys"]))).toBe("too small (minimum 1)");
    expect(byNode.get(nodeId(["endpoints"]))).toBe("invalid value");
    expect(form).toEqual(["nope.x: unrecognized keys", "invalid value"]);
  });

  it("falls back to the dotted path when segments are missing", () => {
    const { byNode } = mapIssues(root, VALUE, [
      { path: "endpoints.0.baseUrl", message: "invalid url" },
    ]);
    expect(byNode.get(nodeId(["endpoints", 0, "baseUrl"]))).toBe("invalid url");
  });
});

describe("issueText: the kernel's issue texts in the page's words (one place)", () => {
  const scalar = (type: "string" | "number" | "integer") =>
    ({ kind: "scalar", type }) as unknown as Parameters<typeof issueText>[1];
  const node = (kind: "array" | "record" | "object") =>
    ({ kind }) as Parameters<typeof issueText>[1];

  it("a missing list asks for one item, any other missing value is required", () => {
    expect(issueText("expected array", node("array"), true)).toEqual({ key: "addOne" });
    expect(issueText("expected array", null, true)).toEqual({ key: "addOne" });
    expect(issueText("expected string", scalar("string"), true)).toEqual({ key: "required" });
    expect(issueText("expected number", scalar("number"), true)).toEqual({ key: "required" });
    expect(issueText("Required", scalar("string"), true)).toEqual({ key: "required" });
  });

  it("a wrong type on a value that is there is invalid", () => {
    expect(issueText("expected number", scalar("number"), false)).toEqual({ key: "invalid" });
  });

  it("limits name the limit for the node's kind", () => {
    expect(issueText("too small (minimum 1)", node("array"), true)).toEqual({ key: "addOne" });
    expect(issueText("too small (minimum 2)", node("array"), false)).toEqual({
      key: "minItems",
      limit: 2,
    });
    expect(issueText("too small (minimum 3)", scalar("string"), false)).toEqual({
      key: "minLength",
      limit: 3,
    });
    expect(issueText("too small (minimum 1)", scalar("string"), true)).toEqual({
      key: "required",
    });
    expect(issueText("too small (minimum 0)", scalar("integer"), false)).toEqual({
      key: "min",
      limit: 0,
    });
    expect(issueText("too big (maximum 5)", node("record"), false)).toEqual({
      key: "maxItems",
      limit: 5,
    });
    expect(issueText("too big (maximum 64)", scalar("string"), false)).toEqual({
      key: "maxLength",
      limit: 64,
    });
    expect(issueText("too big (maximum 9)", scalar("number"), false)).toEqual({
      key: "max",
      limit: 9,
    });
  });

  it("anything else is a generic invalid value", () => {
    for (const m of ["invalid url", "unrecognized keys", "no union member matched", "too small"])
      expect(issueText(m, scalar("string"), false)).toEqual({ key: "invalid" });
  });

  it("isMissingIssue: only issues about a value that is not there", () => {
    const value = { endpoints: [], name: "x" };
    expect(isMissingIssue({ path: "endpoints", message: "too small (minimum 1)" }, value)).toBe(
      true,
    );
    expect(isMissingIssue({ path: "apiKeys", message: "expected object" }, value)).toBe(true);
    expect(isMissingIssue({ path: "name", message: "too small (minimum 3)" }, value)).toBe(false);
    expect(isMissingIssue({ path: "url", message: "invalid url" }, value)).toBe(false);
    expect(
      isMissingIssue({ path: "x", message: "expected string", messageKey: "custom" }, value),
    ).toBe(false);
  });

  it("nonMissingIssues filters out missing issues and keeps non-missing ones", () => {
    const value = { models: [], baseUrl: "not-a-url" };
    const issues = [
      { path: "apiKey", message: "expected string" },
      { path: "models", message: "too small (minimum 1)" },
      { path: "baseUrl", message: "invalid url" },
    ];
    expect(nonMissingIssues(issues, value)).toEqual([{ path: "baseUrl", message: "invalid url" }]);
  });

  it("isEditedPath clears edited paths, their descendants and ancestors, but not siblings", () => {
    const edited = new Set([nodeId(["models", 0, "id"]), nodeId(["apiKey"])]);
    expect(isEditedPath(nodeId(["apiKey"]), edited)).toBe(true);
    expect(isEditedPath(nodeId(["models", 0, "id"]), edited)).toBe(true);
    expect(isEditedPath(nodeId(["models"]), edited)).toBe(true);
    expect(isEditedPath(nodeId(["models", 0, "baseUrl"]), edited)).toBe(false);
    expect(isEditedPath(nodeId(["models", 1, "id"]), edited)).toBe(false);
    expect(isEditedPath(nodeId(["baseUrl"]), edited)).toBe(false);

    const editedList = new Set([nodeId(["models"])]);
    expect(isEditedPath(nodeId(["models", 0, "id"]), editedList)).toBe(true);
    expect(isEditedPath(nodeId(["models"]), editedList)).toBe(true);
    expect(isEditedPath(nodeId(["apiKey"]), editedList)).toBe(false);
  });

  it("mapIssues renders through the page's words when given", () => {
    const root = buildTree(schema, "en");
    const { byNode, form } = mapIssues(
      root,
      { endpoints: [] },
      [
        { path: "endpoints", segments: ["endpoints"], message: "expected array" },
        { path: "nope", segments: ["nope"], message: "unrecognized keys" },
      ],
      (x) => `<${x.key}>`,
    );
    expect(byNode.get(nodeId(["endpoints"]))).toBe("<addOne>");
    expect(form).toEqual(["nope: <invalid>"]);
  });
});

describe("itemTitle", () => {
  const arr = (props: Record<string, unknown>, required: string[] = []) =>
    child(
      buildTree(
        {
          type: "object",
          properties: {
            list: { type: "array", items: { type: "object", properties: props, required } },
          },
        },
        "en",
      ),
      "list",
    ) as ArrayNode;

  it("is the name field, else id, else the first required string field; blank when empty", () => {
    const str = { type: "string" };
    expect(itemTitle(arr({ id: str, name: str }), { id: "i", name: "n" })).toBe("n");
    expect(itemTitle(arr({ url: str, id: str }), { id: "i", url: "u" })).toBe("i");
    expect(itemTitle(arr({ a: str, url: str }, ["url"]), { a: "x", url: "u" })).toBe("u");
    expect(itemTitle(arr({ name: str }), { name: "  " })).toBe("");
    expect(itemTitle(arr({ a: str }), { a: "x" })).toBe("");
  });

  it("the endpoints of the openai-compatible schema are titled by their name", () => {
    const endpoints = child(buildTree(schema, "en"), "endpoints") as ArrayNode;
    expect(itemTitle(endpoints, { name: "vllm" })).toBe("vllm");
  });
});
