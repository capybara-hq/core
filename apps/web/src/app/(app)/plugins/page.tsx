import PluginsView from "./view";

/** The org's package inventory. A staged upload link opens its existing review flow. */
export default async function PluginsPage({
  searchParams,
}: {
  searchParams?: Promise<{ staging?: string | string[] }>;
} = {}) {
  const staging = (await searchParams)?.staging;
  // `?staging=<id>`: an upload staged by the Platform tool; its review opens
  const id = typeof staging === "string" && staging !== "" ? staging : null;
  // keyed by the staged upload: client navigation to another `?staging=` reopens the dialog
  return <PluginsView key={id ?? ""} staging={id} />;
}
