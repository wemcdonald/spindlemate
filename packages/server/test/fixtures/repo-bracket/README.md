# Bracket

A small two-setup bracket in 6061, from 80 × 60 × 8 stock.

## Files

- `bracket-op1-profile.nc`, `bracket-op2-face.nc`, `bracket-op2-finish.nc`: Makera CAM output.
- `probe-corner.nc`: sets G54 from the front-left corner and top.
- `bracket.step`: the model.

## Making one
Clamp the blank in the vise, 5 mm above the jaws.
Probe the front-left corner and top (probe-corner.nc).
Run op1. Swap to the drill when it asks.
Flip it onto the 4 mm parallels, tap it down.
Touch off the top again, run op2-face.
Should be 6.00. Lower Z by half of what's over, run op2-finish.
Deburr, bag.

## Notes

Keep the parallels clean.
