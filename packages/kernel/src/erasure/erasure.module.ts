import { Module } from "@nestjs/common";
import { ErasureRequests } from "./requests.js";

@Module({ providers: [ErasureRequests], exports: [ErasureRequests] })
export class ErasureModule {}
