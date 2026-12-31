import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import {
  type DeclaredGroup,
  declaredOfRelease,
  declaredOfView,
  PackagePermissions,
  PlatformPackagePermissions,
  realmsOfDisclosure,
  realmsOfEntry,
  revisionGrants,
} from "../src/components/plugins/PackagePermissions";
import type { PermissionInventoryEntry } from "../src/lib/admin-permission-inventory";
import type { CatalogItemVersion } from "../src/lib/catalog";
import { renderPage } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

afterEach(() => cleanup());

const P = en.packagePermissions;
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

const DECLARED: DeclaredGroup[] = [
  { category: "provides", items: ["thing@1"], sensitive: false },
  { category: "network", items: ["api.acme.example"], sensitive: false },
  { category: "client", items: ["client/index.js"], sensitive: true },
];

const EXECUTION: PermissionInventoryEntry["placements"][number] = {
  replicaId: "web-1",
  version: "1.1.0",
  host: "available",
  placement: "isolated",
  uncovered: {},
  hostReasonRetired: false,
};

const entry = (over: Partial<PermissionInventoryEntry> = {}): PermissionInventoryEntry => ({
  plugin: "acme-thing",
  revision: { version: "1.1.0", sha512: "a".repeat(128) },
  source: "catalog",
  catalogItemId: "item-acme",
  required: false,
  status: "granted",
  decision: {
    status: "granted",
    wouldServe: true,
    missingPurposes: [],
  },
  grant: null,
  approved: null,
  candidate: null,
  placements: [EXECUTION],
  ...over,
});

