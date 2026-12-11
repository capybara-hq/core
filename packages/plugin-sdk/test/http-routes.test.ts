import { describe, expect, it } from "vitest";
import {
  type HttpPermission,
  httpRouteProblems,
  isPrivilegedRequestHeader,
  pathProblems,
  routeKey,
  validatePermissions,
} from "../src/index.js";

const route = (over: Partial<HttpPermission> = {}): HttpPermission => ({
  method: "GET",
  path: "/items",
  access: "public",
  ...over,
});

describe("declared route patterns (plan task 3.2a)", () => {
  it("accepts static segments, whole-segment parameters, a final wildcard and a trailing slash", () => {
    for (const path of [
      "/count",
      "/ui/board.js",
      "/items/:id",
      "/ui/assets/:file",
      "/files/*",
      "/a/",
    ]) {
      expect(pathProblems(path), path).toEqual([]);
    }
  });

  it("refuses escapes, mixed or misplaced parameters and wildcards, and odd characters", () => {
    for (const path of [
      "/a/../b",
      "/a/./b",
      "//a",
      "/a%2fb",
      "/a\\b",
      "/x-:id",
      "/:id.json",
      "/a/*/b",
      "/a*",
      "/é",
      "/a b",
      `/${"a".repeat(300)}`,
      "items",
    ]) {
      expect(pathProblems(path).length, path).toBeGreaterThan(0);
    }
  });

  it("refuses ambiguous patterns: the same shape under other parameter names, or a parameter beside a wildcard", () => {
    expect(
      httpRouteProblems([route({ path: "/a/:x" }), route({ path: "/a/:y" })]).join(" "),
    ).toMatch(/ambiguous/);
    expect(
      httpRouteProblems([route({ path: "/a/:x" }), route({ path: "/a/*" })]).join(" "),
    ).toMatch(/ambiguous/);
    // another method or a static segment is not ambiguous
    expect(
      httpRouteProblems([
        route({ path: "/a/:x" }),
        route({ method: "POST", path: "/a/:y" }),
        route({ path: "/a/new" }),
      ]),
    ).toEqual([]);
  });

  it("refuses privileged request headers, limits above the ceilings and unknown fields", () => {
    for (const header of ["cookie", "authorization", "host", "x-forwarded-for", "x-capybara-org"]) {
      expect(isPrivilegedRequestHeader(header), header).toBe(true);
      expect(httpRouteProblems([route({ headers: [header] })]).join(" ")).toMatch(/privileged/);
    }
    expect(httpRouteProblems([route({ headers: ["x-hub-signature-256"] })])).toEqual([]);
    expect(
      httpRouteProblems([route({ limits: { requestBytes: 2 * 1024 * 1024 } })]).join(" "),
    ).toMatch(/requestBytes/);
    expect(httpRouteProblems([route({ limits: { responseBytes: 1024 } })])).toEqual([]);
    expect(
      httpRouteProblems([{ ...route(), upgrade: "websocket" } as unknown as HttpPermission]).join(
        " ",
      ),
    ).toMatch(/unknown field "upgrade"/);
  });

  it("checks schema parts and body modes", () => {
    expect(httpRouteProblems([route({ schema: { body: { type: "object" } } })]).join(" ")).toMatch(
      /GET and takes no body schema/,
    );
    expect(
      httpRouteProblems([
        route({ method: "POST", body: "raw", schema: { body: { type: "object" } } }),
      ]).join(" "),
    ).toMatch(/raw body/);
    expect(
      httpRouteProblems([
        route({
          method: "POST",
          path: "/cards/:id",
          schema: { params: { type: "object" }, body: { type: "object" } },
          response: "unary",
        }),
      ]),
    ).toEqual([]);
  });

  it("is part of validatePermissions, and the handler ID is METHOD path", () => {
    expect(routeKey(route({ method: "POST", path: "/inc" }))).toBe("POST /inc");
    expect(validatePermissions("x", { http: [route({ path: "/a/../b" })] }).join(" ")).toMatch(
      /\. or \.\. segments/,
    );
    expect(validatePermissions("x", { http: [route()] })).toEqual([]);
  });
});
