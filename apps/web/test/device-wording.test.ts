import { describe, expect, it } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";

// Device model simplification (#1556, spec 6.8): a device is named with its provider, never
// classified as "local" or "cloud".

type Tree = { [key: string]: Tree | string };

const EN = /\blocal\b|\bcloud\b(?!-metadata)/i;
const ZH = /本地|云端|本机/;

/** Every leaf whose key path is in a device scope. */
function deviceLeaves(tree: Tree, path: string[] = []): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  for (const [key, value] of Object.entries(tree)) {
    const next = [...path, key];
    if (typeof value === "string") {
      const full = next.join(".");
      const inScope =
        next.some((segment) => /^devices?($|[A-Z])/.test(segment)) ||
        next.some((segment) => /loopback/i.test(segment)) ||
        next.some((segment) => segment === "outsideSandbox") ||
        full.startsWith("errors.sandbox.") ||
        full.startsWith("errors.org.sandbox_egress_not_allowed.") ||
        full === "chat.deviceOffline";
      if (inScope) out.push({ path: full, text: value });
    } else {
      out.push(...deviceLeaves(value, next));
    }
  }
  return out;
}

describe("device strings", () => {
  it("scans the known device keys, so it cannot pass by scanning nothing", () => {
    for (const tree of [en, zh]) {
      const paths = deviceLeaves(tree as unknown as Tree).map((l) => l.path);
      for (const known of [
        "errors.device.files_lost",
        "chat.deviceOffline",
        "errors.sandbox.open_network_refused",
        "errors.org.sandbox_egress_not_allowed.default",
        "errors.approval.loopback_unavailable",
        "approval.network.loopbackTitle",
        "extensions.review.loopbackItem",
        "orgSettings.outsideSandbox.description",
        "admin.settings.outsideSandbox.description",
        "catalog.admin.permissionReview.family.permissions_deviceaccess_loopbackports",
      ]) {
        expect(paths).toContain(known);
      }
    }
  });

  it.each([
    ["en", en],
    ["zh", zh],
  ] as const)("%s file recovery never asks owners to replace their sign-in", (_, messages) => {
    const { files_lost, files_on_device } = messages.errors.device;
    for (const text of [files_lost, files_on_device, messages.devices.detail.filesLostNoReset]) {
      expect(text).not.toMatch(/capybara-device (?:logout|login)|sign out|log out|注销|退出登录/i);
    }
    expect(files_lost).toContain(messages.devices.detail.resetFiles);
    expect(files_lost).toMatch(/empty workspace|空工作区/);
  });

  it('no "local"/"cloud" wording in device strings', () => {
    const found = [
      ...deviceLeaves(en as unknown as Tree)
        .filter((l) => EN.test(l.text))
        .map((l) => `en ${l.path}`),
      ...deviceLeaves(zh as unknown as Tree)
        .filter((l) => ZH.test(l.text))
        .map((l) => `zh ${l.path}`),
    ];
    expect(found).toEqual([]);
  });
});
