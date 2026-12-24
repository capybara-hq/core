import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// The release workflow's safety properties (P-16, C1). Breaking any of these could publish unreviewed
// versions, publish from a PR, or hand publish rights to the job that runs `changeset version`.
const file = fileURLToPath(new URL("../../../.github/workflows/release.yml", import.meta.url));
const text = readFileSync(file, "utf8");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  outputs?: Record<string, string>;
  if?: string;
  "runs-on"?: string;
  strategy?: { matrix?: Record<string, unknown> };
  needs?: unknown;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps: Step[];
}
const wf = parse(text) as {
  on: Record<string, unknown>;
  permissions: unknown;
  jobs: Record<string, Job>;
};
const jobText = (j: Job) => JSON.stringify(j);

describe("release.yml", () => {
  it("runs on push to main and manual dispatch only, never on pull requests", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push).toEqual({ branches: ["main"] });
    expect(wf.permissions).toEqual({});
  });

  it("has the version-pr and publish jobs, the three image jobs and the release tag", () => {
    expect(Object.keys(wf.jobs).sort()).toEqual([
      "images-build",
      "images-plan",
      "images-publish",
      "personal-manifest",
      "publish",
      "release-tag",
      "version-pr",
    ]);
  });

  describe("version-pr", () => {
    const job = wf.jobs["version-pr"] as Job;

    it("runs on push only and can write contents and PRs, nothing else", () => {
      expect(job.if).toContain("github.event_name == 'push'");
      expect(job.permissions).toEqual({ contents: "write", "pull-requests": "write" });
    });

    // ci.yml and isolation-load.yml skip drafts, so a Version Packages PR nobody is releasing yet
    // costs no runners. A person marks it ready to release (docs/deploy/release.md).
    it("turns the Version Packages PR back into a draft after every update", () => {
      const at = job.steps.findIndex((s) => s.uses?.startsWith("changesets/action@"));
      const cs = job.steps[at] as Step & { id?: string };
      expect(cs.id).toBe("changesets");
      const draft = job.steps[at + 1];
      expect(draft?.if).toBe("steps.changesets.outputs.pr-number != ''");
      expect(draft?.env?.PR).toBe("${{ steps.changesets.outputs.pr-number }}");
      expect(draft?.env?.GH_TOKEN).toBe("${{ secrets.RELEASE_PR_TOKEN || secrets.GITHUB_TOKEN }}");
      expect(draft?.run).toContain('gh pr ready --undo "$PR"');
    });

    it("runs changesets/action without a publish command and never touches npm", () => {
      const cs = job.steps.filter((s) => s.uses?.startsWith("changesets/action@"));
      expect(cs).toHaveLength(1);
      expect(cs[0]?.with?.["publish-script"]).toBeUndefined();
      expect(cs[0]?.with?.publish).toBeUndefined();
      expect(jobText(job)).not.toMatch(
        /NPM_TOKEN|NODE_AUTH_TOKEN|id-token|pnpm release|npm publish/,
      );
    });

    // @changesets/cli 3 in pre mode keeps consumed changesets in .changeset/pre/. changesets/action
    // v1 bundles the Changesets 2 reader, which takes every directory under .changeset/ for a
    // Changesets 1 changeset and fails on .changeset/pre/changes.md (ENOENT); v2 reads the v3 layout
    // (and refuses a CLI 2 project). v2 renamed the inputs and takes the token only as `github-token`.
    it("uses changesets/action v2, the line that reads @changesets/cli 3, pinned by commit", () => {
      const cs = job.steps.find((s) => s.uses?.startsWith("changesets/action@"));
      expect(cs?.uses).toBe("changesets/action@ae32849d5ba541f9ae29e40e22a623bc13562f51");
      expect(text).toContain("changesets/action@ae32849d5ba541f9ae29e40e22a623bc13562f51 # v2.1.2");
      const pkg = JSON.parse(
        readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
      ) as { devDependencies: Record<string, string> };
      expect(pkg.devDependencies["@changesets/cli"]).toMatch(/^\^3\./);
      // v1 input names fail the v2 action (throwOnRenamedInputs).
      for (const v1 of ["version", "publish", "commit", "title", "branch"]) {
        expect(cs?.with?.[v1]).toBeUndefined();
      }
      expect(cs?.with?.["pr-title"]).toBe("chore: version packages");
      expect(cs?.with?.["commit-message"]).toBe("chore: version packages");
    });

    it("versions with pnpm version-packages, which also syncs plugin versions, SDK_VERSION and its API report, the image tag, the bootstrap pins and the bootstrap preseed", () => {
      const cs = job.steps.find((s) => s.uses?.startsWith("changesets/action@"));
      expect(cs?.with?.["version-script"]).toBe("pnpm version-packages");
      const pkg = JSON.parse(
        readFileSync(fileURLToPath(new URL("../../../package.json", import.meta.url)), "utf8"),
      ) as { scripts: Record<string, string> };
      // Order matters: plugin.json / manifest versions first (the packer requires them equal to
      // package.json), then the bootstrap pins, whose packed bytes include those versions, then the
      // Compose quickstart's review preseed, computed from those pins (plan task 1.3f).
      expect(pkg.scripts["version-packages"]).toBe(
        "changeset version && pnpm sync:plugin-versions && pnpm sync:sdk-version && pnpm sync:image-tag && pnpm check:bootstrap --write && pnpm release:bootstrap-preseed --write",
      );
      // SDK_VERSION follows package.json (plugin-sdk's smoke test), then the API report that
      // records it is regenerated.
      expect(pkg.scripts["sync:sdk-version"]).toMatch(
        /tools\/checks\/src\/cli\/sync-sdk-version\.ts && pnpm gen:sdk-api$/,
      );
    });

    it("uses RELEASE_PR_TOKEN when set and logs a notice when it is not", () => {
      const cs = job.steps.find((s) => s.uses?.startsWith("changesets/action@"));
      // v2 pushes the version commit through the GitHub API with this input; a GITHUB_TOKEN env
      // that differs from it fails the action.
      expect(cs?.with?.["github-token"]).toBe(
        "${{ secrets.RELEASE_PR_TOKEN || secrets.GITHUB_TOKEN }}",
      );
      expect(cs?.env?.GITHUB_TOKEN).toBeUndefined();
      // Nothing pushes with git, so the checkout keeps no credentials for later steps
      // (`pnpm version-packages` runs repository scripts).
      const co = job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
      expect(co).toHaveLength(1);
      expect(co[0]?.with?.["persist-credentials"]).toBe(false);
      expect(co[0]?.with?.token).toBeUndefined();
      expect(cs?.with?.["push-with-git-cli"]).toBeUndefined();
      expect(job.steps.some((s) => s.run?.includes("::notice::RELEASE_PR_TOKEN is not set"))).toBe(
        true,
      );
    });
  });

  describe("publish", () => {
    const job = wf.jobs.publish as Job;

    it("only reads contents and gets id-token", () => {
      expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
    });

    it("shares nothing with version-pr: no needs, no artifact download, no changesets/action", () => {
      expect(job.needs).toBeUndefined();
      for (const s of job.steps) {
        expect(s.uses ?? "").not.toMatch(/^(changesets\/action|actions\/download-artifact)@/);
        expect(s.run ?? "").not.toMatch(/changeset version/);
      }
    });

    it("uses OIDC without a token fallback and always requests npm provenance", () => {
      expect(JSON.stringify(wf).match(/NPM_TOKEN|NODE_AUTH_TOKEN/g)).toBeNull();
      const step = job.steps.find((s) => s.name === "Publish to npm");
      expect(step?.run).toMatch(/^args=\(--provenance(?: |\))/m);
    });

    it("refuses a real manual publish from any ref but main before checkout", () => {
      const [guard] = job.steps;
      expect(guard?.name).toBe("Check the ref of a manual publish");
      expect(guard?.if).toBe(
        "github.event_name == 'workflow_dispatch' && !inputs.dry_run && github.ref != 'refs/heads/main'",
      );
      expect(guard?.run).toContain("exit 1");
    });

    it("checks out exactly github.sha without persisted credentials", () => {
      const co = job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
      expect(co).toHaveLength(1);
      expect(co[0]?.with?.ref).toBe("${{ github.sha }}");
      expect(co[0]?.with?.["persist-credentials"]).toBe(false);
    });

    it("builds every library, plugin-tools included, before publishing them", () => {
      const names = job.steps.map((s) => s.name);
      expect(names.indexOf("Build")).toBeGreaterThan(-1);
      expect(names.indexOf("Build")).toBeLessThan(names.indexOf("Publish to npm"));
      expect(job.steps.find((s) => s.name === "Build")?.run).toBe("pnpm build");
      // `pnpm build` is `tsc -b` of the root tsconfig.json: it must reach every published library.
      const refs = (
        JSON.parse(readFileSync(new URL("../../../tsconfig.json", import.meta.url), "utf8")) as {
          references: { path: string }[];
        }
      ).references.map((r) => r.path);
      expect(refs).toEqual(
        expect.arrayContaining([
          "packages/plugin-sdk",
          "packages/kernel",
          "packages/testing",
          "packages/plugin-tools",
        ]),
      );
    });

    it("checks bootstrap.json against npm and the marketplace (network mode) before publishing", () => {
      const names = job.steps.map((s) => s.name);
      const i = names.indexOf("Bootstrap manifest against npm and the marketplace");
      expect(i).toBeGreaterThan(-1);
      expect(i).toBeLessThan(names.indexOf("Publish to npm"));
      expect(job.steps[i]?.run).toBe("pnpm check:bootstrap --network");
      expect(job.steps[i]?.if).toBeUndefined();
    });

    it("publishes the libraries and model-fake only: every other plugin moves (A3b)", () => {
      const root = fileURLToPath(new URL("../../../package.json", import.meta.url));
      const scripts = (
        JSON.parse(readFileSync(root, "utf8")) as { scripts: Record<string, string> }
      ).scripts;
      expect(scripts.release).toMatch(/ release --root "\$OLDPWD" --plugins plugins\/model-fake$/);
      const run = job.steps.find((s) => s.run?.includes("pnpm release"));
      expect(run?.run).toMatch(/pnpm release "\$\{args\[@\]\}"/);
    });

    it("releases pushes with --auto (committed-tree guard, first release refused)", () => {
      const run = job.steps.find((s) => s.run?.includes("pnpm release"));
      expect(run?.run).toMatch(/if \[ "\$EVENT" = "push" \]; then\s+args\+=\(--auto\)/);
      // No comparison against the previous commit: a replaced (cancelled) run must not skip a release.
      expect(jobText(job)).not.toMatch(/github\.event\.before|if-bumped-since/);
    });
  });

  describe("images", () => {
    const plan = wf.jobs["images-plan"] as Job;
    const build = wf.jobs["images-build"] as Job;
    const publish = wf.jobs["images-publish"] as Job;
    const images = [plan, build, publish];

    it("follow a successful npm publish and run in order plan -> build -> publish", () => {
      expect(plan.needs).toBe("publish");
      expect(plan.if).toContain("github.repository == 'capybara-hq/core'");
      expect(build.needs).toBe("images-plan");
      expect(build.if).toBe("needs.images-plan.outputs.build == 'true'");
      expect(publish.needs).toEqual(["images-plan", "images-build"]);
      expect(publish.if).toBe("needs.images-plan.outputs.push == 'true'");
    });

    it("allow plan to read run history without npm, id-token or contents write", () => {
      expect(plan.permissions).toEqual({ actions: "read", contents: "read", packages: "read" });
      expect(build.permissions).toEqual({ contents: "read", packages: "write" });
      expect(publish.permissions).toEqual({ packages: "write" });
      for (const j of images) expect(jobText(j)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|id-token/);
    });

    it("check out exactly github.sha without persisted credentials", () => {
      for (const j of [plan, build]) {
        const co = j.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
        expect(co).toHaveLength(1);
        expect(co[0]?.with?.ref).toBe(`\${{ github.sha }}`);
        expect(co[0]?.with?.["persist-credentials"]).toBe(false);
      }
    });

    it("plan: auto on push (first release refused), dry-run or manual on dispatch", () => {
      const run = plan.steps.find((s) => s.run?.includes("pnpm release:images"))?.run ?? "";
      expect(run).toMatch(/"\$EVENT" = "push" \]; then\s+mode=auto/);
      expect(run).toMatch(/"\$DRY_RUN" = "true" \]; then\s+mode=dry-run/);
      expect(run).toMatch(/else\s+mode=manual/);
    });

    it("build: each image on a native runner per architecture, by digest, with attestations", () => {
      expect(build.strategy?.matrix).toEqual({
        target: `\${{ fromJSON(needs.images-plan.outputs.matrix) }}`,
        arch: ["amd64", "arm64"],
      });
      expect(build["runs-on"]).toBe(
        `\${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04' }}`,
      );
      const b = build.steps.find((s) => s.uses?.startsWith("docker/build-push-action@"));
      expect(b?.with).toMatchObject({
        platforms: `linux/\${{ matrix.arch }}`,
        target: `\${{ matrix.target.target }}`,
        provenance: "mode=max",
        sbom: true,
      });
      expect(String(b?.with?.outputs)).toContain("push-by-digest=true");
      expect(String(b?.with?.outputs)).toContain(`push=\${{ needs.images-plan.outputs.push }}`);
      expect(String(b?.with?.labels)).toContain(
        "org.opencontainers.image.source=https://github.com/capybara-hq/core",
      );
      expect(String(b?.with?.["cache-to"])).toMatch(/^type=gha,mode=max,/);
    });

    it("build: nothing runs before the build that could change the checked-out tree", () => {
      const i = build.steps.findIndex((s) => s.uses?.startsWith("docker/build-push-action@"));
      expect(i).toBeGreaterThan(0);
      for (const s of build.steps.slice(0, i)) {
        expect(s.run).toBeUndefined();
        expect(s.uses ?? "").toMatch(
          /^(actions\/checkout|docker\/setup-buildx-action|docker\/login-action)@/,
        );
      }
      expect(jobText(build)).not.toMatch(/pnpm|npm install|setup-node/);
    });

    it("build: a re-run replaces its digest artifact", () => {
      const up = build.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
      expect(up?.with?.overwrite).toBe(true);
    });

    it("publish: tags latest only when the plan says so, the version tag last", () => {
      const step = publish.steps.find((s) => s.run?.includes("imagetools create"));
      // Per image: a denied tag lookup drops latest for that image only.
      expect(step?.env?.LATEST).toBe(`\${{ matrix.target.latest }}`);
      const run = step?.run ?? "";
      expect(run).toMatch(/if \[ "\$LATEST" = "true" \]; then\s+tags\+=\(--tag "\$IMAGE:latest"\)/);
      expect(run.indexOf(':latest"')).toBeLessThan(run.indexOf('tags+=(--tag "$IMAGE:$VERSION")'));
      expect(run).toContain(
        "index:org.opencontainers.image.source=https://github.com/capybara-hq/core",
      );
    });
  });

  describe("release-tag", () => {
    const job = wf.jobs["release-tag"] as Job;
    const run = job.steps.find((s) => s.run?.includes("gh release create"));

    it("runs only after the images of this run were pushed and tagged", () => {
      expect(job.needs).toEqual(["images-plan", "personal-manifest"]);
      expect(job.if).toContain("needs.personal-manifest.result == 'success'");
    });

    it("can only write contents: no packages, npm token or id-token, nothing checked out", () => {
      expect(job.permissions).toEqual({ contents: "write" });
      expect(jobText(job)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|id-token|actions\/checkout/);
    });

    it("tags exactly github.sha v<version>, idempotently", () => {
      expect(run?.env).toMatchObject({
        SHA: `\${{ github.sha }}`,
        VERSION: `\${{ needs.images-plan.outputs.version }}`,
        LATEST: `\${{ needs.images-plan.outputs.latest }}`,
      });
      const r = run?.run ?? "";
      expect(r).toContain('tag="v$VERSION"');
      expect(r).toContain("git/matching-refs/tags/");
      expect(r).toContain("gh release upload");
      expect(r).toContain("cmp");
      expect(r).not.toContain("--clobber");
      expect(r).toContain('--target "$SHA"');
    });

    it("publishes the bootstrap review preseed of the tagged commit in the notes", () => {
      const r = run?.run ?? "";
      expect(r).toContain('gh api "repos/$REPO/contents/docker/bootstrap-preseed.json?ref=$SHA"');
      expect(r).toContain(".reviews.not_configured");
      expect(r).toContain(".reviews.available");
      expect(r).toMatch(/\$preseed\n\s*Changes:/);
    });

    it("marks prereleases and versions below latest like the image latest rule", () => {
      const r = run?.run ?? "";
      expect(r).toContain("*-*) args+=(--prerelease)");
      expect(r).toMatch(/if \[ "\$LATEST" != "true" \]; then\s+args\+=\(--latest=false\)/);
    });
  });

  it("pins every action to a commit SHA with a version comment", () => {
    const uses = text.split("\n").filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses)
      expect(l).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });
});

