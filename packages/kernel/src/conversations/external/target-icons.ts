import { Inject, Injectable } from "@nestjs/common";
import { type NamedIcon, PluginIcons } from "../../extensions/plugin-icons.js";
import { ExtensionRegistry } from "../../extensions/registry.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";

@Injectable()
export class TargetIcons {
  // Providers control the set of keys, so only retain a bounded window of warnings.
  private readonly warned = new Set<string>();
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
    @Inject(PluginIcons) private readonly icons: Pick<PluginIcons, "named">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}
  async resolve(
    orgId: string,
    accountId: string,
    refs: readonly ({ extension: string; iconKey?: string | undefined } | null)[],
  ): Promise<(NamedIcon | null)[]> {
    const builds = new Map<string, string>();
    for (const ref of refs) {
      if (!ref?.iconKey || builds.has(ref.extension)) continue;
      const instance = this.registry.current(ref.extension);
      if (instance?.source === "install" && instance.sha256)
        builds.set(ref.extension, instance.sha256);
    }
    if (!builds.size) return refs.map(() => null);
    const icons = await this.icons.named(builds, { kind: "viewer", orgId, accountId });
    return refs.map((ref) => {
      if (!ref?.iconKey) return null;
      const { extension, iconKey } = ref;
      const files = icons.get(extension);
      const build = builds.get(extension);
      if (!files || !build) return null;
      if (Object.hasOwn(files, iconKey)) return files[iconKey] ?? null;
      const warning = JSON.stringify([extension, build, iconKey]);
      if (!this.warned.has(warning)) {
        if (this.warned.size >= 1024) {
          const oldest = this.warned.values().next().value;
          if (oldest !== undefined) this.warned.delete(oldest);
        }
        this.warned.add(warning);
        this.log.warn("Conversation target icon is not declared by its serving revision", {
          extension,
          build,
          iconKey,
        });
      }
      return null;
    });
  }
}
