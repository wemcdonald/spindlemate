/**
 * Demo part "menorah-insert": the 2026-11-30 menorah flow as a Process (quantity 9 in practice).
 *
 * Op10 cut setup 1 (dish + hole) -> Op20 move the bar to the rotary -> Op30 align (chuck it
 * straight, runout <= 0.05) -> Op40 probe the axis and X0 in setup 2 -> Op50 rough -> Op60 measure
 * the stem (Ø20.60 ±0.03) -> Op70 finish allowance from the measurement -> Op80 finish.
 *
 * Coordinates stay inside the Z1 envelope so the same process runs against fake-z1
 * (stock top at machine Z -40, free face at machine X -60).
 */
import type { PartDetail } from "@spindlemate/protocol";
import type { PartStore } from "./parts.js";
import { menorahInsertStl } from "./demoModel.js";

export const DEMO_MODEL_PATH = "models/menorah-insert.stl";

export const DEMO_PART_NAME = "menorah-insert";

export const DEMO_PROCESS_YAML = `# Menorah insert: brass bar, Ø32.53 measured (CAM assumed Ø31.75).
id: main
name: Menorah insert
setups:
  - id: setup1
    name: "Setup 1: vise, dish + hole"
    wcs: G54
    fixture: vise
    stock: { kind: box, min: { x: -120, y: -110, z: -48 }, max: { x: -40, y: -90, z: -40 } }
  - id: setup2
    name: "Setup 2: rotary chuck"
    wcs: G55
    fixture: rotary
    clearanceZ: -1
    stock: { kind: cylinder, axis: a, diameter: 32.53, length: 80, origin: { x: -140, y: -100, z: -56.265 } }
    # The finished part in G55: X0 = free face, Y0 Z0 = the rotary axis (see PART.md, "3D model").
    model: { file: models/menorah-insert.stl, units: mm, transform: { origin: wcs } }
ops:
  - id: op10
    title: "Cut setup 1: dish + hole"
    kind: cut
    setup: setup1
    file: gcode/menorah-setup1-dish-hole.nc
    requires: [idle, homed, { tool: 1 }]
    notes: The dish face becomes the datum for setup 2; deburr the hole before moving the bar.

  - id: op20
    title: Move the bar to the rotary chuck
    kind: manual
    setup: setup2
    checklist:
      - Blow off chips; deburr the hole
      - Chuck the bar with the dish end toward the tailstock side, ~45 mm stick-out
      - Snug the jaws (don't fully tighten until it runs true)
      - Install the 3D probe and register it (T9999)

  - id: op30
    title: Chuck the bar straight
    kind: align
    setup: setup2
    requires: [idle, homed, { probe_registered: 3d }]
    measure:
      routine: rotaryRunout
      params: { x: -100, y: -100, rapidDown: 20, maxDepth: 40, feed: 300 }
    error:
      magnitude: 0.5 * sqrt((h0 - h180)^2 + (h90 - h270)^2)
      angleDeg: deg(atan2(h90 - h270, h0 - h180))
      unit: mm
    instruction: "High side is at A {angle}°: tap it down by about {magnitude} mm, then re-measure."
    present: G0 A{angle}
    passIf:
      - { label: "runout ≤ 0.05 mm", expr: magnitude <= 0.05 }
    maxRounds: 6

  - id: op40
    title: Probe the bar axis and X0 (setup 2)
    kind: probe
    setup: setup2
    requires: [idle, homed, { probe_registered: 3d }, { op_passed: op30 }]
    plan:
      title: Axis height and free-face X0
      summary: Touch the top of the bar for the axis height (Z0 on the axis), then the free face for X0.
      steps:
        - { description: Retract Z to clearance, gcode: ["G90 G53 G0 Z-1"], risk: low }
        - { description: Move over the bar top at clearance, gcode: ["G90 G53 G0 X-100 Y-100"], risk: low }
        - { description: Rapid down 20 mm toward the bar, gcode: ["G90 G53 G0 Z-21"], risk: high, expect: Probe still above the bar }
        - { description: Probe down to the top of the bar, gcode: ["G38.2 Z-40 F150"], risk: high, capture: { kind: probe, name: top_z, axis: z } }
        - { description: "Set G55 Z so the axis is Z0 (top = +radius 16.265)", gcode: ["G10 L20 P2 Z16.265"], risk: medium }
        - { description: Back off 2 mm, gcode: ["G91 G0 Z2", "G90"], risk: low }
        - { description: Retract Z to clearance, gcode: ["G90 G53 G0 Z-1"], risk: low }
        - { description: Move right of the free face at clearance, gcode: ["G90 G53 G0 X-50 Y-100"], risk: low }
        - { description: Lower beside the free face (5 mm below the top), gcode: ["G90 G53 G0 Z-45"], risk: high, expect: "Probe is right of the face, below its top" }
        - { description: Probe -X to the free face, gcode: ["G38.2 X-20 F150"], risk: high, capture: { kind: probe, name: face_x, axis: x } }
        - { description: "Set G55 X0 at the face (tip radius 1 mm)", gcode: ["G10 L20 P2 X1"], risk: medium }
        - { description: Back off 2 mm in X, gcode: ["G91 G0 X2", "G90"], risk: low }
        - { description: Retract Z to clearance, gcode: ["G90 G53 G0 Z-1"], risk: low }
    outputs:
      axis_z: top_z - 16.265
      x0: face_x - 1
    labels:
      axis_z: Rotary axis height (machine Z)
      x0: Free face X (machine X)
    passIf:
      - { label: "axis height plausible", expr: "axis_z < -20 && axis_z > -100" }

  - id: op50
    title: Rough the stem
    kind: cut
    setup: setup2
    file: gcode/menorah-setup2-rough.nc
    requires: [idle, homed, { tool: 1 }, { op_passed: op40 }]
    expect:
      - { name: stem_d, where: "stem Ø, 13–16 mm from the free end", nominal: 20.60, tol: 0.03 }

  - id: op60
    title: Measure the rough stem
    kind: measure
    setup: setup2
    features:
      - { name: stem_d, where: "stem Ø with calipers, 13–16 mm from the free end", nominal: 20.60, tol: 0.03 }

  - id: op70
    title: Set the finish allowance
    kind: adjust
    setup: setup2
    changes:
      - { target: G55.Z, expr: "-(op60.stem_d - 20.60) / 2", label: "finish allowance (−Δ/2 per side)" }

  - id: op80
    title: Finish the stem
    kind: cut
    setup: setup2
    file: gcode/menorah-setup2-finish.nc
    requires: [idle, homed, { tool: 2 }]
    expect:
      - { name: stem_d, where: "stem Ø, 13–16 mm from the free end", nominal: 20.00, tol: 0.02 }
`;

