# Cutting-tool inventory mockups (2026-12-05).
# Run: python3 _build.py  (writes the .html files), then screenshot them.
# Cutter names, sizes and feeds are from Makera Studio's makera_library.db on this Mac.
import pathlib

HERE = pathlib.Path(__file__).parent
# Take the shared icons and top bar from the settings mockups without running that file's page writer.
src = (HERE.parent / "settings" / "_parts.py").read_text()
ns: dict = {}
exec(src.split("\nA = page(")[0], ns)
ICON, top = ns["ICON"], ns["top"]

ICON["tools"] = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 3h6v4l-1 2v12h-4V9L9 7z"/><path d="M10 13l4-2M10 17l4-2"/></svg>'
PLUS = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 5v14M5 12h14"/></svg>'
WARN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h0"/></svg>'
X = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6 6 18"/></svg>'

SECTIONS = [("copilot", "Copilot", "Opus 5.5", ""), ("machine", "Machine", "connected", ""), ("tools", "Cutting tools", "2 out", "warn"), ("safety", "Safety", "", ""), ("rotary", "4th axis", "fitted", ""), ("camera", "Camera", "800×600", ""), ("features", "Features", "", ""), ("access", "Access", "", "")]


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
<title>{title}</title><link rel="stylesheet" href="../settings/settings.css" /><link rel="stylesheet" href="tools.css" />
<script>const t = new URLSearchParams(location.search).get("theme"); if (t) document.documentElement.dataset.theme = t; if (new URLSearchParams(location.search).get("tall")) document.documentElement.classList.add("tall");</script>
</head><body>{body}</body></html>
"""


# (group, name, cuts Ø, shank, flute length, for, have, source)
OWNED = [
    ("Flat end", "3.175*2*12mm Flat End", 2.0, 3.175, 12, "plastic wood", 3, "Makera"),
    ("Flat end", "3.175*2.5*12mm Flat End(Metal)", 2.5, 3.175, 12, "metal plastic wood", 2, "Makera"),
    ("Flat end", "3.175*17mm Flat End", 3.175, 3.175, 17, "plastic wood", 1, "Makera"),
    ("Flat end", "6*22mm Flat End", 6.0, 6.0, 22, "plastic wood", 0, "Makera"),
    ("Flat end", "Amana 46200 1/8\" 2F upcut", 3.175, 3.175, 12.7, "plastic wood", 4, "custom"),
    ("Ball nose", "3.175*1*4mm Ball Nose", 1.0, 3.175, 4, "plastic wood", 2, "Makera"),
    ("Ball nose", "3.175*10mm Ball Nose(Metal)", 3.175, 3.175, 10, "metal plastic wood", 1, "Makera"),
    ("Engraving", "3.175*0.2mm*30º Engraving(Metal)", 0.2, 3.175, 5, "metal plastic", 3, "Makera"),
    ("Chamfer", "4mm*90º Chamfer", 4.0, 4.0, 2, "metal plastic wood", 1, "Makera"),
    ("Drill", "3.175*2*12mm Drill", 2.0, 3.175, 12, "metal plastic wood", 0, "Makera"),
    ("Corn", "3.175*1.5*8.5mm Corn", 1.5, 3.175, 8.5, "PCB plastic", 5, "Makera"),
]
MAT = {"metal": "Metal", "plastic": "Plastic", "wood": "Wood", "PCB": "PCB"}


def fmt(v):
    return f"{v:g}"


def mats(s):
    return "".join(f'<span class="mt {m.lower()}">{MAT[m]}</span>' for m in s.split())


def have(n, size=""):
    return f'<span class="step {size} {"zero" if n == 0 else ""}"><i>−</i><b>{n}</b><i>+</i></span>'


def owned_table(compact=False):
    rows, last = [], None
    for g, name, d, shank, fl, use, n, srcn in OWNED:
        if g != last:
            rows.append(f'<tr class="gh"><td colspan="{4 if compact else 6}">{g}</td></tr>')
            last = g
        tag = '<span class="src">custom</span>' if srcn == "custom" else ""
        if compact:
            rows.append(f'<tr class="{"out" if n == 0 else ""}"><td><b class="tn">{name}</b>{tag}<small>Ø{fmt(d)} cut · {fmt(fl)} mm flute</small></td><td class="mts">{mats(use)}</td><td class="num">{have(n, "sm")}</td></tr>')
        else:
            rows.append(f'<tr class="{"out" if n == 0 else ""}"><td><b class="tn">{name}</b>{tag}</td><td class="num mono">Ø{fmt(d)}</td><td class="num mono dim">{fmt(shank)}</td><td class="num mono dim">{fmt(fl)}</td><td class="mts">{mats(use)}</td><td class="num">{have(n)}</td></tr>')
    head = "" if compact else '<thead><tr><th>Tool</th><th class="num">Cuts</th><th class="num">Shank</th><th class="num">Flute</th><th>For</th><th class="num">Have</th></tr></thead>'
    return f'<table class="inv {"compact" if compact else ""}">{head}<tbody>{"".join(rows)}</tbody></table>'


TOOLBAR = f'''<div class="tbar"><div class="find2">{ICON["search"]} Find a tool: 2mm, ball, metal…</div>
  <span class="seg sm"><span class="on">All 11</span><span>In stock 9</span><span>Out 2</span></span><span class="sp"></span>
  <button class="sm">{PLUS} Custom tool</button><button class="sm primary">{PLUS} Add from Makera's catalog</button></div>'''

COPILOT_SEES = '''<div class="card"><h3>What the copilot sees</h3><p class="why">It reads this list when it plans a Part or a toolpath, and only suggests tools you have. For Makera cutters it also gets Makera's speeds, feeds and step-downs for each material.</p>
  <pre class="peek">3.175*2*12mm Flat End   Ø2  flute 12  have 3  plastic, wood
  6061 Al: n/a (not a metal cutter)   Delrin: 10000 rpm, F1000, plunge 300, DOC 0.5
3.175*2.5*12mm Flat End(Metal)  Ø2.5  flute 12  have 2  metal, plastic, wood
  6061 Al: 12000 rpm, F500, plunge 200, DOC 0.2   Brass: F300, DOC 0.1
6*22mm Flat End   Ø6  have 0  (out: don't plan with it)</pre></div>'''

A = page("Tools A · Settings section", f'''<div class="app">{top()}
  <div class="set set-a">{nav("tools")}
    <main class="main"><div class="main-in wide">
      <div class="sec-h"><h1>Cutting tools</h1><span class="chip">11 tools</span><span class="chip warn">{WARN} 2 out</span></div>
      <p class="sec-p">The end mills, drills and bits you own and how many. The copilot plans with these, and files that need a tool you don't have get a warning.</p>
      {TOOLBAR}
      <div class="card flush">{owned_table()}</div>
      {COPILOT_SEES}
    </div></main></div></div>''')


def shell_frame(pane):
    return f'''<div class="app">{top(on=False)}
  <div class="shell"><div class="ghostcol"><span>Instrument</span></div><div class="ghostcol bed"><span>Bed</span></div>
  <aside class="pane"><div class="tabs"><span>Files</span><span>Console</span><span>Journal</span><span class="on">Tools <em>2 out</em></span></div>{pane}</aside></div></div>'''


B = page("Tools B · Its own tab", shell_frame(f'''<div class="pane-in">
  <div class="tbar"><div class="find2">{ICON["search"]} Find a tool</div><button class="sm primary">{PLUS} Add</button></div>
  {owned_table(compact=True)}
  <p class="faint small pad">Change counts as you use or break them. Settings → Cutting tools has the same list, wider.</p></div>'''))

# --- C: the catalog picker -------------------------------------------------------------
CAT = [
    ("3.175*1*3mm Flat End", 1.0, 3, "plastic wood", 0),
    ("3.175*1.5*8mm Flat End", 1.5, 8, "plastic wood", 0),
    ("3.175*2*12mm Flat End", 2.0, 12, "plastic wood", 3),
    ("3.175*2.5*15mm Flat End", 2.5, 15, "plastic wood", 0),
    ("3.175*1*3mm Flat End(Metal)", 1.0, 3, "metal plastic wood", 0),
    ("3.175*2.5*12mm Flat End(Metal)", 2.5, 12, "metal plastic wood", 2),
    ("4*22mm Flat End(Metal)", 4.0, 22, "metal plastic wood", 0),
    ("6*30mm Flat End(Metal)", 6.0, 30, "metal plastic wood", 0),
]
FEEDS = [("6061 Aluminum", 12000, 500, 200, 0.2, 1.57), ("7075 Aluminum", 12000, 500, 200, 0.2, 1.57), ("Brass", 12000, 300, 100, 0.1, 1.57), ("Delrin", 10000, 1000, 300, 1.0, 1.57), ("Acrylic", 10000, 1000, 300, 1.0, 1.57), ("Hardwood", 10000, 1000, 300, 1.0, 1.57), ("Softwood", 10000, 1000, 300, 2.0, 1.57)]


def cat_rows():
    out = []
    for name, d, fl, use, n in CAT:
        sel = name.startswith("4*22mm")
        add = f'<span class="ownd">have {n}</span>' if n else (have(1, "sm") if sel else '<button class="sm ghost">Add</button>')
        out.append(f'<tr class="{"sel" if sel else ""}"><td><b class="tn">{name}</b></td><td class="num mono">Ø{fmt(d)}</td><td class="num mono dim">{fmt(fl)}</td><td class="mts">{mats(use)}</td><td class="num">{add}</td></tr>')
    return "".join(out)


feeds = "".join(f"<tr><td>{m}</td><td class='num mono'>{r}</td><td class='num mono'>{f}</td><td class='num mono'>{p}</td><td class='num mono'>{dd}</td><td class='num mono'>{so}</td></tr>" for m, r, f, p, dd, so in FEEDS)
C = page("Tools C · Add from Makera's catalog", f'''<div class="app dimmed">{top()}
  <div class="set set-a">{nav("tools")}<main class="main"><div class="main-in wide"><div class="sec-h"><h1>Cutting tools</h1></div>{TOOLBAR}<div class="card flush">{owned_table()}</div></div></main></div></div>
  <div class="sheet wide">
    <div class="row"><h2>Add from Makera's catalog</h2><span class="sp"></span><span class="faint small">129 cutters · from Makera Studio on this Mac</span><button class="iconbtn">{X}</button></div>
    <div class="tbar"><div class="find2 on">{ICON["search"]} flat</div>
      <span class="seg sm"><span>All</span><span class="on">Flat end</span><span>Ball nose</span><span>Engraving</span><span>Chamfer</span><span>Drill</span><span>Thread</span><span>Corn</span></span>
      <span class="seg sm"><span class="on">Any</span><span>Metal</span></span></div>
    <div class="split">
      <div class="card flush scroll"><table class="inv"><thead><tr><th>Cutter</th><th class="num">Cuts</th><th class="num">Flute</th><th>For</th><th class="num"></th></tr></thead><tbody>{cat_rows()}</tbody></table></div>
      <div class="card detail"><h3>4*22mm Flat End(Metal)</h3>
        <p class="why">Single flute, for metal. Cuts Ø4, shank 4 mm, flute 22 mm. Makera's cutting data, per material:</p>
        <table class="feeds"><thead><tr><th>Material</th><th class="num">rpm</th><th class="num">Feed</th><th class="num">Plunge</th><th class="num">DOC</th><th class="num">Step</th></tr></thead><tbody>{feeds}</tbody></table>
        <p class="faint small">mm/min and mm. The copilot uses these as its starting point; your Part's notes can override them.</p>
        <div class="row"><span>Have</span>{have(1)}<span class="sp"></span><button class="primary">Add to my tools</button></div>
      </div></div>
  </div>''')

# --- D: files and Part steps check the inventory ---------------------------------------------
D = page("Tools D · Files and Part steps check the inventory", f'''<div class="app">{top(on=False)}
  <div class="dstack">
    <div class="lbl">Job strip, file loaded</div>
    <div class="jstrip"><b class="mono">menorah-insert-op10.nc</b>
      <span class="chip ok">{ICON["check"]} T1 Ø2 flat · have 3</span>
      <span class="chip warn">{WARN} T2 Ø6 ball nose · not in your tools</span>
      <span class="chip">G54</span><span class="chip">~18 min</span><span class="sp"></span><button class="primary">Run ▶</button></div>

    <div class="lbl">Run, when a tool is missing</div>
    <div class="card confirm"><b>Run menorah-insert-op10.nc?</b>
      <p>It needs <b>T2: a Ø6 ball nose</b> (from the file's header), and your tools have none. Run it if you have one that isn't listed.</p>
      <div class="row"><button class="primary">Run anyway</button><button>Cancel</button><span class="sp"></span><button class="ghost sm">{PLUS} Add a Ø6 ball nose to my tools</button></div></div>

    <div class="lbl">Files list</div>
    <div class="card flush"><table class="inv"><tbody>
      <tr><td><b class="mono">menorah-insert-op10.nc</b></td><td class="dim small">T1 Ø2 flat, T2 Ø6 ball</td><td><span class="chip warn sm">{WARN} 1 tool missing</span></td></tr>
      <tr><td><b class="mono">menorah-cup-op14.nc</b></td><td class="dim small">T1 Ø3.175 flat</td><td><span class="chip ok sm">{ICON["check"]} tools in stock</span></td></tr>
      <tr><td><b class="mono">face-6061.nc</b></td><td class="dim small">no tool lines in the header</td><td><span class="faint small">tools unknown</span></td></tr>
    </tbody></table></div>

    <div class="lbl">Part step</div>
    <div class="card pstep"><span class="op">Op 10</span><div><b>Cut setup 1: dish + hole</b><small>T1 · 3.175*2*12mm Flat End · have 3 &nbsp;·&nbsp; T2 · Ø6 ball nose · <span class="warnt">none in your tools</span></small></div></div>

    <div class="lbl">Copilot</div>
    <div class="card bubble"><b>You:</b> I want to pocket a 40×20 mm recess 3 mm deep in 6061.<br/>
      <b>Copilot:</b> Use your <b>3.175*2.5*12mm Flat End(Metal)</b> (you have 2): it's your only metal-rated end mill under Ø6. Makera's data for 6061: 12000 rpm, F500, plunge 200, 0.2 mm per pass, so 15 passes. Your 6*22mm Flat End would be faster but you have 0, and it isn't rated for metal.</div>
  </div></div>''')

for name, html in [("a-settings", A), ("b-tab", B), ("c-catalog", C), ("d-checks", D)]:
    (HERE / f"{name}.html").write_text(html)
print("ok")
