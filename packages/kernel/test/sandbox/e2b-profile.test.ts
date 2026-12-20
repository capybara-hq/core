import { expect, it } from "vitest";
import {
  e2bProfile,
  e2bProfileDigest,
  e2bRequestDigest,
} from "../../src/sandbox/provider-transports/e2b-profile.js";

// The create profile and the request digest (#2312 PR 4, spec §5.1, N6): golden values, so a
// change to either canonical form is a reviewed change, never an accident.

const config = { template: "capybara-v2", timeoutSeconds: 3600 };

it("builds the profile from the alias reply and refuses a public or malformed one", () => {
  expect(e2bProfile(config, { templateID: "tpl7", public: false })).toEqual({
    alias: "capybara-v2",
    templateID: "tpl7",
    timeout: 3600,
  });
  for (const reply of [
    { templateID: "tpl7", public: true },
    { templateID: "tpl7" },
    { templateID: "", public: false },
    { templateID: "../x", public: false },
    null,
  ])
    expect(e2bProfile(config, reply)).toBeUndefined();
  for (const bad of [
    { ...config, template: "Bad Alias" },
    { ...config, timeoutSeconds: 59 },
    { ...config, timeoutSeconds: 86_401 },
    { ...config, timeoutSeconds: 60.5 },
  ])
    expect(e2bProfile(bad, { templateID: "tpl7", public: false })).toBeUndefined();
});

it("digests the profile canonically", () => {
  const profile = { alias: "capybara-v2", templateID: "tpl7", timeout: 3600 };
  const digest = e2bProfileDigest(profile);
  expect(digest).toBe("3287e3de685e923e2f3e933bbb3fca3a9102e58ddaa91ab3ee3f34be3450ab23");
  // Key order never matters; every field does.
  expect(e2bProfileDigest({ timeout: 3600, templateID: "tpl7", alias: "capybara-v2" })).toBe(
    digest,
  );
  expect(e2bProfileDigest({ ...profile, timeout: 3601 })).not.toBe(digest);
  expect(e2bProfileDigest({ ...profile, templateID: "tpl8" })).not.toBe(digest);
  expect(e2bProfileDigest({ ...profile, alias: "other" })).not.toBe(digest);
});

it("digests the echoed request fields canonically", () => {
  const fields = {
    templateID: "tpl7",
    domain: "e2b.example.com",
    sandboxMarker: "m-67f914a5f36401d316c7e71c9851a5b8",
    deploymentMarker: "d-e83539f49c6d8cf805d8e4679fd13396",
  };
  const digest = e2bRequestDigest(fields);
  expect(digest.toString("hex")).toBe(
    "3b90ef72b3367a47642ce3d271874d7ac1d2926249e18a9af1e0b28ba94684fb",
  );
  for (const key of Object.keys(fields) as (keyof typeof fields)[])
    expect(e2bRequestDigest({ ...fields, [key]: `${fields[key]}x` }).equals(digest)).toBe(false);
});
