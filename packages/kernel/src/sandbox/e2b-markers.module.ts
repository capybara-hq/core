import { Module } from "@nestjs/common";
import { E2bMarkerLock, E2bMarkers } from "./e2b-markers.js";

/** The one E2bMarkers instance: the marker secret and its PG check value. */
@Module({ providers: [E2bMarkers, E2bMarkerLock], exports: [E2bMarkers] })
export class E2bMarkersModule {}
