import { expect, it } from "vitest";
import { deviceProviderCodec } from "../../src/extensions/isolated/codecs/device-provider.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";

it("loads the device codec before the isolated revision registers it", () => {
  expect(deviceProviderCodec.methods.create).toBeDefined();
  expect(isolatedRevision).toBeTypeOf("function");
});
