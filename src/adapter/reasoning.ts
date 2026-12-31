export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export type Effort = typeof EFFORTS[number];

export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && EFFORTS.some(e => e === value);
}
