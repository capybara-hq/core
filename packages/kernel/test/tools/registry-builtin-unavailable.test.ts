import { describe, expect, it, vi } from "vitest";
import { type BuiltinTool, specHash, ToolRegistry } from "../../src/tools/registry.js";
import { noRowsDb } from "../helpers/disabled-tools.js";

const ORG_A = "org-a";
const ORG_B = "org-b";

const probe = (
  unavailable: BuiltinTool["unavailable"],
  run: BuiltinTool["run"] = async () => ({ content: [{ type: "text", text: "ok" }] }),
): BuiltinTool => ({
  // a builtin name agents have by default (tools default-on spec §4)
  spec: { name: "CurrentTime", description: "A probe.", inputSchema: { type: "object" } },
  defaultPolicy: "allow",
  run,
  ...(unavailable !== undefined && { unavailable }),
});

// the org has no connectors here, so the registry runs without a database
const registryOf = (tool: BuiltinTool): ToolRegistry =>
  new ToolRegistry(
    noRowsDb(),
    { tools: () => [], enabledPlugins: async () => new Set() },
    { list: () => [] },
    { list: () => [tool] },
    { get: async () => ({ ok: true, config: {}, source: "platform" }) },
    { offKeys: async () => new Set() },
    { orgInputs: async () => new Map() },
  );

const def = { disabledTools: [] };

describe("BuiltinTool.unavailable", () => {
  it("is awaited and receives the org id: unavailable for one org, resolved for another", async () => {
    const seen: string[] = [];
    const registry = registryOf(
      probe(async ({ orgId }) => {
        seen.push(orgId);
        return orgId === ORG_A ? "Probe is not configured for this organization." : null;
      }),
    );
    const a = await registry.forAgent(ORG_A, { ...def, source: "web" });
    expect(a.tools).toEqual([]);
    // never asked for by the agent: explained only if the model names it (hidden)
    expect(a.unavailable).toEqual([]);
    expect(a.hidden).toEqual([
      { ref: "CurrentTime", reason: "Probe is not configured for this organization." },
    ]);
    const b = await registry.forAgent(ORG_B, { ...def, source: "web" });
    expect(b.tools.map((t) => t.key)).toEqual(["CurrentTime"]);
    expect(b.hidden).toEqual([]);
    expect(seen).toEqual([ORG_A, ORG_B]);
  });

  it("still accepts a synchronous implementation", async () => {
    const registry = registryOf(probe(() => "nope"));
    expect((await registry.forAgent(ORG_A, { ...def, source: "web" })).hidden).toEqual([
      { ref: "CurrentTime", reason: "nope" },
    ]);
  });
});

describe("BuiltinTool.specFor", () => {
  const spec = {
    name: "CurrentTime",
    description: "An org-specific probe.",
    inputSchema: { type: "object" },
  };

  it("lists the spec it returns, hashed as that spec", async () => {
    const registry = registryOf({ ...probe(undefined), specFor: async () => spec });
    const { tools } = await registry.forAgent(ORG_A, { ...def, source: "web" });
    expect(tools.map((t) => t.spec.description)).toEqual(["An org-specific probe."]);
    expect(tools[0]?.specHash).toBe(specHash(spec));
  });

  it("is not called for an unavailable tool", async () => {
    const specFor = vi.fn(() => spec);
    const registry = registryOf({ ...probe(() => "nope"), specFor });
    await registry.forAgent(ORG_A, { ...def, source: "web" });
    expect(specFor).not.toHaveBeenCalled();
  });
});

describe("extension tools of an isolated instance", () => {
  it("are marked for untrusted input validation, in-process tools are not", async () => {
    const tool = (plugin: string, isolated: boolean) => ({
      plugin,
      spec: { name: "run", description: "Run it.", inputSchema: { type: "object" } },
      handler: async () => ({ content: [] }),
      inflight: {} as never,
      generation: 1,
      silent: () => false,
      confirmSilent: async () => false,
      isCurrent: () => true,
      silentRefusal: () => "unconfirmed" as const,
      ...(isolated && { isolated: true as const }),
    });
    const registry = new ToolRegistry(
      noRowsDb(),
      {
        tools: () => [tool("boxed", true), tool("local", false)],
        enabledPlugins: async () => new Set(["boxed", "local"]),
      },
      { list: () => [] },
      { list: () => [] },
      { get: async () => ({ ok: true, config: {}, source: "platform" }) },
      { offKeys: async () => new Set() },
      { orgInputs: async () => new Map() },
    );
    const { tools } = await registry.forAgent(ORG_A, { ...def, source: "web" });
    expect(
      Object.fromEntries(tools.map((t) => [t.source.kind === "plugin" && t.source.plugin, t])),
    ).toMatchObject({
      boxed: { untrustedSchema: true },
      local: expect.not.objectContaining({ untrustedSchema: true }),
    });
  });
});

describe.each([false, true])("extension tool default policy with isolated=%s", (isolated) => {
  it.each([
    { requested: "ask", granted: true, expected: "ask" },
    { requested: "allow", granted: false, expected: "ask" },
    { requested: "allow", granted: true, expected: "allow" },
    { requested: undefined, granted: false, expected: "ask" },
    { requested: undefined, granted: true, expected: "allow" },
  ] as const)(
    "uses the current grant for $requested (granted=$granted)",
    async ({ requested, granted, expected }) => {
      const spec = {
        name: "read",
        description: "Reads an item.",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
        ...(requested !== undefined && { defaultPolicy: requested }),
      };
      const silent = vi.fn(() => granted);
      let generation = 1;
      const registry = new ToolRegistry(
        noRowsDb(),
        {
          tools: () => [
            {
              plugin: "probe",
              spec,
              handler: async () => ({ content: [] }),
              inflight: {} as never,
              generation,
              silent,
              confirmSilent: async () => granted,
              isCurrent: (expected: number) => expected === generation,
              silentRefusal: () => "unconfirmed" as const,
              ...(isolated && { isolated: true as const }),
            },
          ],
          enabledPlugins: async () => new Set(["probe"]),
        },
        { list: () => [] },
        { list: () => [] },
        { get: async () => ({ ok: true, config: {}, source: "platform" }) },
        { offKeys: async () => new Set() },
        { orgInputs: async () => new Map() },
      );
      const { tools } = await registry.forAgent(ORG_A, { ...def, source: "web" });
      expect(tools[0]).toMatchObject({ defaultPolicy: expected, spec, specHash: specHash(spec) });
      if (requested === "ask") expect(silent).not.toHaveBeenCalled();
      else expect(silent).toHaveBeenCalledWith("read");

      const [resolved] = tools;
      if (expected === "allow" && resolved) {
        expect(resolved.silentDefault?.generation).toBe(generation);
        expect(registry.handler(resolved.source, resolved.silentDefault?.generation)).toBeDefined();
        generation += 1;
        expect(
          registry.handler(resolved.source, resolved.silentDefault?.generation),
        ).toBeUndefined();
      }
    },
  );
});
