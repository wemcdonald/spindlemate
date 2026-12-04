# Mockups: one place to act ("Now"), Part progress, phone, earned trust (2026-12-03).
# Run: python3 _build.py  (writes the .html files next to it; render with headless Chrome).
import pathlib

HERE = pathlib.Path(__file__).parent

HEAD = """<!doctype html>
<html lang="en" data-theme="dark">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{title}</title><link rel="stylesheet" href="../next/shell.css" /><link rel="stylesheet" href="now.css" />
<script>const t = new URLSearchParams(location.search).get("theme"); if (t) document.documentElement.dataset.theme = t;</script>
</head><body>
"""

SEARCH = '<div class="search"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Command or ask… <span class="sp"></span><kbd>⌘K</kbd></div>'
GEAR = '<button class="iconbtn" aria-label="Settings"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/></svg></button>'


def top(state="RUN", detail="finish 12% · 41 min left", cls="run"):
    return f"""<div class="top">
    <div class="stateband {cls}"><b>{state}</b><small>{detail}</small></div>
    <div class="ident"><b>Makera_Z1_012189</b><span>fw 1.0.12 · 10.0.10.83</span></div>
    <span class="pill"><i class="dot"></i>Live</span>
    <div class="sp"></div>
    {SEARCH}{GEAR}
    <button class="stop">STOP</button>
  </div>"""


def instrument():
    return """<div class="pane">
      <div class="pane-h">Instrument</div>
      <div class="pane-b">
        <div class="row" style="justify-content:space-between;margin-bottom:6px"><span class="lbl">Work · machine</span><span class="wcs"><span class="on">G54</span><span>G55</span><span>G56</span></span></div>
        <div class="dro">
          <span class="ax">X</span><span class="w">12.418</span><span class="m">-141.25</span>
          <span class="ax">Y</span><span class="w">0.002</span><span class="m">-96.10</span>
          <span class="ax">Z</span><span class="w">3.950</span><span class="m">-22.71</span>
          <span class="ax">A</span><span class="w">212.0°</span><span class="m">212.0</span>
        </div>
        <div class="meters">
          <div><span class="lbl">Feed</span><b>900</b></div>
          <div><span class="lbl">Spindle</span><b>14.0<span class="faint" style="font-size:11px">k</span></b></div>
          <div><span class="lbl">Tool</span><b>T2 <span class="faint" style="font-size:11px">ball</span></b></div>
        </div>
        <div class="quick"><button>Ⅱ<span>Pause</span></button><button>■<span>Abort</span></button><button>☀<span>Light</span></button><button>%<span>Feed</span></button><button>%<span>Spindle</span></button></div>
        <span class="lbl">Jog</span>
        <div class="faint" style="font-size:12.5px;margin-top:8px">Jog is locked while a job runs. Pause first.</div>
      </div>
    </div>"""


BED = """<div class="bed"><svg viewBox="0 0 760 560" preserveAspectRatio="xMidYMid meet">
  <defs><pattern id="g" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="var(--grid)"/></pattern></defs>
  <rect x="60" y="30" width="640" height="500" fill="url(#g)" stroke="var(--line2)"/>
  <rect x="150" y="230" width="420" height="90" rx="6" fill="none" stroke="var(--rotary-2)"/>
  <rect x="200" y="245" width="300" height="60" rx="30" fill="#9aa3ae22" stroke="var(--stock)"/>
  <path d="M220 275 C 300 250, 400 300, 480 270" fill="none" stroke="var(--path)" stroke-width="2"/>
  <circle cx="330" cy="268" r="6" fill="var(--tool)"/>
</svg></div>"""


def plan_card(buttons):
    acts = (
        '<div class="pc-acts"><button class="primary sm">Continue</button><button class="sm">Cancel plan</button></div>'
        if buttons
        else '<div class="pc-wait"><b>Waiting for you</b> · answer in the <span class="lnk">Now bar ↑</span></div>'
    )
    return f"""<div class="plan">
      <div class="pc-h"><span class="kind probe">Plan</span><b>Swap to the ball nose, measure it, then finish</b></div>
      <ol class="pc-steps">
        <li class="d">Park over the tool setter</li>
        <li class="d">Tool change to T2 (ball nose) and measure</li>
        <li class="d">Check T2 length against the roughing pass</li>
        <li class="d">Spindle on, 14k</li>
        <li class="c">Play <span class="mono">menorah-setup2-v3-finish.nc</span></li>
      </ol>
      {acts}
    </div>"""


