import { Module } from "@nestjs/common";
import { DeviceEnginePairings } from "./pairings.js";
import { DeviceEngineRoutes } from "./routes.js";

/**
 * The device Engine pairing record and the production Docker route built on it (spec
 * 2026-12-19-docker-production-transport-design.md §2.3, C3). Infrastructure only (config,
 * database, locks), so the sandbox dispatch, the isolated broker and the CLI can all import it.
 */
@Module({
  providers: [DeviceEnginePairings, DeviceEngineRoutes],
  exports: [DeviceEnginePairings, DeviceEngineRoutes],
})
export class DeviceEnginePairingModule {}
