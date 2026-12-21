import { z } from "zod";

const resourceShape = z.object({
  cpu: z
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1e9)),
  memoryMb: z
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / (1024 * 1024))),
  diskMb: z.int().positive().max(2147483647),
});
export type DockerResources = z.infer<typeof resourceShape>;
type Maxima = { maxCpu: number; maxMemoryMb: number };

/** Persist the original instance dimensions independently of later network publications. */
export function dockerResources(limits: unknown, maxima?: Maxima): DockerResources {
  const parsed = z.object({ docker: resourceShape }).safeParse(limits);
  if (
    !parsed.success ||
    (maxima &&
      (parsed.data.docker.cpu > maxima.maxCpu || parsed.data.docker.memoryMb > maxima.maxMemoryMb))
  )
    throw new Error("Invalid Docker resource limits");
  return parsed.data.docker;
}

export function retainDockerResources(
  provider: string | null,
  original: unknown,
  next: string | null,
) {
  if (provider !== "device-docker" && provider !== "device-kubernetes") return next;
  return JSON.stringify({ ...JSON.parse(next ?? "{}"), docker: dockerResources(original) });
}
