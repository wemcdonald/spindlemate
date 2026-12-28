/**
 * The Z1's motion planner settings, for estimating run times (shaped like @spindlemate/gcode MotionLimits).
 * Values are the firmware defaults in MakeraZ1Firmware src/configZ1.default: default_seek_rate,
 * alpha/beta/gamma/delta_max_rate, acceleration, delta_acceleration, junction_deviation,
 * spindle.delay_on_s / delay_off_s; planner_queue_size is Conveyor.cpp's default. A machine whose
 * config.txt changes them will run at other speeds.
 *
 * toolChangeSec is measured, not configured: an automatic M6 (drop, pick, measure on the tool
 * setter) took about 30 s on fw 1.1.4. A manual tool change waits for the operator on top of it.
 *
 * With these, estimates of three PCB files (isolation, solder mask, drilling) came within
 * 6% of their real run times; rapids at 3000 mm/min with no acceleration had been 15-50% short.
 */
export const Z1_MOTION_LIMITS = {
  seekRate: 2000,
  maxRate: { x: 1200, y: 1200, z: 600, a: 3600 },
  acceleration: 150,
  aAcceleration: 360,
  junctionDeviation: 0.01,
  plannerQueue: 32,
  spindleOnSec: 8,
  spindleOffSec: 4,
  toolChangeSec: 30,
} as const;
