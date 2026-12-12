import { renderSigningText } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { renderClaims } from "../../src/device-access/signature-asks.js";

it("signs the reviewed rendering verbatim after expanding the project and conversation", () => {
  const template = { zh: "授权 {roots}", en: "Allow {roots}" };
  const raw = {
    roots: ["$project", "two"],
    context: { id: "$conversationId" },
    note: "x".repeat(150),
  };
  const { scope, text } = renderClaims(template, raw, "chat", "box", "/src/project");
  expect(scope).toEqual({
    roots: ["/src/project", "two"],
    context: { id: "chat" },
    note: raw.note,
  });
  for (const locale of ["zh", "en"] as const)
    expect(text[locale]).toBe(renderSigningText(template, scope, locale));
  expect(raw.roots[0]).toBe("$project");
});
it("refuses invalid claims including expansion past the scope limit", () => {
  const template = { zh: "许可", en: "Allow" };
  for (const value of [1.25, ["$project", "$project"]]) {
    expect(() => renderClaims(template, value, "chat", "box", `/${"p".repeat(2100)}`)).toThrowError(
      expect.objectContaining({ code: "invalid_request" }),
    );
  }
});