def copilot(buttons=False, extra=""):
    return f"""<div class="cp">
        <div class="cp-msgs">
          <div class="msg me">20.64</div>
          <div class="msg ai">Good, 20.64 is inside 20.6 ± 0.1. Next is the finish pass with the 3 mm ball nose. I'll swap and measure it, check the length, then play the finish file.</div>
          {plan_card(buttons)}
          {extra}
        </div>
        <div class="composer">Ask, or describe what to do… <span class="sp"></span><button class="primary sm">Send</button></div>
      </div>"""


def steps_tab(sync=True):
    s = """<div class="tabs"><span class="on">Steps</span><span>Setups</span><span>Runs</span><span>Journal</span><span>Files</span></div>
      <div class="side-b steps-mini">
        <div class="row"><span class="lbl">Menorah cup · piece 1 · v6</span><span class="sp"></span><span class="faint" style="font-size:11.5px">7 of 9 done</span></div>
        <div class="sm-st d"><i></i>Op 10 Probe top <span class="who">run</span></div>
        <div class="sm-st d"><i></i>Op 14 Centre-find <span class="who cop">copilot</span></div>
        <div class="sm-st d"><i></i>Op 20 Dish <span class="who cop">copilot</span></div>
        <div class="sm-st d"><i></i>Op 30 Face base <span class="who cop">copilot</span></div>
        <div class="sm-st d"><i></i>Op 40 Align in chuck <span class="who cop">copilot</span></div>
        <div class="sm-st d"><i></i>Op 50 Rough <span class="who cop">copilot</span></div>
        <div class="sm-st d"><i></i>Op 55 Measure diameter: 20.64 <span class="who">you</span></div>
        <div class="sm-st c"><i></i>Op 60 Finish · starting <span class="who cop">copilot</span></div>
        <div class="sm-st"><i></i>Op 70 Part off</div>
      </div>"""
    return s


def progress_mini():
    segs = "".join(f'<i class="{c}"></i>' for c in ["d", "d", "d", "d", "gap", "d", "d", "d", "c", "n"])
    return f"""<div class="nb-part">
        <div class="nb-pn"><b>Menorah cup</b><span>piece 1 · setup 2 of 2</span></div>
        <div class="nb-segs" title="Steps: done, now, next">{segs}</div>
        <div class="nb-step"><span>step 8 of 9</span><b>Op 60 Finish</b></div>
        <span class="nb-chev">▾</span>
      </div>"""


def now_bar(more_open=False):
    more = """<div class="nb-more">
        <div class="lbl" style="margin:2px 4px 6px">Also waiting</div>
        <div class="nb-row warn"><span class="ic">!</span><div><b>Part run: start Op 30 Face base?</b><span class="dim"> menorah-cup run started 13:51 · last moved 16:22</span><div class="nb-why">Out of date: the copilot already did Op 30 (plan “Face the base”, 18:23).</div></div><span class="sp"></span><button class="sm primary">Mark Op 30 done</button><button class="sm">Open run</button></div>
        <div class="nb-row info"><span class="ic">i</span><div><b>Plan waiting for approval: Park the probe</b><span class="dim"> from an older chat turn, 18:46</span></div><span class="sp"></span><button class="sm">Review</button><button class="sm">Discard</button></div>
      </div>""" if more_open else ""
    return f"""<div class="nowbar has-mk">
      {progress_mini()}
      <div class="nb-now">
        <span class="nb-src"><span class="kind probe">Copilot plan</span> step 5 of 5</span>
        <b>Start the finishing pass?</b>
        <span class="dim">T2 measured 21:52 (length 9.187). Plays menorah-setup2-v3-finish.nc, about 48 min.</span>
      </div>
      <div class="nb-acts"><button class="primary">Continue</button><button>Cancel plan</button><button class="ghost">Show</button>
        <button class="chip morebtn{' on' if more_open else ''}">2 more waiting {'▴' if more_open else '▾'}</button></div>
      {more}
    </div>"""


