# Machine Config mockups (2026-12-04): the Z1's own config.txt in Settings.
# Run: python3 _build.py  (writes the .html files), then render with headless Chrome.
# Values are Makera's configZ1.default; the real page shows what the Z1 reports.
import pathlib, sys

HERE = pathlib.Path(__file__).parent
sys.path.insert(0, str(HERE.parent / "settings"))
from _parts import ICON, top  # noqa: E402

ICON["z1cfg"] = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>'
LOCK = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>'
WARN = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h0"/></svg>'

SECTIONS = [("copilot", "Copilot", "Opus 5.5", ""), ("machine", "Machine", "connected", ""), ("z1cfg", "Z1 config", "2 unsaved", "warn"), ("safety", "Safety", "", ""), ("rotary", "4th axis", "fitted", ""), ("camera", "Camera", "800×600", ""), ("features", "Features", "", ""), ("access", "Access", "no password", "warn")]


def nav(active):
    out = [f'<div class="back">{ICON["back"]} Back to the machine</div>', "<h2>Settings</h2>"]
    for k, name, st, cls in SECTIONS:
        s = f'<span class="st {cls}">{st}</span>' if st else ""
        out.append(f'<a class="{"on" if k == active else ""}">{ICON[k]}{name}{s}</a>')
    return '<nav class="nav">' + "\n".join(out) + "</nav>"


def page(title, body):
    return f"""<!doctype html>
<html lang="en" data-theme="dark">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{title}</title><link rel="stylesheet" href="../settings/settings.css" /><link rel="stylesheet" href="mc.css" />
<script>const t = new URLSearchParams(location.search).get("theme"); if (t) document.documentElement.dataset.theme = t; if (new URLSearchParams(location.search).get("tall")) document.documentElement.classList.add("tall");</script>
</head><body>{body}</body></html>
"""


def row(name, key, val, unit="", default=None, rng="", state="", note="", locked=False, kind="num"):
    """One setting: name + key, value box, unit, Makera default / range."""
    d = default if default is not None else val
    if kind == "toggle":
        box = f'<span class="tog {"on" if val == "on" else ""}"><i></i></span><span class="tv">{val}</span>'
    elif kind == "select":
        box = f'<span class="sel">{val}{ICON["down"]}</span>'
    else:
        box = f'<span class="val {"lock" if locked else ""}">{val}</span><span class="unit">{unit}</span>'
    meta = []
    if d != val:
        meta.append(f'<span class="was">was {d}</span>')
    if rng:
        meta.append(f"<span>{rng}</span>")
    if d == val:
        meta.append('<span class="faint">Makera default</span>')
    n = f'<div class="rn"><b>{name}</b><code>{key}</code>{f"<small>{note}</small>" if note else ""}</div>'
    return f'<div class="r {state}">{n}<div class="rv">{box}</div><div class="rm">{"".join(meta)}</div></div>'


EVERYDAY = "".join([
    row("Camera stream size", "mainboard.video_stream_framesize", "800×600 (SVGA)", kind="select", note="Live picture in this app"),
    row("Time-lapse size", "mainboard.video_rec_framesize", "800×600 (SVGA)", kind="select", note="Recordings on the Z1's card"),
    row("Light on at start", "switch.light.startup_state", "on", kind="toggle"),
    row("Light brightness", "light.ledBrightness", "40", "%", default="15", rng="0–100", state="chg"),
    row("Light off when idle after", "light.turn_off_min", "0", "min", rng="0 = never"),
    row("Vacuum power", "switch.vacuum.default_on_value", "80", "%", rng="50–100"),
    row("Stop when the cover opens", "stop_on_cover_open", "off", kind="toggle"),
    row("Sleep when idle", "power.auto_sleep", "off", kind="toggle"),
    row("Machine name", "wifi.machine_name", "Makera_Z1_012189", kind="text"),
])

