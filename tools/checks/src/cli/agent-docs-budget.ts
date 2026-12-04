import { checkAgentDocsBudget } from "../agent-docs-budget.js";
import { report, root } from "./report.js";

report("Agent docs budget", checkAgentDocsBudget(root));
