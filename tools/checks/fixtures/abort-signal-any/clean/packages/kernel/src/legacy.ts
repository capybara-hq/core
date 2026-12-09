// Two unmarked references, both allowed by the baseline until they are converted.
export const one = (a: AbortSignal) => AbortSignal.any([a]);
export const two = (a: AbortSignal) => AbortSignal.any([a]);
