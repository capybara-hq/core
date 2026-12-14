import { EXTENSION_POINTS, parseExtensionPoint } from "@capybara-hq/plugin-sdk";

export interface IncompatibleExtensionPoint {
  code: "incompatible_extension_point";
  offered: string;
  accepted: string;
  message: string;
}

/** Only a known point with an unsupported major qualifies. Malformed packages still fail. */
export function incompatibleExtensionPoint(
  provides: readonly string[],
): IncompatibleExtensionPoint | undefined {
  for (const offered of provides) {
    const { name, major } = parseExtensionPoint(offered);
    if (!Object.hasOwn(EXTENSION_POINTS, name)) continue;
    const majors = EXTENSION_POINTS[name]?.majors;
    if (!majors?.length || majors.includes(major)) continue;
    const accepted = `${name}@${Math.max(...majors)}`;
    return {
      code: "incompatible_extension_point",
      offered,
      accepted,
      message: `This plugin offers ${offered}. Install a revision that provides ${accepted}.`,
    };
  }
  return undefined;
}
