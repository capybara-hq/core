// Fixture: a host service runs outside the device sandbox (full access), declared without a purpose.
export default {
  name: "full-access",
  version: "1.2.3",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    deviceAccess: {
      services: [{ value: "proxy", purpose: { en: "Provides the proxy service", zh: "提供代理服务" } }],
      hostServices: ["proxy"],
    },
  },
  setup() {},
};
