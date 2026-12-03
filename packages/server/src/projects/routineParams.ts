import { z } from "zod";

/**
 * Settings of the built-in probe routines (routines.ts), as a process step gives them. Shared by
 * the run (which builds the plan) and the process loader (which checks names and setting names when
 * the process is saved, so a made-up routine fails at save time, not when the step runs).
 */
const num = z.number();
export const ROUTINE_SCHEMAS = {
  probeZ: z.object({ x: num.optional(), y: num.optional(), rapidDown: num.optional(), maxDepth: num, feed: num.optional(), zeroWcs: z.string().optional(), clearanceZ: num.optional() }).strict(),
  stockLength: z.object({ x: num.optional(), y: num.optional(), rapidDown: num.optional(), maxDepth: num, feed: num.optional(), zeroWcs: z.string().optional(), clearanceZ: num.optional(), referenceZ: num }).strict(),
  cornerXY: z
    .object({ cornerX: num, cornerY: num, topZ: num, depth: num.optional(), standoff: num.optional(), maxTravel: num.optional(), feed: num.optional(), tipRadius: num.optional(), zeroWcs: z.string().optional(), clearanceZ: num.optional() })
    .strict(),
  rotaryRunout: z.object({ x: num, y: num, angles: z.array(num).optional(), rapidDown: num.optional(), maxDepth: num, feed: num.optional(), clearanceZ: num.optional() }).strict(),
  centerXY: z
    .object({
      kind: z.enum(["boss", "bore"]),
      x: num,
      y: num,
      diameter: num,
      topZ: num,
      depth: num.optional(),
      standoff: num.optional(),
      maxTravel: num.optional(),
      feed: num.optional(),
      tipRadius: num.optional(),
      clearanceZ: num.optional(),
    })
    .strict(),
} as const;

export type RoutineId = keyof typeof ROUTINE_SCHEMAS;
export const ROUTINE_IDS = Object.keys(ROUTINE_SCHEMAS) as RoutineId[];

export const isRoutine = (name: string): name is RoutineId => Object.hasOwn(ROUTINE_SCHEMAS, name);

/**
 * Save-time check of a routine and its setting names (values can be expressions over earlier
 * steps, so only their names are checked here; the values are checked when the step runs).
 * Settings the setup can fill (clearanceZ) aren't required. Returns a plain sentence, or undefined.
 */
export function routineProblem(name: string, params: Record<string, unknown> | undefined): string | undefined {
  if (!isRoutine(name)) return `"${name}" isn't a built-in probe routine. Use one of: ${ROUTINE_IDS.join(", ")}; or give your own probe moves (plan) instead.`;
  const shape = ROUTINE_SCHEMAS[name].shape as Record<string, z.ZodType>;
  const keys = Object.keys(params ?? {});
  const unknown = keys.filter((k) => !Object.hasOwn(shape, k));
  if (unknown.length) return `${name} has no setting ${unknown.map((k) => `"${k}"`).join(", ")}. Its settings: ${Object.keys(shape).join(", ")}.`;
  const missing = Object.entries(shape)
    .filter(([k, t]) => !keys.includes(k) && !t.safeParse(undefined).success)
    .map(([k]) => k);
  if (missing.length) return `${name} needs ${missing.join(", ")}.`;
  return undefined;
}
