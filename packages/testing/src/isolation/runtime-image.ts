/**
 * The published extension runtime image of the core release this package belongs to: images are
 * tagged with the `apps/capybara` version (release.yml), and `pnpm version-packages` rewrites this
 * tag with `pnpm sync:image-tag` in the same Version Packages PR that versions this package
 * (`check:release-metadata`, rule `release-image-tag`, fails when it drifts). The image carries the
 * sandbox runtime and the Engine guard (`/app/dist/extensions/isolated/engine-proxy-main.js`).
 *
 * Pinned by tag, not digest: release.yml builds and pushes the images only after the Version
 * Packages PR that writes this tag has merged, so no digest exists when the sync runs. A consumer
 * that wants a digest pin passes `image: "<this>@sha256:<digest>"` to `startIsolationStack`.
 */
export const ISOLATION_RUNTIME_IMAGE =
  "ghcr.io/capybara-hq/capybara-extension-runtime:0.1.0-rc.204";
