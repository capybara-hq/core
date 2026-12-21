import { createHash } from "node:crypto";
import { extensionPointRefs, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { canonicalJson } from "../tools/canonical-json.js";
import { readBootstrapManifest } from "./bootstrap-manifest.js";
import type { DesiredExtension } from "./installs.js";
import { assertIsolatedSection } from "./isolated/admission.js";
import { personalStorageTreeDigest } from "./isolated/personal-store/identity.js";
import { readExtensionPackage } from "./package.js";
import { type PackageFileDigests, reviewedPackageFiles } from "./package-files.js";

export const STORAGE_PLUGIN = "object-store-s3";
const npm = "@capybara-hq/plugin-object-store-s3";
export interface PersonalStorageIdentity {
  npm: string;
  version: string;
  integrity: string;
  sha256: string;
  entry: string;
  treeDigest: string;
}
export type StorageCandidate = Pick<
  DesiredExtension,
  "name" | "version" | "source" | "required" | "sha256" | "sha512" | "section"
> & { files: PackageFileDigests };

/** The caller derives the expected identity from verified release bytes, never install metadata. */
export function personalStoragePlacement(d: StorageCandidate, expected: PersonalStorageIdentity) {
  const { section } = d;
  const { manifest } = section;
  const points = extensionPointRefs(manifest.provides);
  if (
    d.source !== "bootstrap" ||
    !d.required ||
    d.name !== STORAGE_PLUGIN ||
    manifest.name !== d.name ||
    manifest.version !== d.version ||
    expected.npm !== npm ||
    expected.version !== d.version ||
    !d.sha512 ||
    !/^[a-f0-9]{128}$/.test(d.sha512) ||
    expected.integrity !== `sha512-${Buffer.from(d.sha512, "hex").toString("base64")}` ||
    expected.sha256 !== d.sha256 ||
    expected.entry !== section.entry ||
    expected.treeDigest !== personalStorageTreeDigest(d.files) ||
    !d.files.has(section.entry.replace(/^\.\//, "")) ||
    section.client ||
    section.migrations ||
    points.length !== 1 ||
    points[0] !== "object-store@1" ||
    manifest.requires.length ||
    manifest.optional.length ||
    manifest.permissions?.fullAccess
  )
    return;
  assertIsolatedSection(section);
  return expected;
}

export async function storagePin() {
  const pin = (await readBootstrapManifest()).plugins.find((p) => p.name === STORAGE_PLUGIN);
  if (!pin?.required || pin.source !== "npm" || pin.npm !== npm)
    throw new Error("Missing required personal storage release pin");
  return pin;
}

export async function verifyStorageArchive(
  d: Omit<StorageCandidate, "files">,
  bytes: Uint8Array,
  maxBytes: number,
) {
  const pin = await storagePin();
  if (pin.integrity !== `sha512-${createHash("sha512").update(bytes).digest("base64")}`)
    throw new Error("Unexpected storage archive");
  const files = await reviewedPackageFiles(
    d.name,
    bytes,
    { sha256: d.sha256, sha512: d.sha512 ?? "" },
    { maxBytes },
  );
  const pkg = await readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION });
  const { name: _name, version: _version, ...section } = pkg.section;
  if (
    pkg.packageJson.name !== npm ||
    pkg.packageJson.version !== pin.version ||
    (canonicalJson(section) !== canonicalJson(d.section) &&
      canonicalJson(pkg.section) !== canonicalJson(d.section))
  )
    throw new Error("Unexpected storage package or entry");
  const identity = personalStoragePlacement(
    { ...d, files },
    {
      npm,
      version: pin.version,
      integrity: pin.integrity,
      sha256: pkg.sha256,
      entry: pkg.section.entry,
      treeDigest: personalStorageTreeDigest(files),
    },
  );
  if (!identity) throw new Error("Invalid personal storage placement");
  return identity;
}

export async function profileKey(profile: import("./bootstrap-review.js").BootstrapProfile) {
  const pin = await storagePin();
  return [profile, pin.npm, pin.version, pin.integrity].join(":");
}

/** Resolve only the currently installed bootstrap package. An upload, even of the
 * same bytes, cannot supply the source or the reviewed section for this decision. */
export async function installedStorage(
  db: import("../infra/database/kernel-db.js").KernelDb,
  blobs: Pick<import("./blobs.js").ExtensionBlobs, "get">,
  config: import("../config/schema.js").KernelConfig,
  revision: { plugin: string; version: string; sha512: string | null },
) {
  if (revision.plugin !== STORAGE_PLUGIN || !config.extensionHost.personalStorage) return;
  const row = await db
    .selectFrom("extension_installs as i")
    .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
    .select([
      "i.name",
      "i.version",
      "i.required",
      "i.source",
      "i.sha256",
      "p.sha512",
      "p.section",
      "p.blob_store",
    ])
    .where("i.name", "=", STORAGE_PLUGIN)
    .executeTakeFirst();
  if (
    !row ||
    row.version !== revision.version ||
    !row.sha512 ||
    row.sha512 !== revision.sha512 ||
    row.blob_store !== "pg"
  )
    throw new Error("Personal storage must use the installed bootstrap pin");
  return verifyStorageArchive(
    { ...row, section: row.section as DesiredExtension["section"] },
    await blobs.get(row.sha256),
    config.packages.maxBytes,
  );
}
