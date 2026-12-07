import { Inject, Injectable, Module } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";

/** Reads the stored platform preference. The consumer still verifies its provider can serve. */
export async function platformAllowsCapability(
  db: KernelSchemaDb,
  point: string,
  extension: string,
): Promise<boolean> {
  const deny = await db
    .selectFrom("platform_capability_denials")
    .select("point")
    .where("point", "=", point)
    .where("extension", "=", extension)
    .executeTakeFirst();
  return deny === undefined;
}

/** The platform policy read used by domains below the extension host. */
@Injectable()
export class PlatformCapabilityPolicy {
  constructor(@Inject(KernelDb) private readonly kdb: KernelDb) {}

  allows(point: string, extension: string): Promise<boolean> {
    return platformAllowsCapability(this.kdb.db, point, extension);
  }

  async deniedExtensions(point: string): Promise<ReadonlySet<string>> {
    const denials = await this.kdb.db
      .selectFrom("platform_capability_denials")
      .select("extension")
      .where("point", "=", point)
      .execute();
    return new Set(denials.map((denial) => denial.extension));
  }
}

@Module({ providers: [PlatformCapabilityPolicy], exports: [PlatformCapabilityPolicy] })
export class PlatformCapabilityPolicyModule {}
