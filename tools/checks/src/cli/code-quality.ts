import { checkCodeQuality, writeCodeQualityBaseline } from "../code-quality.js";
import { report, root } from "./report.js";

if (process.argv.includes("--write-baseline")) {
  const count = writeCodeQualityBaseline(root);
  console.log(`Wrote code-quality baseline (${count} files)`);
} else {
  report("Code quality", checkCodeQuality(root));
}
