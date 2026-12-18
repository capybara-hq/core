import { ISOLATED_EXTENSION_POINTS, ISOLATED_SINCE } from "@capybara-hq/plugin-sdk";

// TODO(#2204): drop this hold, and use the SDK's lists directly, together with the pin of the
// brokered object-store-s3. Until then the kernel keeps object-store@1 in process although
// catalog 15 marks it isolatable: the pinned object-store-s3 is not brokered yet, and the
// brokered build can only require an SDK released with catalog 15.
const HELD_POINTS: readonly string[] = ["object-store@1"];

/** The extension points the kernel places isolated: the SDK's list less the held points. */
export const KERNEL_ISOLATED_EXTENSION_POINTS: readonly string[] = Object.freeze(
  ISOLATED_EXTENSION_POINTS.filter((point) => !HELD_POINTS.includes(point)),
);

/** {@link ISOLATED_SINCE} less the held points: what forcing-key retirement acts on. */
export const KERNEL_ISOLATED_SINCE: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    Object.entries(ISOLATED_SINCE).filter(([point]) => !HELD_POINTS.includes(point)),
  ),
);
