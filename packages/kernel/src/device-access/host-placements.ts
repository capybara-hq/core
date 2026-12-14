import { Inject, Injectable } from "@nestjs/common";
import { HostServiceAccess } from "./host-services.js";
export type PlacementKey = {
  orgId: string;
  deviceId: string;
  extension: string;
  service: string;
  placementId: string;
};
@Injectable()
export class HostPlacements {
  constructor(@Inject(HostServiceAccess) private readonly host: HostServiceAccess) {}
  async retire(key: PlacementKey) {
    return this.host.rotate(key, false);
  }
  async replace(key: PlacementKey) {
    return this.host.rotate(key, true);
  }
}
