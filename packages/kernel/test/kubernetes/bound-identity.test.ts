import { describe, expect, it } from "vitest";
import { boundPodIdentity } from "../../src/kubernetes/bound-identity.js";
import type { TokenReviewStatus } from "../../src/kubernetes/types.js";

const POD_NAME = "authentication.kubernetes.io/pod-name";
const POD_UID = "authentication.kubernetes.io/pod-uid";
const expected = {
  namespace: "capybara-sandboxes",
  serviceAccount: "capybara-sandbox",
  audience: "capybara-sandbox",
};

const good = (): TokenReviewStatus => ({
  authenticated: true,
  user: {
    username: "system:serviceaccount:capybara-sandboxes:capybara-sandbox",
    uid: "sa-uid",
    groups: ["system:serviceaccounts"],
    extra: { [POD_NAME]: ["capybara-ext-1"], [POD_UID]: ["pod-uid-1"] },
  },
  audiences: ["capybara-sandbox"],
});

describe("boundPodIdentity", () => {
  it("returns the bound pod of a valid review", () => {
    expect(boundPodIdentity(good(), expected)).toEqual({
      namespace: "capybara-sandboxes",
      serviceAccount: "capybara-sandbox",
      podName: "capybara-ext-1",
      podUid: "pod-uid-1",
    });
  });

  const refusals: Array<[string, (s: TokenReviewStatus) => TokenReviewStatus]> = [
    ["unauthenticated", (s) => ({ ...s, authenticated: false })],
    ["no user", ({ user: _user, ...s }) => s],
    [
      "a wrong service account",
      (s) => ({
        ...s,
        user: { ...s.user, username: "system:serviceaccount:capybara-sandboxes:default" },
      }),
    ],
    [
      "a wrong namespace",
      (s) => ({
        ...s,
        user: { ...s.user, username: "system:serviceaccount:kube-system:capybara-sandbox" },
      }),
    ],
    [
      "a username with a suffix",
      (s) => ({
        ...s,
        user: {
          ...s.user,
          username: "system:serviceaccount:capybara-sandboxes:capybara-sandbox:x",
        },
      }),
    ],
    ["a missing audience", ({ audiences: _a, ...s }) => s],
    ["a foreign audience", (s) => ({ ...s, audiences: ["https://kubernetes.default.svc"] })],
    ["missing extras", (s) => ({ ...s, user: { username: s.user?.username as string } })],
    [
      "a missing pod uid",
      (s) => ({ ...s, user: { ...s.user, extra: { [POD_NAME]: ["capybara-ext-1"] } } }),
    ],
    [
      "two pod names",
      (s) => ({
        ...s,
        user: { ...s.user, extra: { [POD_NAME]: ["a", "b"], [POD_UID]: ["pod-uid-1"] } },
      }),
    ],
    [
      "two pod uids",
      (s) => ({
        ...s,
        user: { ...s.user, extra: { [POD_NAME]: ["capybara-ext-1"], [POD_UID]: ["u1", "u2"] } },
      }),
    ],
    [
      "an empty pod name",
      (s) => ({ ...s, user: { ...s.user, extra: { [POD_NAME]: [""], [POD_UID]: ["pod-uid-1"] } } }),
    ],
    [
      "no pod name values",
      (s) => ({ ...s, user: { ...s.user, extra: { [POD_NAME]: [], [POD_UID]: ["pod-uid-1"] } } }),
    ],
  ];
  it.each(refusals)("refuses %s", (_name, change) => {
    expect(boundPodIdentity(change(good()), expected)).toBeNull();
  });
});
