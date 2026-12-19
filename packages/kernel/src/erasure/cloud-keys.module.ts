import { Module } from "@nestjs/common";
import { CloudKeys } from "./cloud-keys.js";

/** The one CloudKeys instance, shared by the erasure worker and the credential versions. */
@Module({ providers: [CloudKeys], exports: [CloudKeys] })
export class CloudKeysModule {}