def option_a(more_open=True):
    return HEAD.format(title="A · Now bar") + f"""<div class="app a-app">
  {top("TOOL", "plan paused · step 5", "warn")}
  {now_bar(more_open)}
  <div class="body">
    {instrument()}
    <div class="centre">{BED}</div>
    <div class="pane">
      <div class="pane-h">Copilot</div>
      {copilot(False)}
      {steps_tab()}
    </div>
  </div>
</div></body></html>"""


def option_b():
    return HEAD.format(title="B · Now card by the chat") + f"""<div class="app">
  {top("TOOL", "plan paused · step 5", "warn")}
  <div class="body">
    {instrument()}
    <div class="centre">
      <div class="strip">{progress_mini()}<span class="sp"></span><span class="faint" style="font-size:12px">progress only: no buttons here</span></div>
      {BED}
    </div>
    <div class="pane">
      <div class="nowcard">
        <div class="row"><span class="lbl" style="color:var(--warn)">Now · needs you</span><span class="sp"></span><button class="chip morebtn">2 more ▾</button></div>
        <span class="nb-src"><span class="kind probe">Copilot plan</span> step 5 of 5</span>
        <b>Start the finishing pass?</b>
        <div class="dim" style="font-size:12.5px">T2 measured 21:52 (length 9.187). Plays menorah-setup2-v3-finish.nc, about 48 min.</div>
        <div class="row" style="margin-top:8px"><button class="primary">Continue</button><button>Cancel plan</button><span class="sp"></span><button class="ghost sm">Show</button></div>
      </div>
      <div class="pane-h">Copilot</div>
      {copilot(False).replace("Now bar ↑", "Now card ↑")}
      {steps_tab()}
    </div>
  </div>
</div></body></html>"""


def progress():
    col = lambda title, rows, cur=False: f"""<div class="pg-col{' cur' if cur else ''}"><div class="pg-sh">{title}</div>{rows}</div>"""
    r = lambda n, t, state, who, val="", cls="d": f"""<div class="pg-op {cls}"><span class="n">{n}</span><div><b>{t}</b>{f'<span class="val">{val}</span>' if val else ''}</div><span class="who {'cop' if who=='copilot' else ''}">{who}</span><span class="state">{state}</span></div>"""
    s1 = "".join([
        r("10", "Probe bar top", "✓ 12:31", "run", "top Z −22.180"),
        r("14", "Centre-find (4 sides)", "✓ 16:19", "copilot", "G55 X −151.02 Y −96.10"),
        r("20", "Dish", "✓ 17:38", "copilot", "1 h 15 · link dropped 16:46, job ran on"),
        r("30", "Face the base", "✓ 18:23", "copilot", "Z −0.30"),
    ])
    s2 = "".join([
        r("40", "Align in the chuck", "✓ 18:49", "copilot", "runout 0.04 after 6 rounds"),
        r("50", "Rough", "✓ 21:01", "copilot", "2 h 12 · T1"),
        r("55", "Measure diameter", "✓ 21:51", "you", "20.64 (20.6 ± 0.1)"),
        r("60", "Finish", "● 12%", "copilot", "T2 ball · 41 min left", "c"),
        r("70", "Part off", "next", "run", "", "n"),
    ])
    return HEAD.format(title="C · Part progress") + f"""<div class="app a-app">
  {top("RUN", "finish 12% · 41 min left", "run")}
  <div class="nowbar">
    {progress_mini().replace('nb-chev">▾', 'nb-chev">▴')}
    <div class="nb-now"><span class="nb-src"><span class="kind cut">Job</span> Op 60 Finish</span><b>Finishing pass running</b><span class="dim">12% · L4,120 · about 41 min left · ends 22:47</span></div>
    <div class="nb-acts"><div class="bar" style="width:160px"><i style="width:12%"></i></div><button>Pause</button><button class="ghost">Abort…</button></div>
  </div>
  <div class="pg-drawer">
    <div class="pg-head"><div><b style="font-size:16px">Menorah cup</b> <span class="dim">· piece 1 of 1 · process v6 · started Dec 2, 19:10</span></div><span class="sp"></span><span class="chip ok">7 of 9 done</span><span class="chip run">now: Finish</span><span class="chip">then: Part off, ~20 min</span></div>
    <div class="pg-cols">
      {col("Setup 1 · Bar in the vise, on end ✓", s1)}
      {col("Setup 2 · Rotary chuck, dish toward tailstock", s2, True)}
      <div class="pg-col side">
        <div class="pg-sh">Who did what</div>
        <p class="dim" style="font-size:12.5px;margin:0 0 8px">Steps done by a copilot plan count here too. A copilot plan says which step it does; when it ends cleanly, that step is marked done with its values.</p>
        <div class="pg-sync"><b>Copilot ran “Spin and re-probe” ×7</b><span class="dim">18:28–18:49, not tied to a step</span><div class="row" style="margin-top:6px"><button class="sm primary">Count as Op 40</button><button class="sm">Not a step</button></div></div>
        <div class="pg-sh" style="margin-top:14px">Values this piece</div>
        <div class="vals mono"><span>G55</span><b>X −151.020 Y −96.100 Z −22.180</b><span>T1</span><b>9.799 (21:01)</b><span>T2</span><b>9.187 (21:52)</b><span>Ø</span><b>20.64</b></div>
      </div>
    </div>
  </div>
  <div class="body dimmed">
    {instrument()}
    <div class="centre">{BED}</div>
    <div class="pane"><div class="pane-h">Copilot</div>{copilot(False)}</div>
  </div>
</div></body></html>"""