// The network half of check:bootstrap needs GitHub and npm: by diff on PRs (the plan's
// bootstrap-network output, true only when one of its inputs changed), always on main (planAll).
describe("ci.yml bootstrap network check", () => {
  const ci = parse(
    readFileSync(
      fileURLToPath(new URL("../../../.github/workflows/ci.yml", import.meta.url)),
      "utf8",
    ),
  ) as { jobs: Record<string, Job & { outputs?: Record<string, string> }> };

  it("runs in the ci job when the plan says so", () => {
    expect(ci.jobs.changes?.outputs?.["bootstrap-network"]).toBe(
      "${{ steps.plan.outputs.bootstrap-network }}",
    );
    const job = ci.jobs.ci as Job;
    expect(job.needs).toBe("changes");
    const step = job.steps.find((s) => s.run === "pnpm check:bootstrap --network");
    expect(step?.if).toBe("needs.changes.outputs.bootstrap-network == 'true'");
  });
});

// ci.yml's docker job builds the images on PRs: it must never reach a registry, and only pushes to
// main may write the shared layer cache (PR runs would evict it, or seed it from unreviewed code).
describe("ci.yml docker job", () => {
  const ciText = readFileSync(
    fileURLToPath(new URL("../../../.github/workflows/ci.yml", import.meta.url)),
    "utf8",
  );
  const ci = parse(ciText) as { permissions: unknown; jobs: Record<string, Job> };
  const docker = ci.jobs.docker as Job;
  const dockerTests = ci.jobs["docker-tests"] as Job;
  const builds = docker.steps.filter((s) => s.uses?.startsWith("docker/build-push-action@"));
  // The api and web images are built together in one shell step; worker and gateway stay actions.
  const buildStep = docker.steps.find((s) => s.name === "Build capybara-api and capybara-web");
  const buildRun = buildStep?.run ?? "";

  it("runs when the plan says so, feeds ci-ok and only reads contents", () => {
    expect(ci.permissions).toEqual({});
    for (const [name, job] of Object.entries({ docker, "docker-tests": dockerTests })) {
      expect(job.if, name).toBe("needs.changes.outputs.docker == 'true'");
      expect(job.permissions, name).toEqual({ contents: "read" });
      expect(ci.jobs["ci-ok"]?.needs, name).toContain(name);
    }
  });

  it("ci-ok judges the result of every job", () => {
    const step = (ci.jobs["ci-ok"] as Job).steps[0];
    const judged = Object.entries(step?.env ?? {});
    for (const name of Object.keys(ci.jobs).filter((n) => n !== "ci-ok")) {
      const variable = judged.find(([, v]) => String(v).includes(`needs.${name}.result`))?.[0];
      expect(ci.jobs["ci-ok"]?.needs, name).toContain(name);
      expect(step?.run, name).toMatch(new RegExp(`(\\[|for r in.*) "\\$${variable}"`));
    }
  });

  it("never logs in or pushes: every image is loaded into the local Docker", () => {
    expect(jobText(docker) + jobText(dockerTests)).not.toMatch(
      /login-action|docker login|docker push|push-by-digest/,
    );
    expect(builds).toHaveLength(2);
    for (const b of builds) {
      expect(b.with?.load).toBe(true);
      expect(b.with?.push).toBeUndefined();
      expect(b.with?.outputs).toBeUndefined();
      expect(b.with?.platforms).toBe("linux/amd64");
    }
    // The api and web images come from the shell step, loaded and never pushed.
    for (const image of ["capybara-api:test", "capybara-web:test"]) {
      expect(buildRun).toContain(image);
    }
    expect(buildRun).toContain("--load");
    expect(buildRun).toContain("--platform linux/amd64");
    expect(buildRun).not.toContain("--push");
    expect(buildRun).toContain("-f docker/kernel.Dockerfile");
    expect(buildRun).toContain("--build-arg ROLES=api");
    expect(buildRun).toContain("-f docker/web.Dockerfile");
  });

  it("writes the layer cache only on push", () => {
    expect(docker.env?.CACHE_TO).toBe(
      `\${{ github.event_name == 'push' && 'type=gha,mode=max' || '' }}`,
    );
    // The shell step adds --cache-to only when CACHE_TO is non-empty: one guarded line per image.
    const cacheToLines = buildRun.split("\n").filter((l) => l.includes("--cache-to"));
    expect(cacheToLines).toHaveLength(2);
    for (const l of cacheToLines) {
      expect(l).toMatch(/\[ -n "\$\{CACHE_TO:-\}" \] && /);
    }
    expect(buildRun).toContain(`--cache-to "$CACHE_TO,scope=kernel-amd64"`);
    expect(buildRun).toContain(`--cache-to "$CACHE_TO,scope=web-amd64"`);
    // The action builds only read the cache; if one ever writes it, the push-only expression stays.
    for (const b of builds) {
      expect(b.with?.["cache-from"]).toBeDefined();
      const to = b.with?.["cache-to"];
      if (to !== undefined) expect(String(to)).toMatch(/^\$\{\{ env\.CACHE_TO != '' && /);
      expect(to).toBeUndefined();
    }
  });

  it("pins its actions to commit SHAs", () => {
    for (const s of [...docker.steps, ...dockerTests.steps].filter((x) => x.uses !== undefined)) {
      // A local composite action lives in this repository; it calls no external action.
      if (s.uses?.startsWith("./.github/actions/")) continue;
      expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
    const lines = ciText.slice(ciText.indexOf("\n  docker:\n"), ciText.indexOf("\n  # Aggregate"));
    for (const l of lines.split("\n").filter((x) => /^\s*-?\s*uses:/.test(x))) {
      if (l.includes("uses: ./.github/actions/")) continue;
      expect(l).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });

  it("runs the compose smoke test against the loaded images", () => {
    const smoke = docker.steps.find((s) => s.run?.includes("docker/test/compose-smoke.sh"));
    expect(smoke?.run).toMatch(/^\s*SMOKE_ISOLATION_ENV="[^"]+" docker\/test\/compose-smoke\.sh$/m);
    expect(smoke?.env?.SKIP_BUILD).toBe("1");
  });

  it("docker-tests runs the launcher, personal storage and device transport tests", () => {
    const text = jobText(dockerTests);
    expect(text).toContain("sh docker/test/personal-smoke.sh");
    expect(text).toContain("personal-storage.container.test.ts");
    expect(text).toContain("device-docker-{tier,proxy,egress}.container.test.ts");
    expect(text).toContain("./.github/actions/isolated-engine");
  });
});

// While the first release is a release candidate (A3b amendment), changesets run in pre mode, so a
// changeset versions 0.1.0-rc.0 to 0.1.0-rc.1, never to 0.1.0. The promotion PR runs
// `changeset pre exit` (mode "exit"); `changeset version` then deletes pre.json and this case with it.
describe("changesets pre mode", () => {
  it("is on with the tag rc while the kernel is a prerelease", () => {
    const read = (rel: string) =>
      JSON.parse(readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), "utf8"));
    const kernel = read("packages/kernel/package.json") as { version: string };
    if (!kernel.version.includes("-")) return;
    // "exit": the promotion PR has run `changeset pre exit`; the next `changeset version` promotes.
    const pre = read(".changeset/pre.json") as { mode: string; tag: string };
    expect(pre.tag).toBe("rc");
    expect(["pre", "exit"]).toContain(pre.mode);
  });
});

it("signs the personal manifest only on main after publication of the architecture indexes", () => {
  const job = wf.jobs["personal-manifest"] as Job;
  expect(job.needs).toEqual(["images-plan", "images-publish"]);
  expect(job.permissions).toEqual({ contents: "read", packages: "read", "id-token": "write" });
  expect(job.if).toContain("github.ref == 'refs/heads/main'");
  expect(jobText(wf.jobs["images-plan"] as Job)).toContain(
    "pnpm --silent release:bootstrap-preseed | diff -u docker/bootstrap-preseed.json -",
  );
  expect(jobText(job)).toContain("cosign sign-blob");
  const verify = job.steps.find((s) => s.run?.includes("cosign verify-blob"))?.run;
  expect(verify).toContain("--certificate-github-workflow-sha");
  expect(verify).toContain("--certificate-github-workflow-repository capybara-hq/core");
  expect(verify).toContain("--certificate-github-workflow-ref refs/heads/main");
  expect(verify).not.toContain("--offline");
  expect(jobText(wf.jobs["release-tag"] as Job)).toContain("personal.sigstore.json");
});

it("recovers only on reruns with same-run index evidence and checks existing signatures", () => {
  const publish = jobText(wf.jobs["images-publish"] as Job);
  expect(publish).toContain("--metadata-file");
  expect(publish).toContain("published-index-");
  const manifest = wf.jobs["personal-manifest"] as Job;
  const plan = wf.jobs["images-plan"] as Job;
  const history = plan.steps.find((s) => s.id === "history");
  expect(history?.if).toContain("github.run_attempt > 1");
  expect(history?.if).toContain("all_tagged");
  expect(plan.steps.find((s) => s.run?.includes("release:bootstrap-preseed"))?.if).toContain(
    "steps.history.outputs.recover == 'true'",
  );
  expect(plan.outputs?.recover).toBe(`\${{ steps.history.outputs.recover }}`);
  expect(wf.jobs["images-publish"]?.name).toBe(`images-publish (\${{ matrix.target.image }})`);
  expect(manifest.if).toContain("needs.images-plan.outputs.recover == 'true'");
  expect(jobText(manifest)).toContain("published-index-*");
  expect(jobText(manifest)).toContain("gh release download");
});

// Execute the workflow's decision with synthetic paginated job history and no credentials.
describe("all-tagged main reruns", () => {
  function recovery(previous: unknown[]) {
    const step = wf.jobs["images-plan"]?.steps.find((s) => s.id === "history");
    expect(step?.run).toContain("filter=all");
    expect(step?.run).toContain("--paginate");
    const pages = [{ jobs: [{ name: "images-plan", conclusion: null }] }, { jobs: previous }];
    return execFileSync(
      "bash",
      [
        "-c",
        `
      gh() {
        [ "$*" = "api --paginate --slurp repos/capybara-hq/core/actions/runs/42/jobs?filter=all&per_page=100" ] || return 1
        printf '%s' "$PAGES"
      }
      GITHUB_OUTPUT=$(mktemp)
      trap 'rm "$GITHUB_OUTPUT"' EXIT
      ${step?.run}
      cat "$GITHUB_OUTPUT"
    `,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          PAGES: JSON.stringify(pages),
          GITHUB_RUN_ID: "42",
          GITHUB_REPOSITORY: "capybara-hq/core",
        },
      },
    ).trim();
  }

  it("skips ordinary reruns that never published images", () => {
    expect(
      recovery([
        { name: "images-publish", conclusion: "skipped" },
        { name: "images-publish (capybara-api)", conclusion: "skipped" },
      ]),
    ).toBe("recover=false");
  });

  it("requires the index checks even when all artifacts from a prior publication are gone", () => {
    for (const conclusion of ["success", "failure", "cancelled"]) {
      expect(recovery([{ name: "images-publish (capybara-api)", conclusion }])).toBe(
        "recover=true",
      );
    }
    expect(jobText(wf.jobs["personal-manifest"] as Job)).toContain("published-index-*");
  });
});
