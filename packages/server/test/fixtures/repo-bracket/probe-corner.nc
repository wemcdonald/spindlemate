; probe-corner: find the front-left corner and top of the blank, set G54 X0 Y0 Z0 there.
; Start with the 3D probe about 5 mm above the front-left corner (jog there first).
G90 G21
G91
; Touch the top of the blank
G38.2 Z-10 F150
G10 L20 P1 Z0
G0 Z3
G0 X-8
G0 Z-6
; Touch the left face
G38.2 X10 F150
G10 L20 P1 X1
G0 X-2
G0 Z6
G0 X10 Y-8
G0 Z-6
; Touch the front face
G38.2 Y10 F150
G10 L20 P1 Y1
G0 Y-2
G0 Z10
G90
