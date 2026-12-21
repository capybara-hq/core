# syntax=docker/dockerfile:1
#
# Backend image: one Dockerfile for capybara-api, capybara-worker and capybara-gateway. They differ
# only in the default roles, chosen at build time with ROLES (comma-separated, or a JSON array):
#
#   docker build -f docker/kernel.Dockerfile --build-arg ROLES=api     -t capybara-api .
#   docker build -f docker/kernel.Dockerfile --build-arg ROLES=worker  -t capybara-worker .
#   docker build -f docker/kernel.Dockerfile --build-arg ROLES=gateway -t capybara-gateway .
#
# The image holds only the `tsc -b` output of the CLI, the kernel and the plugin SDK, the kernel SQL
# migrations and production dependencies. No TypeScript sources, no tsx loader, no npm / corepack /
# yarn. It carries no plugin packages: the bootstrap step (`capybara bootstrap`, compose init, or
# `capybara start` when it finds the step not done) downloads the plugins
# packages/kernel/bootstrap.json pins from packages.npmRegistry (CAPYBARA_PACKAGES__NPM_REGISTRY,
# default the public registry; a mirror must serve the same tarballs), checked against the pinned
# sha512, once per manifest. Offline: mount a directory holding the pinned tgz files (any names,
# e.g. `npm pack <package>@<version>`) at /app/bootstrap (CAPYBARA_BOOTSTRAP__DIR), or point
# CAPYBARA_PACKAGES__NPM_REGISTRY at an internal mirror. Behind a proxy, set
# CAPYBARA_NET__HTTPS_PROXY (net.httpsProxy); HTTPS_PROXY / NODE_USE_ENV_PROXY are not read.
#
# Running it (compose / K8s): run with an init process (compose `init: true`) so signals reach node
# and zombies are reaped, and allow a stop grace period longer than the kernel's drain
# (compose `stop_grace_period: 40s`; extensionHost.drainSeconds defaults to 30).

# Pinned to an exact Node version plus the multi-arch index digest, so builds are reproducible
# across platforms. To bump: pick the new tag, then
#   docker buildx imagetools inspect node:<version>-bookworm-slim
# and copy the top-level "Digest" (the index digest, not a per-platform manifest).
# On Node upgrades, rerun the over-limit multipart real-lane test via isolation-load with channel_evidence=true.
ARG NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

# ---- build: install the workspace, compile, then deploy the CLI with production deps only ----
# Runs on the target platform, not $BUILDPLATFORM: pnpm installs platform-specific optional
# dependencies (native prebuilds) for the platform it runs on, and the deploy output ships them.
FROM ${NODE_IMAGE} AS sources
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
WORKDIR /src

# pnpm at the version pinned by the root package.json "packageManager" field.
COPY package.json ./
RUN npm install -g "pnpm@$(node -p 'require("./package.json").packageManager.split("@")[1]')"

# Fetch dependencies from the lockfile alone so this layer survives source edits. The store cache
# is locked so concurrent (multi-platform) builds don't write it at the same time.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm-workspace.yaml's patchedDependencies: fetch needs the patch files
COPY patches ./patches
RUN --mount=type=cache,id=capybara-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm config set store-dir /pnpm/store && pnpm fetch

COPY . .

FROM sources AS build
RUN --mount=type=cache,id=capybara-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm config set store-dir /pnpm/store \
    && pnpm install --frozen-lockfile --offline \
    # The kernel first: kernel, testing and plugin-tools form a workspace dependency cycle, so pnpm
    # builds testing and plugin-tools in parallel and each one's `tsc -b` would rebuild the kernel
    # into the same dist/ (a half-written index.d.ts fails the other build).
    && pnpm --filter @capybara-hq/kernel build \
    && pnpm -r --filter "@capybara-hq/capybara..." build \
    # pnpm 10 deploys only with injectWorkspacePackages unless --legacy is given; turning injection
    # on for the whole workspace would change local dev installs, so the image uses --legacy. It
    # copies each workspace dependency's packed contents ("files": dist, src/migrations, ...).
    && pnpm --filter @capybara-hq/capybara deploy --prod --legacy /out \
    # The offline bootstrap directory, empty: a deployment without npm access mounts its packages here
    && mkdir -p /out/bootstrap \
    # Source maps point at sources the image doesn't ship; the empty .tmp is a pnpm leftover.
    && find /out -name "*.map" -type f -delete \
    && rm -rf /out/node_modules/.tmp \
    # Fail the build if any TypeScript source slipped in (emitted .d.ts files are fine).
    && test ! -e /out/src \
    && ! find /out -name "*.ts" ! -name "*.d.ts" -path "*capybara-hq*" | grep . \
    && ! find /out/node_modules -path "*/node_modules/tsx" | grep .

