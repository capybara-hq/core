import { checkComposeEnv } from "../compose-env.js";
import { report, root } from "./report.js";

// Every CAPYBARA_* variable a compose file gives a kernel service (init, api, worker, gateway) must
// be a kernel config key: an unknown one fails the kernel's configuration at start.
report("Compose kernel environment", await checkComposeEnv(root));
