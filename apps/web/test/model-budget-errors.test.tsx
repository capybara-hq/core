import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ApiClientError } from "../src/lib/api";
import { useErrorMessage } from "../src/lib/use-error-message";
import { renderPage } from "./support/render";

function Message({ code, detail }: { code: string; detail: unknown }) {
  return <p>{useErrorMessage()(new ApiClientError(403, code, "raw", [], [detail]))}</p>;
}
afterEach(cleanup);
it.each(["en", "zh"] as const)(
  "localizes budget failures and whitelists details (%s)",
  (locale) => {
    const copy = { en, zh }[locale].errors;
    for (const key of [
      "budget_exceeded",
      "budget_currency_mismatch",
      "budget_unavailable",
    ] as const) {
      renderPage(
        <Message
          code={`model.${key}`}
          detail={{ scope: "member", constraint: "tokens", resetAt: "2027-01-01T00:00:00Z" }}
        />,
        { locale },
      );
      const result = screen.getByText(copy.model[key], { exact: false });
      expect(result.textContent).toContain(copy.budgetContext.member);
      expect(result.textContent).toContain(copy.budgetContext.tokens);
      expect(result.textContent).toContain("2027-01-01");
      cleanup();
    }
    renderPage(
      <Message
        code="model.budget_exceeded"
        detail={{ scope: "unexpected", constraint: {}, resetAt: "invalid" }}
      />,
      { locale },
    );
    expect(screen.getByText(copy.model.budget_exceeded)).toBeTruthy();
  },
);
