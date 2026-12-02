import { join } from "node:path";
import { threadClassFindings } from "../web-thread-classes.js";
import { checkWebUi } from "../web-ui.js";
import { report, root } from "./report.js";

report("Web UI rules", [
  ...checkWebUi(join(root, "apps/web/src"), join(root, "packages/design/src")),
  ...threadClassFindings(root),
]);