def phone(expanded):
    nowpill = """<div class="ph-now"><span class="ic">!</span><b>Start the finishing pass?</b><span class="sp"></span><button class="primary sm">Continue</button><span class="chev">▾</span></div>"""
    sheet = """<div class="ph-sheet">
      <div class="grab"></div>
      <span class="nb-src"><span class="kind probe">Copilot plan</span> step 5 of 5</span>
      <b style="font-size:16px">Start the finishing pass?</b>
      <div class="dim" style="font-size:13px">T2 measured 21:52 (length 9.187). Plays menorah-setup2-v3-finish.nc, about 48 min.</div>
      <div class="row" style="margin:10px 0 4px"><button class="primary">Continue</button><button>Cancel plan</button><button class="ghost">Show</button></div>
      <div class="ph-prog"><span class="lbl">Menorah cup · piece 1</span><div class="nb-segs wide">""" + "".join(f'<i class="{c}"></i>' for c in ["d","d","d","d","gap","d","d","d","c","n"]) + """</div><span class="dim" style="font-size:12px">Step 8 of 9 · Op 60 Finish · then Op 70 Part off</span></div>
      <div class="lbl" style="margin-top:12px">Also waiting</div>
      <div class="nb-row warn"><span class="ic">!</span><div><b>Part run: start Op 30?</b><div class="nb-why">Out of date: the copilot did Op 30 at 18:23.</div></div><span class="sp"></span><button class="sm primary">Mark done</button></div>
    </div>""" if expanded else ""
    return f"""<div class="phone">
    <div class="ph-top"><div class="stateband warn"><b>TOOL</b><small>plan paused</small></div><span class="sp"></span>{GEAR}</div>
    {nowpill}
    <div class="ph-body">
      <div class="cp-msgs">
        <div class="msg me">20.64</div>
        <div class="msg ai">Good, 20.64 is inside 20.6 ± 0.1. Next is the finish pass with the 3 mm ball nose.</div>
        {plan_card(False).replace('Now bar ↑', 'bar above ↑')}
      </div>
    </div>
    <div class="ph-compose"><div class="box">Ask, or describe what to do… <span class="sp"></span><button class="primary sm">Send</button></div><button class="stop cstop">STOP</button></div>
    <div class="ph-nav"><span>Machine</span><span>Bed</span><span class="on">Copilot</span><span>More</span></div>
    {sheet}
  </div>"""


