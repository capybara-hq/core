import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ApiClientError } from "../src/lib/api";
import { useErrorMessage } from "../src/lib/use-error-message";
import { renderPage } from "./support/render";

function Failure({ reason }: { reason: string }) {
  const error = new ApiClientError(409, "extension.cutover_blocked", "raw", [], [{ reason }]);
  return <p>{useErrorMessage()(error)}</p>;
}

afterEach(cleanup);
it.each(["zh", "en"] as const)("explains how to unblock an isolated upgrade (%s)", (locale) => {
  for (const [reason, text] of Object.entries({
    warm_capacity: "servingLanes",
    unknown: locale === "zh" ? "检查平台日志" : "Check the platform logs",
    failing: locale === "zh" ? "隔离检查" : "isolation check",
    not_configured: locale === "zh" ? "配置隔离" : "Configure isolation",
    unknown_protocol: locale === "zh" ? "升级所有副本" : "Upgrade all replicas",
  })) {
    renderPage(<Failure reason={reason} />, { locale });
    expect(screen.getByText(text, { exact: false })).toBeTruthy();
    cleanup();
  }
});
