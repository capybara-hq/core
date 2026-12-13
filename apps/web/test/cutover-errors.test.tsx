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
    timeout: locale === "zh" ? "预热超时" : "timed out before",
    freeze_budget: locale === "zh" ? "冻结超时" : "freeze expired",
    epoch_changed: locale === "zh" ? "授权周期发生变化" : "grant epoch changed",
    recheck_failed: locale === "zh" ? "授权复核" : "recheck authorization",
    epoch_unavailable: locale === "zh" ? "无法确认授权周期" : "confirm the grant epoch",
    authority: locale === "zh" ? "预热授权" : "authorized to warm",
    participant: locale === "zh" ? "副本未能完成" : "replica could not complete",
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
