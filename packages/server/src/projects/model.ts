/**
 * `model:` in part.yaml and in process setups: which 3D model file shows the part, and where it
 * sits. YAML accepts a bare path (`model: models/insert.stl`) or the full form:
 *
 *   model:
 *     file: models/insert.stl
 *     units: mm                 # mm (default) | inch
 *     transform:
 *       translate: { x: 0, y: 0, z: 0 }    # missing axes are 0
 *       rotateDeg: { x: 0, y: 90, z: 0 }   # X, then Y, then Z, about the model origin
 *       origin: wcs             # wcs (default): model 0,0,0 = the setup's work zero | machine
 */
import { posix } from "node:path";
import { z } from "zod";
import { MODEL_EXT, type ModelPlacement } from "@spindlemate/protocol";

/** Same rules as parts.ts safeRepoPath (kept here to avoid an import cycle with parts.ts). */
function safeRepoPath(p: string): string {
  if (p.length === 0 || p.length > 1024 || p.includes("\0")) throw new Error("Invalid path");
  const norm = posix.normalize(p.replace(/\\/g, "/"));
  if (norm.startsWith("/") || norm.startsWith("-") || norm.split("/").some((s) => s === ".." || s === ".git")) throw new Error(`Path "${p}" is outside the part`);
  return norm;
}

const partialVec = z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).strict();

const modelFile = z
  .string()
  .min(1)
  .refine((p) => MODEL_EXT.test(p), "model file must be .stl, .obj, .glb, .gltf, .3mf, .step or .stp")
  .refine((p) => {
    try {
      safeRepoPath(p);
      return true;
    } catch {
      return false;
    }
  }, "model file must be a path inside the part repo");

export const modelPlacementSchema = z.union([
  modelFile,
  z
    .object({
      file: modelFile,
      units: z.enum(["mm", "inch"]).optional(),
      transform: z
        .object({ translate: partialVec.optional(), rotateDeg: partialVec.optional(), origin: z.enum(["wcs", "machine"]).optional() })
        .strict()
        .optional(),
    })
    .strict(),
]);

export type ModelPlacementYaml = z.infer<typeof modelPlacementSchema>;

const vec = (v: { x?: number | undefined; y?: number | undefined; z?: number | undefined } | undefined) => ({ x: v?.x ?? 0, y: v?.y ?? 0, z: v?.z ?? 0 });

export function toModelPlacement(y: ModelPlacementYaml | undefined): ModelPlacement | undefined {
  if (y === undefined) return undefined;
  if (typeof y === "string") return { file: safeRepoPath(y), units: "mm", transform: { translate: vec(undefined), rotateDeg: vec(undefined), origin: "wcs" } };
  return {
    file: safeRepoPath(y.file),
    units: y.units ?? "mm",
    transform: { translate: vec(y.transform?.translate), rotateDeg: vec(y.transform?.rotateDeg), origin: y.transform?.origin ?? "wcs" },
  };
}

const isZero = (v: { x: number; y: number; z: number }) => v.x === 0 && v.y === 0 && v.z === 0;

/** Compact YAML form: a bare path when everything else is the default. */
export function fromModelPlacement(m: ModelPlacement | undefined): ModelPlacementYaml | undefined {
  if (!m) return undefined;
  const t = m.transform;
  if (m.units === "mm" && isZero(t.translate) && isZero(t.rotateDeg) && t.origin === "wcs") return m.file;
  const transform: Record<string, unknown> = {};
  if (!isZero(t.translate)) transform["translate"] = t.translate;
  if (!isZero(t.rotateDeg)) transform["rotateDeg"] = t.rotateDeg;
  if (t.origin !== "wcs") transform["origin"] = t.origin;
  return {
    file: m.file,
    ...(m.units !== "mm" ? { units: m.units } : {}),
    ...(Object.keys(transform).length > 0 ? { transform: transform as NonNullable<Exclude<ModelPlacementYaml, string>["transform"]> } : {}),
  };
}
