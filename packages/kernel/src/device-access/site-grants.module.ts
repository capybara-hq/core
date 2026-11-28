import { Module } from "@nestjs/common";
import { DeviceSiteGrants } from "./site-grants.js";

@Module({ providers: [DeviceSiteGrants], exports: [DeviceSiteGrants] })
export class DeviceSiteGrantsModule {}
