import { checkComposeHaproxyRepo } from "../compose-haproxy.js";
import { report, root } from "./report.js";

report("compose haproxy", checkComposeHaproxyRepo(root));
