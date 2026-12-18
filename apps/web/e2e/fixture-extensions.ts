import { fileURLToPath } from "node:url";

/** Only these repository sources may run in process in the browser-test kernel. */
export const webExtensionFixtures = [
  "plugins/model-fake/src/index.ts",
  "packages/testing/fixtures/extensions/fake-connector/src/index.ts",
  "packages/testing/fixtures/extensions/fake-openapi/src/index.ts",
  "packages/testing/fixtures/extensions/fake-im/src/index.ts",
  "packages/testing/fixtures/extensions/fake-tools-ui/src/index.ts",
  "packages/testing/fixtures/extensions/fake-embed/src/index.ts",
  "packages/testing/fixtures/extensions/fake-web/src/index.ts",
  "packages/testing/fixtures/extensions/fake-web-2/src/index.ts",
  "packages/testing/fixtures/extensions/fake-config-form/src/index.ts",
  // the object store: object-store-s3 runs only isolated, which this kernel has not
  "packages/testing/fixtures/extensions/fake-object-store/src/index.ts",
  "packages/kernel/test/fixtures/plugins/device-fake/index.ts",
  "packages/kernel/test/fixtures/plugins/fake-dial-in/index.ts",
  "packages/kernel/test/fixtures/plugins/hooks-probe/index.ts",
].map((path) => fileURLToPath(new URL(`../../../${path}`, import.meta.url)));