CAREFUL = "".join([
    row("Default feed (no F given)", "default_feed_rate", "1000", "mm/min", rng="100–3000"),
    row("Rapid (G0) speed", "default_seek_rate", "2000", "mm/min", rng="300–3000"),
    row("X / Y max speed", "alpha_max_rate · beta_max_rate", "1500", "mm/min", default="1200", rng="Makera tested to 1200", state="chg warn", note="Above Makera's value: lost steps or a stall"),
    row("Z max speed", "gamma_max_rate", "600", "mm/min", rng="100–600"),
    row("A max speed", "delta_max_rate", "3600", "°/min", rng="360–3600"),
    row("X / Y / Z acceleration", "acceleration", "150", "mm/s²", rng="50–300"),
    row("Probe, fast", "zprobe.fast_feedrate", "5", "mm/s", rng="1–10"),
    row("Probe, slow", "zprobe.slow_feedrate", "1.5", "mm/s", rng="0.5–3"),
    row("Soft limits", "soft_endstop.enable", "off", kind="toggle", note="Stops moves past the minimums below"),
])

DANGER = "".join([
    row("Anchor 1", "coordinate.anchor1_x · _y", "−192.4, −194.3", "mm", locked=True),
    row("Tool rack (tool 6)", "coordinate.toolrack_offset_x · _y", "48.78, 179.74", "mm", locked=True),
    row("Tool rack Z", "coordinate.toolrack_z", "−108", "mm", locked=True),
    row("Rotary module offset", "coordinate.rotation_offset_x · _y · _z", "12.0, 85.5, 23.0", "mm", locked=True),
    row("Clearance position", "coordinate.clearance_x · _y · _z", "−11.6, −14.6, −1.0", "mm", locked=True),
    row("ATC safe Z, holding a tool", "atc.safe_z_mm", "−20", "mm", locked=True),
])


def card(title, cls, why, body, extra=""):
    return f'<div class="card mc {cls}"><div class="ch"><h3>{title}</h3>{extra}</div><p class="why">{why}</p><div class="rows">{body}</div></div>'


HEAD = f"""<div class="sec-h"><h1>Z1 config</h1><span class="chip ok">{ICON["check"]} read 09:52 · Idle</span></div>
<p class="sec-p">The Z1's own settings, in config.txt on its SD card. Makera's apps read the same file.</p>
<div class="banner">{WARN}<div><b>Changes go into the machine, not this app.</b> A wrong position or speed can drive the spindle into the tool rack, an anchor or the rotary chuck.
Each save: only while Idle · a copy of config.txt is kept first · read back to check · most take effect after the Z1 restarts.</div></div>"""

BAR = f"""<div class="savebar"><span><b>2 changes</b> not saved yet · Light brightness, X / Y max speed</span><span class="sp"></span><button class="ghost">Discard</button><button class="primary">Review and save on the Z1</button></div>"""

BACKUPS = f"""<div class="card"><h3>Copies of config.txt</h3><p class="why">Kept on this server before every change. Restore puts the whole file back (with its own copy first).</p>
<div class="bk"><span class="mono">Today 09:41</span><span class="dim">before Camera stream size 11 → 13</span><span class="sp"></span><button class="sm">Compare</button><button class="sm">Restore</button></div>
<div class="bk"><span class="mono">Dec 2 18:12</span><span class="dim">first read (as it came from Makera)</span><span class="sp"></span><button class="sm">Compare</button><button class="sm">Restore</button></div></div>
<div class="adv">{ICON["chev"]} Not shown: pins, steps per mm, endstops, spindle and temperature control (the hardware part of the file). Change those only with Makera's help.</div>"""

A = page("Z1 config A · By risk", f"""<div class="app">{top()}
  <div class="set set-a">{nav("z1cfg")}
    <main class="main"><div class="main-in">{HEAD}
      {card("Everyday", "ok", "Comfort settings. Safe to try; change back any time.", EVERYDAY)}
      {card("Speeds and limits", "careful", "Each value has a range. Outside Makera's tested value you get a warning, not a block.", CAREFUL, '<span class="chip warn">Careful</span>')}
      {card("Positions of the Z1's own parts", "danger", "Where the anchors, tool rack, rotary module and clearance point are. The Z1 moves to these at full speed during homing and tool changes. Locked until you unlock this card.", DANGER, f'<span class="chip bad">Danger</span><span class="sp"></span><button class="sm">{LOCK} Unlock to edit</button>')}
      {BACKUPS}
    </div>{BAR}</main>
  </div></div>""")


