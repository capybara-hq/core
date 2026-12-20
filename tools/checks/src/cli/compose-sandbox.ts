import { checkComposeSandbox } from "../compose-sandbox.js";
import { report, root } from "./report.js";

report("compose sandbox", await checkComposeSandbox(root));
