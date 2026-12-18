import { describe, expect, it } from "vitest";
import { checkObjectStoreProvider } from "../../src/ctx/object-store-check.js";

const plainStore = (): Record<string, unknown> => ({
  put: async () => {},
  get: async () => null,
  head: async () => null,
  delete: async () => {},
  deletePrefix: async () => 0,
  list: async () => ({ items: [] }),
  presignGet: async () => "",
  presignPut: async () => ({}),
});

describe("checkObjectStoreProvider", () => {
  it("accepts a plain ObjectStore", () => {
    const store = plainStore();
    expect(checkObjectStoreProvider("store", store)).toBe(store);
  });

  it("refuses a brokered store in process at registration, not at its first call", () => {
    const brokered = { transport: "s3", execute: async () => ({}) };
    expect(() => checkObjectStoreProvider("object-store-s3", brokered)).toThrow(
      /brokered object store, which runs only on the isolated tier/,
    );
    // a brokered shape beside the ObjectStore methods is refused too
    expect(() =>
      checkObjectStoreProvider("store", { ...plainStore(), execute: async () => ({}) }),
    ).toThrow(/brokered/);
  });

  it("names the missing ObjectStore methods", () => {
    const { presignPut: _, list: __, ...partial } = plainStore();
    expect(() => checkObjectStoreProvider("store", partial)).toThrow(
      "plugin store: object-store@1 provider is missing list, presignPut; it must implement ObjectStore",
    );
    expect(() => checkObjectStoreProvider("store", null)).toThrow(/must provide an object store/);
  });
});
