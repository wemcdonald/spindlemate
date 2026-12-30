# Part repo format

A **Part** is one thing you make, such as a menorah insert or a bracket. Each Part is a git repo.
The controller reads the repo to show the Part: its brief, its files and 3D model, and the
**process**, which is the list of steps that makes one piece. It also writes to the repo: facts it
learns during runs, and edits you make to the steps.

This document covers everything the controller reads from a Part repo and how to write each file.
The code is the final authority. Where this document and the code disagree, the code wins:

| What | Defined in |
|---|---|
| TypeScript types (Part, Setup, Op, Requirement, ...) | `packages/protocol/src/project.ts` |
| `process.yaml` schema, shorthands, defaults and checks | `packages/server/src/projects/process.ts` |
| `part.yaml` schema, default paths, git handling, `facts.md` | `packages/server/src/projects/parts.ts` |
| `model:` (3D model placement) | `packages/server/src/projects/model.ts` |
| Expression language | `packages/server/src/projects/expr.ts` |
| Built-in probe routines and their settings | `packages/server/src/routines.ts`, `packages/server/src/projects/routineParams.ts` |
| Inline probe plans (steps, captures) | `planInputSchema` in `packages/server/src/copilot/tools.ts` |
| G-code header tool lines | `parseGcodeTools` in `packages/protocol/src/cuttingTools.ts` |

A complete, working example is the demo Part, `data/parts/menorah-insert/`, which
`packages/server/src/projects/demo.ts` creates.

## Vocabulary

- **Part**: the repo. One thing you make.
- **Process**: how to make one piece of the Part. A list of setups and steps, in `process.yaml`.
- **Setup**: one way the stock is held, such as "vise" or "rotary chuck". A setup owns a work
  origin (WCS slot) and can describe the stock and the 3D model as they sit in it.
- **Step** (`op` in the files): one thing to do, such as cutting a G-code file, probing, a checklist
  for a person, or a measurement. Steps run in order.
- **Run**: making N pieces with a process. Each piece gets a **traveler**, a record of every step
  with its values, measurements and the exact file that was cut. Runs live in the controller's
  database, not in the repo.
- **Value**: a named number that a step produces, such as a probe touch, a measurement or a
  computed output. Later steps use values in expressions. Values belong to one piece.

## Repo layout

```
<slug>/
  part.yaml          required: name and optional settings
  PART.md            brief: what the part is for, critical dimensions, datums
  decisions.md       design decisions log, newest first
  facts.md           facts learned in runs (the controller appends to it)
  process.yaml       setups and steps
  gcode/             G-code files
    setup1-face.nc
  models/            3D models
    part.stl
```

Only `part.yaml` is required. The controller finds the other files by their default names, and
`part.yaml` can point to other paths. Any other files in the repo (CAD, drawings, photos, notes) are
listed in the Part's file list by kind:

| Kind | Extensions |
|---|---|
| G-code | `.nc` `.gcode` `.ngc` `.tap` `.cnc` |
| CAD | `.step` `.stp` `.stl` `.glb` `.gltf` `.f3d` `.f3z` `.scad` `.dxf` `.3mf` `.obj` `.iges` `.igs` `.py` `.FCStd` |
| Document | `.md` `.txt` `.pdf` `.yaml` `.yml` `.json` `.csv` |
| Image | `.png` `.jpg` `.jpeg` `.gif` `.svg` `.webp` `.heic` |

The controller lists at most 2000 files. All paths in the files are relative to the repo root, use
`/`, and must stay inside the repo: no leading `/`, no `..`, nothing in `.git`.

## Git and branches

