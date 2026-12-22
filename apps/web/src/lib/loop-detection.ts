export interface LoopSettings {
  enabled: boolean;
  sameToolThreshold: number;
  alternatingCycles: number;
  repeatedTextThreshold: number;
  repeatedErrorThreshold: number;
  sideModelEnabled: boolean;
  noProgressSteps: number;
}

export const LOOP_DEFAULTS: LoopSettings = {
  enabled: true,
  sameToolThreshold: 5,
  alternatingCycles: 4,
  repeatedTextThreshold: 4,
  repeatedErrorThreshold: 4,
  sideModelEnabled: false,
  noProgressSteps: 12,
};