export const DEMO_BRIEF = `# Menorah insert

## What it is for
A brass insert that presses into the menorah base. The stem is a press fit; the dish holds the candle.

## Material and stock
Brass bar, nominal Ø31.75. **Measured Ø32.53**: re-check every bar, preflight uses the measured size.

## Critical dimensions and tolerances
| Feature | Nominal | Tolerance | Why |
|---|---|---|---|
| Stem Ø (finish) | 20.00 | ±0.02 | Press fit into the base; don't go over |
| Stem Ø (after rough) | 20.60 | ±0.03 | Leaves 0.30/side for the finish |
| Dish depth | 6.0 | ±0.1 | Cosmetic |

## Datums
- Setup 1 (vise, G54): top of the bar, left end.
- Setup 2 (rotary, G55): rotary axis (Z0) and the free face (X0).

## 3D model
\`models/menorah-insert.stl\` (generated: Ø20 stem, 22 long, on a Ø32 × 8 flange with a 6 deep dish)
is drawn on the bed, slightly transparent so the toolpath shows through, and in the Part tab.
Where it sits is set by \`model:\` in \`part.yaml\` (the default) or in a setup in \`process.yaml\`:

\`\`\`yaml
model:
  file: models/menorah-insert.stl   # .stl .obj .glb .gltf .3mf .step .stp
  units: mm                         # mm (default) or inch
  transform:
    translate: { x: 0, y: 0, z: 0 } # where the model's origin goes (missing axes are 0)
    rotateDeg: { x: 0, y: 0, z: 0 } # X, then Y, then Z, about the model's origin
    origin: wcs                     # wcs (default): relative to the setup's work zero; machine: machine coords
\`\`\`

A bare path (\`model: models/menorah-insert.stl\`) means mm, no transform, at the work zero. Here the
model's origin is the free face on the axis, so in setup 2 (G55: X0 on the free face, Y0 Z0 on the
rotary axis) it needs no transform; it turns with A on the bed.

## What must not go wrong
- Setup 1 must not overwrite setup 2's zero (they own G54 and G55 respectively).
- Chuck runout over 0.05 mm makes the stem oval: align before probing.
- T2 has finished 0.13 under before: check the finish allowance against the rough measurement.
`;

export const DEMO_DECISIONS = `# Design decisions: menorah insert

- Stem Ø20.00 is a press fit into the base; don't go over. Finish from a measured rough, never blind.
- Rough leaves 0.30 mm per side so one finish pass with T2 cleans up.
- The dish is cut in setup 1 so setup 2 can grip on the round bar and reference the dish end.
`;

function placeholderGcode(name: string, wcs: string, tool: number, lines: string[]): string {
  return [
    `( ${name} : placeholder posted for the demo; replace with the real Studio/Fusion post )`,
    "G21 G90 G17",
    `${wcs}`,
    `T${tool} M6`,
    "M3 S12000",
    "M7",
    ...lines,
    "M5",
    "M9",
    "G53 G0 Z-1",
    "M2",
    "",
  ].join("\n");
}

export const DEMO_FILES: Record<string, string | Uint8Array> = {
  [DEMO_MODEL_PATH]: menorahInsertStl(),
  "PART.md": DEMO_BRIEF,
  "decisions.md": DEMO_DECISIONS,
  "process.yaml": DEMO_PROCESS_YAML,
  "gcode/menorah-setup1-dish-hole.nc": placeholderGcode("menorah-setup1-dish-hole", "G54", 1, ["G0 X10 Y10 Z5", "G1 Z-1 F200", "G2 X10 Y10 I5 J0 F600", "G0 Z5"]),
  "gcode/menorah-setup2-rough.nc": placeholderGcode("menorah-setup2-rough", "G55", 1, ["G0 X5 Z20", "G1 Z10.6 F300", "G1 X-30 A360 F800", "G0 Z20"]),
  "gcode/menorah-setup2-finish.nc": placeholderGcode("menorah-setup2-finish", "G55", 2, ["G0 X5 Z20", "G1 Z10.0 F200", "G1 X-30 A720 F600", "G0 Z20"]),
};

/** Create (or refresh) the demo part as a controller-owned local repo. */
export async function createDemoPart(parts: PartStore): Promise<PartDetail> {
  const existing = (await parts.list()).find((p) => p.slug === DEMO_PART_NAME);
  const id = existing?.id ?? (await parts.create(DEMO_PART_NAME)).id;
  await parts.commitFiles(id, { ...DEMO_FILES, "part.yaml": `name: Menorah insert\nslug: ${id}\nmaterial: brass (CW614N), bar Ø32.53 measured\nmodel: ${DEMO_MODEL_PATH}\n` }, "Demo: menorah insert process, brief and placeholder G-code");
  return parts.detail(id);
}