- The controller keeps Parts under `data/parts/<slug>/` (set by `PARTS_DIR`).
- A Part is either created in the controller (a new local repo with starter files) or imported
  from a git URL or a local path. An imported Part tracks one upstream branch (default: the
  remote's HEAD).
- The working copy is always on a local branch named `controller`. The controller commits facts
  and step edits there and pushes it to `origin/controller`. It never force-pushes.
- Pulling shows what would change first: the commits, the changed files, and any step in an active
  run whose file would change. A pull fast-forwards when it can and merges otherwise. It is refused
  when the merge would conflict, when the working copy has uncommitted changes, or when it would
  change the file of a step that is running.
- So that upstream work and the controller's commits merge cleanly: edit `process.yaml` in one
  place at a time, and don't rewrite `facts.md` upstream. Adding lines to it is fine.

## part.yaml

```yaml
name: Menorah insert                     # required
slug: menorah-insert                     # optional; the directory name under data/parts
material: brass (CW614N), bar Ø32.53 measured
model: models/menorah-insert.stl         # optional default 3D model, see "3D models"
# Optional, only when your files aren't at the default paths:
brief: PART.md
decisions: decisions.md
process: process.yaml
gcode: ["gcode/**/*.nc"]                 # one glob or a list
```

| Field | Default | Notes |
|---|---|---|
| `name` | required | Shown everywhere. |
| `slug` | the directory name | Lowercase letters, digits and `-`, at most 48 characters. |
| `material` | none | Free text. The copilot reads it. |
| `brief` | `PART.md` | Markdown. |
| `decisions` | `decisions.md` | Markdown. |
| `process` | `process.yaml` | One process per Part. |
| `gcode` | `gcode/**/*.nc`, `**/*.nc`, `**/*.gcode`, `**/*.ngc`, `**/*.tap` | Globs: `*` is any characters except `/`, `**/` is any number of folders, `?` is one character. |
| `model` | none | See "3D models". A bad `model:` entry is ignored, and the rest of the file still loads. |

## PART.md (the brief)

Free Markdown for people and for the copilot. The starter brief has these sections, and they are a
good shape to follow:

```markdown
# <name>

## What it is for
(Where it goes, what it mates with.)

## Material and stock

## Critical dimensions and tolerances
| Feature | Nominal | Tolerance | Why |
|---|---|---|---|

## Datums

## What must not go wrong
```

## decisions.md

Free Markdown: why each feature is the way it is, newest first. The copilot reads it before it
suggests a change, so it doesn't undo a decision made for a reason.

## facts.md

Things learned while making the Part, such as "T2 cuts 0.02 mm undersize" or "the rotary chuck
needs a shim on jaw 3". The controller appends one line per fact and commits it. Its format:

```markdown
# Learned facts: Menorah insert

Written back by the controller after runs (tool biases, fixture quirks). One per line.

- 2026-11-30T14:02:11.000Z [run] (tool:T2, feature:stem_d) T2 finishes the stem 0.02 mm undersize <!-- fact:a1b2c3 -->
```

- The fields, in order, are: the ISO time; the source in brackets (`copilot`, `ui`, `mcp` or `run`);
  optional comma-separated tags in parentheses; the text; and an optional id comment.
- Tags look like `tool:T2`, `fixture:rotary` or `feature:stem_d`.
- A line you add by hand only needs to start with `- `. The controller keeps it as a fact with no
  time or tags.

## G-code files

- G-code files can be anywhere that the `gcode` globs match. `gcode/` is the convention.
- A `cut` step names its file by repo path, for example `file: gcode/setup1-face.nc`.
- When a run starts, the process version is pinned to the commit and to the MD5 of each file. A run
  cuts the file as it was at that commit. Each traveler records the path, MD5 and commit that ran.

### Tool lines in the header

The controller reads the tools a file uses from comment lines in its first 400 lines. It checks
them against your cutting-tool list and warns before Run when you have none of a tool. Three forms
are understood:

```gcode
;@MKR|TOOL|number=1|id=112131605017|name=6*17mm Flat End(Metal)|type=Flat End|diameter=6|cornerradius=0
(T1 D=6. CR=0. - flat end mill)
; T2 D5 R2.5 ball 6mm shank
```

- The first form is what Makera Studio writes. `id` is Makera's catalog number, which matches
  exactly.
- The second form is what Fusion writes.
- The third is a hand-written line. It has to start `T<number>` then `D<diameter>`, with `-`, a
  space or `=` between parts. `CR` or `R` gives the corner radius.
- The cutter type comes from words in the line: `ball`, `bull`, `chamfer`, `thread`, `drill`,
  `corn`, `v-bit` or `engrav...`, and `flat`, `end mill` or `square`.
- With no Makera id, a tool matches your list by type and by diameter within 0.05 mm. A line with
  no type word matches any type of that diameter.

## 3D models

`model:` can be in `part.yaml` (the default for every setup) or in a setup (only that setup). It is
either a bare path or the full form:

```yaml
model: models/insert.stl

model:
  file: models/insert.stl        # .stl .obj .glb .gltf .3mf .step .stp
  units: mm                      # mm (default) or inch
  transform:
    translate: { x: 0, y: 0, z: 0 }   # missing axes are 0
    rotateDeg: { x: 0, y: 90, z: 0 }  # about the model origin: X first, then Y, then Z
    origin: wcs                  # wcs (default): model 0,0,0 is the setup's work zero
                                 # machine: model 0,0,0 is machine 0,0,0
```

In a rotary setup the model turns with the A axis.

## process.yaml

```yaml
id: main                 # optional, default main; letters, digits and _
name: Menorah insert     # required
setups: [...]            # optional list
ops: [...]               # required, at least one step
```

Saving from the controller rewrites the file in canonical form. It drops defaults and empty lists,
and it may reorder keys. Comments are not kept, apart from the header line the controller writes.

### Ids

Setup ids, step ids, value names and feature names must be letters, digits and `_`, starting with a
letter or `_`, so that expressions can use them: `op10`, `stem_d`, `top_z`. Each setup id and each
step id must be unique. Ids don't show in the app: steps are numbered by where they are, "A1, A2, B1"
(setup letter, then the count in that setup), or "Step 1, Step 2" when there is one setup.

### Setups

```yaml
setups:
  - id: setup1
    name: "Setup 1: vise"        # default: the id
    wcs: G54                     # required: G54 to G59
    fixture: vise                # optional free text
    clearanceZ: -1               # optional machine Z for safe XY moves; 0 or below
    model: models/part.stl       # optional; overrides part.yaml's model for this setup
    stock:                       # optional: the stock as measured, in machine coordinates
      kind: box
      min: { x: -120, y: -110, z: -48 }
      max: { x: -40, y: -90, z: -40 }
  - id: setup2
    wcs: G55
    stock:
      kind: cylinder
      axis: a                    # x, y or a
      diameter: 32.53
      length: 80
      origin: { x: -140, y: -100, z: -56.265 }
```

- Each setup should have its own WCS slot, so that one setup can't cut on another setup's zero.
- Two setups can share a slot only when the later setup zeroes the slot itself, with a probe or
  adjust step, before its first cut. Otherwise the process is rejected.
- On the Z1, machine Z is 0 at the top of travel and negative below it, so `clearanceZ` is 0 or
  below.

### Fields every step has

```yaml
- id: op10                       # required
  title: Face the top            # required, short
  kind: cut                      # required: cut, probe, manual, measure, adjust, align or check
  label: "A 40"                  # optional: a name your own notes use. Kept, but the app shows the number by position
  setup: setup1                  # optional; the setup this step runs in
  notes: Deburr before moving.   # optional, shown with the step
  requires: [...]                # optional: what must be true before it starts
  passIf: [...]                  # optional: checks that decide pass or fail
  labels:                        # optional: plain names for the values this step makes
    top_z: Bar top Z (machine)
```

**`requires`.** The controller checks these live, and Start stays disabled with the reason until
they pass. Each item is one of:

```yaml
requires:
  - idle
  - homed
  - preflight_passed
  - tool: 1                      # this tool is in the spindle
  - probe_registered: 3d         # 3d (T9999) or wired (T0) probe is the active tool, signal check passed
  - wcs_active: G54
  - op_passed: op04              # an earlier step passed on this piece
```

The long form `{ kind: tool, tool: 1 }` also works. `op_passed` must name an earlier step.

**`passIf`.** Each item is an expression that must be true over this step's values. Use a bare
string, or `label` plus `expr` for a readable name:

```yaml
passIf:
  - runout <= 0.05
  - label: Touches look like a Ø32.5 bar
    expr: (y_plus - y_minus) > 10 && (y_plus - y_minus) < 32
```

When a check fails, the person chooses to retry, to override with a reason, or to scrap the piece.

### Step kinds

#### `cut`: run a G-code file

A person always starts a cut. The controller runs a preflight first, selects the setup's WCS,
uploads the file and plays it.

```yaml
- id: op50
  title: Rough the stem
  kind: cut
  setup: setup2
  requires: [idle, homed, { tool: 1 }, { op_passed: op40 }]
  file: gcode/setup2-rough.nc    # required, a repo path
  segment: { from: 1, to: 400 }  # optional line range inside the file
  expect:                        # optional: features that should hold after this cut
    - name: stem_d
      where: stem Ø, 13–16 mm from the free end
      nominal: 20.6
      tol: 0.03
  stores:                        # optional: values the file leaves in work origin slots
    crown_z:
      label: Crown height at X55, A0°
      from: G59.Z                # G54 to G59 or G59.1 to G59.3, then .X .Y .Z .A or .B
```

`expect` features are offered in the next `measure` step. `stores` is for G-code that probes
and writes the result into a work origin. The controller reads the slots with `$#` when the file
ends, and the values become this step's values.

#### `probe`: run a probing plan

Use either a built-in routine or your own moves, never both.

```yaml
- id: op30
  title: Probe the bar top
  kind: probe
  setup: setup1
  requires: [idle, homed, { probe_registered: 3d }]
  routine: probeZ
  params: { x: -80, y: -100, maxDepth: 30, zeroWcs: G54 }
  outputs:                       # optional: computed values, as expressions
    stock_top: topZ
  passIf: [ "topZ > -60" ]
```

The built-in routines are listed below. Settings marked `?` are optional. A setting can be a
number or an expression over earlier steps' values, such as `op04.center_x + 5`.

| Routine | What it does | Settings | Values it captures |
|---|---|---|---|
| `probeZ` | Probes down to a surface, and optionally zeroes Z of a WCS there | `x?` `y?` `rapidDown?` `maxDepth` `feed?` `zeroWcs?` `clearanceZ?` | `topZ` |
| `stockLength` | Probes the top of a part that stands on a known reference | the `probeZ` settings plus `referenceZ` | `topZ`. Length is `topZ - referenceZ`; compute it in `outputs`. |
| `cornerXY` | Probes the left face (+X) and the front face (+Y) | `cornerX` `cornerY` `topZ` `depth?` `standoff?` `maxTravel?` `feed?` `tipRadius?` `zeroWcs?` `clearanceZ?` | `leftX` `frontY` |
| `centerXY` | Four side touches on a round boss or bore | `kind` (`boss` or `bore`) `x` `y` `diameter` `topZ` `depth?` `standoff?` `maxTravel?` `feed?` `tipRadius?` `clearanceZ?` | `xMinus` `xPlus` `yMinus` `yPlus` |
| `rotaryRunout` | Touches the top of a bar at several A angles | `x` `y` `angles?` (default 0, 90, 180, 270) `rapidDown?` `maxDepth` `feed?` `clearanceZ?` | `h0` `h90` `h180` `h270` (`h<angle>`, with `.` written as `_`) |

Notes on the routines:

- Coordinates in the settings are machine coordinates.
- `zeroWcs` takes a slot name such as `G54`, or `wcs` for the step's own setup slot.
- When `clearanceZ` is not given, it comes from the setup.
- Every routine first checks that the probe is registered, and every descent asks before it moves.

**Your own moves (`plan:`).** These go through the same safety classifier as the copilot's plans:

```yaml
  plan:
    title: Bar top and centre
    summary: Touch the top for Z0, then both sides in Y.
    steps:
      - description: Probe down up to 20 mm to the bar top.
        gcode: [G91, G38.2 Z-20 F150, G90]
        risk: high                       # optional guess: low, medium or high; the classifier decides
        confirmPrompt: Is the probe over the bar, 5–10 mm above it?
        capture: { kind: probe, name: top_z, axis: z }
      - description: Push the tip to check the probe.
        gcode: []
        waitFor: Push the probe tip and hold it, then press Continue
```

Each step needs `description`, and either `gcode` lines or `waitFor` (a pause until the person
presses Continue). Optional fields are `risk`, `expect`, `confirmPrompt`, `waitFor` and `capture`.
A capture can be one of:

- `{ kind: probe, name, axis: x|y|z }`: the last probe contact on that axis, in machine coordinates.
- `{ kind: position, name, frame: machine|work }`: the position after the step.
- `{ kind: wcs, name, wcs: G54 }`: the offsets of a WCS after the step.

G-code lines and descriptions can contain `{expression}` placeholders, which are filled from values
before the step is sent, for example `G0 X{op04.center_x}`.

#### `manual`: a checklist for a person

```yaml
- id: op20
  title: Move the bar to the rotary chuck
  kind: manual
  checklist:                     # required, at least one item
    - Blow off chips; deburr the hole
    - Chuck the bar with the dish face out
```

#### `measure`: a person enters measurements

```yaml
- id: op60
  title: Measure the rough stem
  kind: measure
  features:                      # required, at least one
    - name: stem_d               # becomes the value op60.stem_d
      where: stem Ø with calipers, 13–16 mm from the free end
      nominal: 20.6
      tol: 0.03                  # ±; or give both tolMinus and tolPlus
      unit: mm                   # mm (default) or deg
```

A feature is in tolerance when it is between `nominal - tolMinus` and `nominal + tolPlus`.

#### `adjust`: change an offset from values

The controller works out the change and shows it as a diff. A person approves it before it is
applied, and the change is written to the journal.

```yaml
- id: op70
  title: Set the finish allowance
  kind: adjust
  setup: setup2
  changes:                       # required, at least one
    - target: G55.Z              # add the result to G55 Z
      expr: -(op60.stem_d - 20.60) / 2
      label: finish allowance (−Δ/2 per side)
    - target: set:G54.X          # set:  the result is the new value, not an amount to add
      expr: op04.center_x
```

- `target` is `G54.X` to `G59.Z`, or `wcs.X`/`wcs.Y`/`wcs.Z` for the setup's own slot. Put `set:` in
  front to set the value instead of adding to it.
- Any other target name, such as `allowance`, makes a value of this step and does not change an
  offset.
- One adjust step can change one WCS slot only. A change of more than 50 mm is refused.

#### `align`: a measure-and-adjust loop with a person

Each round, the controller runs the measuring moves and computes the error. If the error fails
`passIf`, it tells the person what to adjust, and the person adjusts and runs another round. The
loop stops when `passIf` passes or the person stops it.

```yaml
- id: op30
  title: Chuck the bar straight
  kind: align
  setup: setup2
  requires: [idle, homed, { probe_registered: 3d }]
  passIf: [ "magnitude <= 0.05" ]
  measure:                       # routine + params, or plan (exactly one)
    routine: rotaryRunout
    params: { x: -100, y: -100, rapidDown: 20, maxDepth: 40, feed: 300 }
  error:
    magnitude: 0.5 * sqrt((h0 - h180)^2 + (h90 - h270)^2)
    angleDeg: deg(atan2(h90 - h270, h0 - h180))    # optional
    unit: mm                     # mm (default) or deg
  instruction: "High side is at A {angle}°: tap it down by about {magnitude} mm, then re-measure."
  present: G0 A{angle}           # optional move that shows the person where to adjust
  maxRounds: 6                   # 1 to 50, default 5
```

Each round has the round's captures as values, plus `magnitude` (also named `amount`) and
`angle`, which is set when `angleDeg` is given. Use these in `passIf`, `instruction` and `present`.

#### `check`: a yes/no question

```yaml
- id: op90
  title: Chips cleared from the vise
  kind: check
  question: Is the vise clear of chips?
  method: human                  # human (default) or camera (camera + AI)
```

### Expressions

Expressions are used in `passIf`, `outputs`, `changes`, `error`, routine settings and `{...}`
placeholders. The language is small and runs in a sandbox: there is no `eval`.

| | |
|---|---|
| Numbers | `1` `0.05` `.5` `1e-3` |
| This step's values | `top_z` `h0` `magnitude` |
| Another step's value on the same piece | `op04.center_x` |
| Arithmetic | `+ - * /`, `^` (power), unary `-`, parentheses |
| Comparisons (1 or 0) | `< <= > >= == !=` |
| Logic (1 or 0) | `&& \|\| !` |
| Functions | `sqrt abs min max avg atan2 deg rad sin cos tan hypot pow round floor ceil` |
| Constants | `pi` |

- A step can only use values from steps that come before it. A reference to a later step or to a
  missing step is rejected when the process loads.
- `round(x, 2)` rounds to 2 decimals.
- Trig functions work in radians. Use `deg()` and `rad()` to convert.
- An expression can be at most 2000 characters.

Where values come from:

| Step kind | Its values |
|---|---|
| `probe` | Its captures, plus its `outputs` |
| `align` | The last round's captures, plus `magnitude`, `amount` and `angle` |
| `measure` | One value per feature, by `name` |
| `cut` | Its `stores` |
| `adjust` | Targets that aren't offsets |

### Checks when the process loads and saves

The controller rejects a process, and lists each problem in plain words with the step it is in,
when any of these is true:

- The YAML doesn't parse, or a field has the wrong type or a value it doesn't know.
- There are duplicate setup ids or step ids, or a step names a setup that doesn't exist.
- Two setups share a WCS slot and the later one never zeroes it before its first cut.
- An expression doesn't parse, or uses a value from a step that is later or doesn't exist.
- `op_passed` names a step that is later or doesn't exist.
- A `cut` file path leaves the repo, or a `segment` ends before it starts.
- A `probe` step, or an `align` step's `measure`, gives both `routine` and `plan`, or neither.
- A feature has no tolerance.
- When saved: a routine name is unknown, or a routine has a setting it doesn't take, or is missing
  one it needs.

### Versions

Each time the process content changes, or the MD5 of a file it cuts changes, the controller records
a new process version. A run stays on its version, and reads files at that version's commit, until
a person moves it to a newer version. You can push changes while a run is going without changing
what that run cuts.

## Minimal Part

```yaml
# part.yaml
name: Test bracket
material: 6061 aluminium plate, 6 mm
```

```yaml
# process.yaml
name: Test bracket
setups:
  - id: setup1
    name: Vise
    wcs: G54
ops:
  - id: op10
    title: Clamp the plate
    kind: manual
    setup: setup1
    checklist: [Plate in the vise, 2 mm above the jaws]
  - id: op20
    title: Cut the outline
    kind: cut
    setup: setup1
    requires: [idle, homed, { tool: 1 }, { op_passed: op10 }]
    file: gcode/outline.nc
```

Add `gcode/outline.nc` and commit. The Part is then ready to import.
