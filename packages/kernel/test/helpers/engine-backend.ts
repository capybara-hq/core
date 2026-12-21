import { EngineBackend } from "../../src/extensions/isolated/backends/engine.js";

/**
 * The host's Engine backend for tests that build lanes or revisions without a host and mock
 * `startExtensionSandbox`: only `start` reaches it, so the mock still receives every launch.
 */
export function testEngineBackend(o: { image: string; socketDir: string }): EngineBackend {
  return new EngineBackend({
    session: "test-host",
    isolation: {
      engineUrl: "http://engine-proxy",
      image: o.image,
      socketDir: o.socketDir,
    },
    databaseUrl: "postgresql:///unused",
    allowInsecureLoopback: false,
  });
}
