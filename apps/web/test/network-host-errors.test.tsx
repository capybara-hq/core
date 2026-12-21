import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ApiClientError } from "../src/lib/api";
import { useErrorMessage } from "../src/lib/use-error-message";
import { renderPage } from "./support/render";

function Failure() {
  const error = new ApiClientError(
    400,
    "validation_failed",
    "raw",
    [],
    [{ publicSuffixWildcard: "*.github.io" }],
  );
  return <p>{useErrorMessage()(error)}</p>;
}

afterEach(cleanup);
it.each(["zh", "en"] as const)(
  "names the public suffix and suggests a narrower domain (%s)",
  (locale) => {
    renderPage(<Failure />, { locale });
    expect(screen.getByText(/\*\.github\.io/).textContent).toContain(
      locale === "zh" ? "更具体" : "narrower domain",
    );
  },
);
