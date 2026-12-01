import { checkModelProviderCalls } from "../model-provider-calls.js";
import { report, root } from "./report.js";

report("Model provider calls", checkModelProviderCalls(root));