# ---- shared Node runtime ----
FROM ${NODE_IMAGE} AS runtime-node

# Only node is needed at runtime: drop npm, corepack, yarn and the C headers.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
       /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /usr/local/include

# ---- isolated extension runtime, built separately with --target extension-runtime ----
FROM build AS extension-dependencies
RUN --mount=type=cache,id=capybara-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm --filter @capybara-hq/kernel deploy --prod --legacy /extension-out \
    && find /extension-out -name "*.map" -type f -delete \
    && rm -rf /extension-out/node_modules/.tmp

FROM runtime-node AS extension-runtime
COPY --from=extension-dependencies /extension-out /app
COPY docker/extension-sandbox-entry.mjs /app/sandbox-entry.mjs
# The gVisor profiles re-exec through util-linux prlimit and probe the Sentry with dmesg.
RUN test -x /usr/bin/prlimit && test -x /usr/bin/dmesg \
    && mkdir -p /app/extension /run/extension-postgres
USER 10001:10001
WORKDIR /app/extension
ENTRYPOINT ["/usr/local/bin/node", "/app/sandbox-entry.mjs"]

# ---- fixed personal storage release, built separately with --target personal-store ----
FROM sources AS personal-package
RUN --mount=type=cache,id=capybara-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm config set store-dir /pnpm/store \
    && pnpm install --frozen-lockfile --offline --ignore-scripts \
    && pnpm --filter @capybara-hq/kernel build \
    && node docker/personal-store/build.mjs

FROM node:24.24.0@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624 AS personal-native
WORKDIR /native
COPY docker/personal-store/ ./
RUN gcc -O2 -Wall -Werror test-slot.c -o test-slot \
    && node -p 'Object.values(require("./frames.json")).join("")' | ./test-slot \
    && gcc -O2 -Wall -Werror test-relay.c -o test-relay && ./test-relay \
    && gcc -O2 -Wall -Werror -I/usr/local/include/node -shared -fPIC guard.c -o /guard.node \
    && gcc -O2 -Wall -Werror slot.c -o /slot

FROM runtime-node AS personal-store
COPY --from=personal-package /personal-out /app
COPY --from=personal-native /guard.node /app/guard.node
COPY --from=personal-native /slot /slot
USER 10001:10001
WORKDIR /app
ENTRYPOINT ["/slot"]

# ---- kernel runtime ----
FROM runtime-node
RUN groupadd --system --gid 10001 capybara \
    && useradd --system --uid 10001 --gid capybara --home-dir /var/lib/capybara \
       --shell /usr/sbin/nologin capybara \
    && mkdir -p /var/lib/capybara/plugins \
    && chown -R capybara:capybara /var/lib/capybara

# Owned by root: the app is read-only for the runtime user. Shared by the three role images.
COPY --from=build /out /app
# The official image's build marker (config/auto-approve.ts): extensionPermissions.autoApprove is
# refused in this image whatever the environment says. Root-owned, so the runtime user cannot drop it.
RUN printf 'capybara official kernel image\n' > /app/.capybara-official-image

# Default roles of this image: comma-separated or a JSON array (the config accepts both); default
# all three. Declared after the large layers so the three role images share them.
ARG ROLES=api,worker,gateway
# Reject a malformed ROLES at build time instead of at the first container start.
RUN node -e 'const v = process.argv[1].trim(); let r; if (v.startsWith("[")) { try { r = JSON.parse(v); } catch {} } else { r = v.split(",").map((x) => x.trim()).filter(Boolean); } if (!Array.isArray(r) || r.length === 0 || r.some((x) => !["api", "worker", "gateway"].includes(x))) { console.error(`ROLES must list api, worker and/or gateway (comma-separated or a JSON array); got ${v}`); process.exit(1); }' "$ROLES"

ENV NODE_ENV=production \
    CAPYBARA_ROLES=${ROLES} \
    CAPYBARA_EXTENSION_HOST__DIR=/var/lib/capybara/plugins \
    CAPYBARA_BOOTSTRAP__DIR=/app/bootstrap
# Unpacked plugin packages (rebuilt from PostgreSQL on start, so a volume is only a cache).
VOLUME /var/lib/capybara/plugins

USER capybara
WORKDIR /var/lib/capybara
EXPOSE 8080

# Every role serves /healthz and /readyz (worker-only processes expose just those two). The port
# follows CAPYBARA_HTTP__PORT; when the port comes from a config file instead, override the check.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.CAPYBARA_HTTP__PORT || 8080}/readyz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["node", "/app/bin/capybara.mjs"]
CMD ["start"]
