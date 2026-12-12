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

it("renders plain signing text and keeps later entries after a cut", () => {
  expect(renderSigningText(template, { roots: ["<a>", 'b&"'] }, "en")).toBe('Approve <a>, b&"');
  expect(renderSigningText(template, { roots: ["甲", "乙"] }, "zh")).toBe("批准 甲、乙");
  expect(renderSigningText(template, { roots: ["a".repeat(121), "/"] }, "en")).toBe(
    `Approve ${"a".repeat(120)}…, /`,
  );
  expect(renderSigningText(template, { roots: "🐾".repeat(121) }, "en")).toBe(
    `Approve ${"🐾".repeat(120)}…`,
  );
});

it("refuses signing text when all entries cannot fit safely", () => {
  const roots = Array.from({ length: 36 }, () => "a".repeat(60));
  expect(() =>
    renderSigningText({ ...template, en: "Approve {roots}, again {roots}" }, { roots }, "en"),
  ).toThrow(RangeError);
});

it("strips controls, bidi marks and separators before cutting", () => {
  const unsafe = "\u0000\n\u0085\u200e\u200f\u202a\u202e\u2066\u2069\u2028\u2029";
  expect(renderSigningText(template, { roots: [`${unsafe.repeat(20)}/`, "visible"] }, "en")).toBe(
    "Approve /, visible",
  );
});

it.each(["\n", "\u202e", "\u2028", "\u2029"])(
  "rejects an unsafe character %j in either language of a template",
  (character) => {
    for (const locale of ["zh", "en"] as const) {
      const unsafe = { ...template, [locale]: `${template[locale]}${character}!` };
      expect(validatePermissions("example", permissions({ allow: unsafe })).join()).toMatch(
        /signingTexts.*control or format/,
      );
    }
  },
);

it("strips unsafe characters from a template supplied directly to the renderer", () => {
  const unsafe = { zh: "批\u202e准\u2028 {roots}", en: "Ap\nprove\u2029 {roots}" };
  expect(renderSigningText(unsafe, { roots: "/" }, "zh")).toBe("批准 /");
  expect(renderSigningText(unsafe, { roots: "/" }, "en")).toBe("Approve /");
});

it("does not interpolate placeholders in scope values and appends unnamed claims", () => {
  expect(
    renderSigningText(template, { roots: ["{ignored}"], writable: "/", recursive: true }, "en"),
  ).toBe("Approve {ignored}\nrecursive: true\nwritable: /");
});

it("renders nested values as sanitized canonical JSON", () => {
  expect(
    renderSigningText(template, { roots: [{ z: "<root>\u202e\t", a: { mode: "&write" } }] }, "en"),
  ).toBe('Approve {"a":{"mode":"&write"},"z":"<root>"}');
});

it("restricts template ids and placeholders and requires a declared host service", () => {
  for (const id of ["Allow", "bad.id", "a".repeat(65)]) {
    expect(validatePermissions("example", permissions({ [id]: template })).join()).toMatch(
      /signingTexts/,
    );
  }
  for (const en of ["{", "}", "{a b}", "{{roots}}", "{roots.path}", "{}"]) {
    expect(
      validatePermissions("example", permissions({ allow: { ...template, en } })).join(),
    ).toMatch(/signingTexts/);
    expect(() => renderSigningText({ ...template, en }, { roots: "/" }, "en")).toThrow();
  }
  expect(
    validatePermissions("example", {
      deviceAccess: { services: ["local"], signingTexts: { allow: template } },
    }).join(),
  ).toMatch(/hostServices/);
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
