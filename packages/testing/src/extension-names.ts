import { declaredExtensionNames, KERNEL_FIXTURE_TRUST } from "@capybara-hq/kernel";

/**
 * Prints the names of the extensions a dual-replica harness loads, as a JSON array on stdout. The
 * harness runs this with the replicas' node arguments (tsx for TypeScript entries), so an entry
 * the replica can import is read here the same way, also from `node_modules`, where Node refuses
 * to strip types. Input: argv[2] is `{ extensions, resolveFrom }` as JSON (no secrets).
 */
const { extensions, resolveFrom } = JSON.parse(process.argv[2] ?? "{}") as {
  extensions: string[];
  resolveFrom: string;
};
const names = await declaredExtensionNames(extensions, resolveFrom, {
  [KERNEL_FIXTURE_TRUST]: true,
});
// Exit once written: an imported module may leave handles open.
process.stdout.write(JSON.stringify([...names]), () => process.exit(0));
