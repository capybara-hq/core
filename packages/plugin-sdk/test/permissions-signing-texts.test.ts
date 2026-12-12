import { expect, it } from "vitest";
import {
  defineExtension,
  parseExternalEvents,
  renderSigningText,
  validatePermissions,
} from "../src/index.js";

const template = { zh: "批准 {roots}", en: "Approve {roots}" };
const permissions = (signingTexts: unknown) => ({
  deviceAccess: { services: ["local"], hostServices: ["local"], signingTexts },
});

it("refuses more than 16 signing texts", () => {
  const entries = Array.from({ length: 17 }, (_, i) => [`text${i}`, template]);
  expect(validatePermissions("example", permissions(Object.fromEntries(entries.slice(1))))).toEqual(
    [],
  );
  expect(validatePermissions("example", permissions(Object.fromEntries(entries))).join()).toMatch(
    /signingTexts.*16/,
  );
});

it("requires both languages and bounds each template at 300 characters", () => {
  for (const bad of [
    { en: "Allow" },
    { ...template, en: "a".repeat(301) },
    { ...template, other: "x" },
  ]) {
    expect(validatePermissions("example", permissions({ allow: bad })).join()).toMatch(
      /signingTexts/,
    );
  }
  expect(
    validatePermissions("example", permissions({ allow: { ...template, en: "a".repeat(300) } })),
  ).toEqual([]);
});

it("keeps signing texts in normalized extension declarations", () => {
  const extension = defineExtension({
    name: "example",
    version: "1.0.0",
    sdk: "*",
    provides: [],
    permissions: {
      deviceAccess: {
        services: ["local"],
        hostServices: ["local"],
        signingTexts: { allow: template },
      },
    },
    setup() {},
  });
  expect(extension.permissions?.deviceAccess?.signingTexts).toEqual({ allow: template });
});

it("escapes and cuts signing text substitutions", () => {
  expect(renderSigningText(template, { roots: ["<a>", 'b&"'] }, "en")).toBe(
    "Approve &lt;a&gt;, b&amp;&quot;",
  );
  expect(renderSigningText(template, { roots: ["甲", "乙"] }, "zh")).toBe("批准 甲、乙");
  expect(renderSigningText(template, { roots: ["a".repeat(119), "b"] }, "en")).toBe(
    `Approve ${"a".repeat(119)},`,
  );
  expect(renderSigningText(template, { roots: "🐾".repeat(121) }, "en")).toBe(
    `Approve ${"🐾".repeat(120)}`,
  );
});

it("refuses unknown top-level fields in signing text", () => {
  expect(() => renderSigningText(template, {}, "en")).toThrow(/roots/);
  expect(() => renderSigningText({ ...template, en: "{constructor}" }, {}, "en")).toThrow(
    /constructor/,
  );
});

it("preserves signing metadata on external request options", () => {
  const signing = { scope: { roots: ["$project"] }, text: "allow" };
  const event = {
    type: "external_request",
    payload: {
      requestId: "r1",
      title: "Allow?",
      options: [
        {
          id: "yes",
          label: { zh: "是", en: "Yes" },
          signing,
        },
      ],
    },
  };
  expect(parseExternalEvents([event])).toEqual([event]);
  const invalid = {
    ...event,
    payload: {
      ...event.payload,
      options: [
        {
          id: "yes",
          label: { zh: "是", en: "Yes" },
          signing: { ...signing, scope: { roots: [1.5] } },
        },
      ],
    },
  };
  expect(() => parseExternalEvents([invalid])).toThrow(/signing.scope/);
});