# ---- B: Makera's own groups, a risk mark on every row ----
def brow(name, key, val, unit, risk, state=""):
    mark = {"ok": "", "careful": '<span class="rk careful" title="Careful"></span>', "danger": f'<span class="rk danger" title="Danger">{LOCK}</span>'}[risk]
    return f'<div class="r {state} {"lockrow" if risk == "danger" else ""}"><div class="rn">{mark}<b>{name}</b><code>{key}</code></div><div class="rv"><span class="val {"lock" if risk == "danger" else ""}">{val}</span><span class="unit">{unit}</span></div><div class="rm"><span class="faint">Makera {val}</span></div></div>'


def group(name, n, rows, open_=True):
    return f'<div class="grp {"open" if open_ else ""}"><div class="gh">{ICON["down"] if open_ else ICON["chev"]}<b>{name}</b><span class="faint">{n} settings</span></div>{"<div class=rows>" + rows + "</div>" if open_ else ""}</div>'


B = page("Z1 config B · Makera's groups", f"""<div class="app">{top()}
  <div class="set set-a">{nav("z1cfg")}
    <main class="main"><div class="main-in">{HEAD}
      <div class="find2">{ICON["search"]} Find a setting <span class="sp"></span><span class="legend"><span class="rk careful"></span> careful <span class="rk danger">{LOCK}</span> danger, unlock per row</span></div>
      {group("Basic", 9, brow("Light brightness", "light.ledBrightness", "15", "%", "ok") + brow("Vacuum power", "switch.vacuum.default_on_value", "80", "%", "ok") + brow("Camera stream size", "mainboard.video_stream_framesize", "800×600", "", "ok") + brow("Stop when the cover opens", "stop_on_cover_open", "off", "", "careful"))}
      {group("Coordinates", 17, brow("Anchor 1", "coordinate.anchor1_x · _y", "−192.4, −194.3", "mm", "danger") + brow("Tool rack (tool 6)", "coordinate.toolrack_offset_x · _y", "48.78, 179.74", "mm", "danger") + brow("Work area", "coordinate.worksize_x · _y", "300, 200", "mm", "careful"))}
      {group("Motion", 10, brow("X / Y max speed", "alpha_max_rate · beta_max_rate", "1200", "mm/min", "careful") + brow("Acceleration", "acceleration", "150", "mm/s²", "careful"))}
      {group("Soft limits", 4, "", False)}
      {group("ATC", 13, "", False)}
      {group("Laser", 8, "", False)}
      {group("Z-probe", 2, "", False)}
    </div></main>
  </div></div>""")


# ---- C: the review before saving ----
C = page("Z1 config C · Review and save", f"""<div class="app">{top()}
  <div class="set set-a">{nav("z1cfg")}
    <main class="main dimmed"><div class="main-in">{HEAD}{card("Everyday", "ok", "", EVERYDAY)}</div></main>
  </div>
  <div class="sheet" role="dialog" aria-label="Save on the Z1">
    <h2>Save 3 changes on the Z1?</h2>
    <p class="dim">The Z1 is Idle. A copy of config.txt is saved on this server first, then each value is written and read back.</p>
    <div class="cg ok"><b>Light brightness</b><span class="mono">15 → 40 %</span><span class="faint">Everyday</span></div>
    <div class="cg careful"><b>X / Y max speed</b><span class="mono">1200 → 1500 mm/min</span><span class="why2">{WARN} Above the speed Makera tested. Too fast for the stepper drivers and the Z1 loses position without telling you: the next cut lands in the wrong place.</span></div>
    <div class="cg danger"><b>Tool rack Z</b><span class="mono">−108 → −106.5 mm</span>
      <span class="why2">{WARN} The Z1 lowers the spindle to this height in the tool rack at every tool change. Too low and it drives the collet into the rack. Check it with the tool-rack check after the restart, before the next tool change.</span>
      <label class="typed">Type the new value to confirm <span class="in">−106.5</span></label></div>
    <label class="ck"><span class="box on">{ICON["check"]}</span> Restart the Z1 after saving (about 30 s; the link drops and comes back)</label>
    <div class="acts"><button class="ghost">Back</button><span class="sp"></span><button class="primary danger">Save 3 changes and restart</button></div>
    <p class="faint small">The copilot can read these and suggest a change, but only you can save one.</p>
  </div></div>""")

for name, html in [("a-by-risk", A), ("b-makera-groups", B), ("c-review", C)]:
    (HERE / f"{name}.html").write_text(html)
print("ok")
