// Fixture: a host service runs outside the device sandbox (full access), declared without a purpose.
export default {
  name: "full-access",
  version: "1.2.3",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: { deviceAccess: { services: ["proxy"], hostServices: ["proxy"] } },
  setup() {},
};