def phones():
    return HEAD.format(title="D · Phone") + f"""<div class="phones">
  <div><div class="cap">Copilot tab: the Now bar shrinks to one line; STOP sits beside the box</div>{phone(False)}</div>
  <div><div class="cap">Tap the line: details, progress, the rest of the queue</div>{phone(True)}</div>
</div></body></html>"""


def trust():
    return HEAD.format(title="E · Earned trust") + f"""<div class="trust-page">
  <div class="tp-col">
    <div class="cap">1st time: every step explained and asked (today)</div>
    <div class="plan big">
      <div class="pc-h"><span class="kind probe">Plan</span><b>Re-probe the bar top</b></div>
      <ol class="pc-steps ask">
        <li>Raise to clearance <span class="v ok">safe</span></li>
        <li>Move over the bar centre <span class="v ok">safe</span></li>
        <li>Down to Z −15 <span class="v ask">asks: moves down, stock height unknown</span></li>
        <li>Probe down up to 10 mm at 60 <span class="v ask">asks: probe</span></li>
        <li>Raise to clearance <span class="v ok">safe</span></li>
      </ol>
      <div class="pc-acts"><button class="primary sm">Approve plan</button><span class="faint" style="font-size:12px">then 2 more stops while it runs</span></div>
    </div>
  </div>
  <div class="tp-col">
    <div class="cap">2nd time: the controller knows the top (probed 3 min ago), so the move down is checked, not asked</div>
    <div class="plan big">
      <div class="pc-h"><span class="kind probe">Plan</span><b>Re-probe the bar top</b><span class="sp"></span><span class="chip ok">repeat · 1 clean run</span></div>
      <div class="pc-diff">Same as 18:31, except X +0.50</div>
      <ol class="pc-steps ask">
        <li>Raise to clearance <span class="v ok">safe</span></li>
        <li>Move over the bar centre <span class="v ok">safe</span></li>
        <li>Fast down to 3 mm above the top <span class="v ok">safe: top measured 18:31 at −22.180</span></li>
        <li>Probe down up to 5 mm at 60 <span class="v ok">safe: ends 2 mm into known stock</span></li>
        <li>Raise to clearance <span class="v ok">safe</span></li>
      </ol>
      <div class="pc-acts"><button class="primary sm">Approve plan</button><span class="faint" style="font-size:12px">no stops while it runs</span></div>
    </div>
  </div>
  <div class="tp-col">
    <div class="cap">3rd time, after you said “just do it”: it starts straight away; STOP stays one tap away</div>
    <div class="msg me" style="align-self:flex-end;margin-bottom:8px">again, just do it</div>
    <div class="plan big running">
      <div class="pc-h"><span class="kind probe">Plan</span><b>Re-probe the bar top</b><span class="sp"></span><span class="chip ok">repeat · 2 clean runs</span></div>
      <div class="pc-diff">Started without asking: you said “just do it”, and it matches the 18:31 and 18:36 plans (same tool, origin and stock; X +0.50).</div>
      <ol class="pc-steps"><li class="d">Raise to clearance</li><li class="d">Move over the bar centre</li><li class="c">Fast down to 3 mm above the top</li><li>Probe down up to 5 mm at 60</li><li>Raise to clearance</li></ol>
      <div class="pc-acts"><button class="sm">Stop plan</button><span class="faint" style="font-size:12px">Never automatic: cuts, spindle, tool changes, offset writes, anything blocked</span></div>
    </div>
    <div class="card" style="margin-top:14px">
      <div class="lbl" style="margin-bottom:8px">Settings → Safety → Repeats</div>
      <div class="modes"><div><span class="radio"></span>Ask every time</div><div class="on"><span class="radio"></span>Fewer stops on a clean repeat <span class="dim">· default</span></div><div><span class="radio"></span>…and run a repeat when I say so</div></div>
    </div>
  </div>
</div></body></html>"""


PAGES = {
    "a-now-bar.html": option_a(True),
    "a-now-bar-closed.html": option_a(False),
    "b-now-card.html": option_b(),
    "c-progress.html": progress(),
    "d-phone.html": phones(),
    "e-trust.html": trust(),
}

if __name__ == "__main__":
    for name, html in PAGES.items():
        (HERE / name).write_text(html)
        print("wrote", name)
