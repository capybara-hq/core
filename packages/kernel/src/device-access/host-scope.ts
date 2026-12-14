import { z } from "zod";

const agentScope = z.strictObject({
  initiators: z.tuple([z.literal("agent")]),
  agents: z.array(z.string()),
  modes: z.array(z.string()),
  roots: z.array(z.string()),
});

export function coversLocalAgent(
  scope: unknown,
  required: { agent: string; mode: string; root: string },
): boolean {
  const result = agentScope.safeParse(scope);
  return (
    result.success &&
    result.data.agents.includes(required.agent) &&
    result.data.modes.includes(required.mode) &&
    result.data.roots.includes(required.root)
  );
}
