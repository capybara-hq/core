import { defineExtension, extensionDefinitionOf } from "@capybara-hq/plugin-sdk";
import context from "../../../../../testing/fixtures/extensions/fake-context/src/index.js";

// Use the memory namespace with an entirely local fixture, including a real registered tool.
export default defineExtension({ ...extensionDefinitionOf(context), name: "memory" });