describe("the package's permission parts (plugin package and extension spec §4)", () => {
  it("reads a version's declarations from its manifest; none without an extension", () => {
    const release = {
      version: "1.1.0",
      manifest: {
        name: "acme",
        version: "1.1.0",
        extension: {
          manifest: {
            name: "acme-thing",
            version: "1.1.0",
            provides: ["thing@1"],
            requires: [],
            optional: [],
            permissions: { network: ["api.acme.example"] },
          },
        },
      },
    } as unknown as CatalogItemVersion;
    expect(declaredOfRelease(release)).toEqual([
      { category: "provides", items: ["thing@1"], sensitive: false },
      { category: "network", items: ["api.acme.example"], sensitive: false },
    ]);
    expect(
      declaredOfRelease({ version: "1.0.0", manifest: { name: "x" } } as CatalogItemVersion),
    ).toBeNull();
    expect(
      declaredOfView([{ category: "secrets", sensitive: false, items: ["secrets"], entries: [] }]),
    ).toEqual([{ category: "secrets", items: ["secrets"], sensitive: false }]);
  });

  it("where it runs: the server's placement across the replicas, then the client code's realm", () => {
    expect(realmsOfEntry(entry(), DECLARED)).toEqual([
      { realm: "server", mode: "isolated" },
      { realm: "browser", mode: "declared" },
    ]);
    const inProcess = entry({
      placements: [{ ...EXECUTION, placement: "in_process" }],
    });
    expect(realmsOfEntry(inProcess, [])).toEqual([{ realm: "server", mode: "full-access" }]);
    const unavailable = entry({
      placements: [EXECUTION, { ...EXECUTION, replicaId: "web-2", placement: "unavailable" }],
    });
    expect(realmsOfEntry(unavailable, [])[0]).toEqual({ realm: "server", mode: "unavailable" });
    // the org: the realms the platform approved with full access
    expect(
      realmsOfDisclosure(
        {
          approvedRevision: { version: "1.1.0" },
          realms: ["browser"],
          reasons: ["client_code"],
          approverAuthority: "super_admin",
          approvedAt: "2026-12-01T08:00:00.000Z",
        },
        DECLARED,
      ),
    ).toEqual([
      { realm: "server", mode: "isolated" },
      { realm: "browser", mode: "full-access" },
    ]);
  });

  it("each revision's grant: the approved one keeps running while the next waits for its confirm", () => {
    expect(revisionGrants(entry())).toEqual([
      { version: "1.1.0", state: "approved", running: true },
    ]);
    const waiting = entry({
      status: "awaiting_acknowledgement",
      decision: { ...entry().decision, wouldServe: false },
      approved: { version: "1.0.0", sha512: "b".repeat(128), generation: 1 },
      candidate: { version: "1.1.0", sha512: "a".repeat(128) },
    });
    expect(revisionGrants(waiting)).toEqual([
      { version: "1.0.0", state: "approved", running: true },
      {
        version: "1.1.0",
        state: "pending",
        running: false,
        confirmHref: "/admin/plugins/extensions/acme-thing/permissions",
      },
    ]);
    expect(revisionGrants(entry({ status: "partially_revoked" }))[0]?.state).toBe(
      "partiallyRevoked",
    );
    // a host that cannot isolate it: still waiting, but no confirm page to send anyone to
    const noHost = entry({
      placements: [EXECUTION, { ...EXECUTION, replicaId: "web-2", placement: "unavailable" }],
    });
    expect(revisionGrants(noHost)).toEqual([
      { version: "1.1.0", state: "pending", running: false },
    ]);
    expect(revisionGrants(undefined)).toEqual([]);
  });

  it("the platform: where it runs, the sensitive groups open, the rest folded, each revision's grant", async () => {
    renderPage(
      <PackagePermissions
        audience="platform"
        version="1.1.0"
        declared={DECLARED}
        realms={[
          { realm: "server", mode: "isolated" },
          { realm: "browser", mode: "declared" },
        ]}
        revisions={[
          { version: "1.0.0", state: "approved", running: true },
          {
            version: "1.1.0",
            state: "pending",
            running: false,
            confirmHref: "/admin/plugins/extensions/acme-thing/permissions",
          },
        ]}
      />,
    );
    const realms = screen.getByRole("region", { name: P.realms.title });
    expect(within(realms).getByText(P.realms.mode.isolated)).toBeTruthy();
    const browser = within(realms).getByText(P.realms.realm.browser);
    expect(browser.closest('[data-part="key-value"]')?.getAttribute("data-wrap")).toBe("true");
    const declared = screen.getByRole("region", { name: P.declared.title });
    expect(`${realms.textContent}${declared.textContent}`.match(/v1\.1\.0/g)).toHaveLength(1);
    // the client code is sensitive: open; provides and network fold under one count
    expect(within(declared).getByText("client/index.js")).toBeTruthy();
    expect(within(declared).queryByText("api.acme.example")).toBeNull();
    const quiet = within(declared).getByRole("button", { name: /2 other permissions/ });
    await userEvent.setup().click(quiet);
    for (const item of ["client/index.js", "api.acme.example"]) {
      const value = within(declared).getByText(item);
      expect(value.closest('[data-part="key-value"]')?.getAttribute("data-wrap")).toBe("true");
    }
    const grants = screen.getByRole("region", { name: P.grants.title });
    expect(within(grants).getByText(P.grants.running)).toBeTruthy();
    expect(within(grants).getByRole("link", { name: P.grants.confirm }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/acme-thing/permissions",
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("the org reads the declarations and the platform's approval, never a confirm action (zh)", () => {
    renderPage(
      <PackagePermissions
        audience="org"
        version="1.1.0"
        declared={DECLARED}
        realms={[{ realm: "server", mode: "isolated" }]}
        revisions={[{ version: "1.1.0", state: "pending", running: false, confirmHref: "/x" }]}
        approvedVersion="1.0.0"
      />,
      { locale: "zh" },
    );
    const Z = zh.packagePermissions;
    expect(screen.getByRole("region", { name: Z.declared.title })).toBeTruthy();
    expect(screen.getAllByText(/v1\.1\.0/)).toHaveLength(1);
    expect(screen.getByText(fill(Z.grants.orgApproved, { version: "v1.0.0" }))).toBeTruthy();
    expect(screen.queryByRole("link", { name: Z.grants.confirm })).toBeNull();
  });

  it("the platform without a version it runs says so instead of an empty tab", () => {
    renderPage(<PlatformPackagePermissions release={undefined} />);
    expect(screen.getByText(P.declared.noVersion)).toBeTruthy();
  });

  it("a package without an extension says it declares nothing", () => {
    renderPage(
      <PackagePermissions audience="platform" version="1.0.0" declared={null} realms={[]} />,
    );
    expect(screen.getByText(P.declared.noExtension)).toBeTruthy();
    expect(screen.queryByRole("region", { name: P.realms.title })).toBeNull();
  });
});
