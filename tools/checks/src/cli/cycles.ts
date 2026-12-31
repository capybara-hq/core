import { checkCycles, writeCyclesBaseline } from "../cycles.js";
import { report, root } from "./report.js";

if (process.argv.includes("--write-baseline")) {
  const count = writeCyclesBaseline(root);
  console.log(`Wrote cycles baseline (${count} cycles)`);
} else {
  report("Circular imports", checkCycles(root));
}
