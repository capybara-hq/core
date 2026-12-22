# Build E2B templates from deployment config

Follow the [design](../specs/2026-12-21-e2b-template-build-design.md) for #2481.
The allocation pin landed in #2494. Keep its stop and cleanup behavior unchanged.

## A. Kernel build and apply

Run three tasks from the same main commit. Each requires independent high-risk review.

1. Recipe owner — move the step and tests into `packages/kernel/src/sandbox/e2b-template/`.
   Export the image, resources, step and recipe digest from `recipe.ts`. Update
   `docs/deploy/e2b-template/build.py`, its tests and release instructions. Verify packaged
   bytes, the digest pin and manual build parity without credentials.
2. Transport owner — extend `sandbox/provider-transports/e2b-endpoint.ts` and its host with
   a kernel-only build view for the six operations in §5.1. Extend
   `packages/testing/src/fake-e2b.ts` with replay and failure controls. Test path, origin,
   header and body restrictions, grant loss, redaction and isolation of existing views.
3. Workflow owner — own the next kernel migration, build service, maintenance processor,
   outbox registry, module wiring and test lists. Expose status, request and apply to phase C.
   Persist the config version, step and attempt with the build. Fence stale deliveries,
   record intent before create and bound recovery by the database deadline. Use the existing
   deployment config service under renewed authority. Test all §6 outcomes, simultaneous
   clicks, lost replies, drift, revoked admins, startup config and two workers per §8.
   Run both migration checks, the outbox check and fast verification after integration.

## C. Management surface

After A, the API owner adds the three super-admin routes and exported schemas under kernel
extensions, error registration and platform operations. Test authorization, operation parity,
parameter rejection, duplicate requests and explicit apply. Independently review authority.
The web owner consumes those schemas in PlatformExtensionTab and its query and locale files.
Verify both languages, all derived states, active polling and explicit actions at each size
class. Saving a key never starts a build.

## Documentation and acceptance

The plugins owner updates the device-e2b README and template field help after C. Check the
manual startup-config path and automatic fill instructions against the actual UI.
For each PR verify the reviewed commit and required CI before merge. In an approved E2B
test environment build once, verify the agent digest on a new sandbox and exercise a device
pinned to the previous template. Preserve old templates. Record any missing live evidence.
