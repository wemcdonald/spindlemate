# Shared fragments for the settings mockups; run: python3 _parts.py
ICON = {
 "gear": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
 "copilot": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>',
 "machine": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
 "safety": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/></svg>',
 "rotary": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg>',
 "camera": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h3l2-2h6l2 2h3v12H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
 "features": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="6" width="20" height="12" rx="6"/><circle cx="16" cy="12" r="3"/></svg>',
 "access": '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/></svg>',
 "back": '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>',
 "search": '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
 "check": '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M5 12l5 5 9-10"/></svg>',
 "chev": '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>',
 "down": '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>',
}
BULB = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/></svg>'
SUN = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'

def top(on=True):
    return f'''<div class="top">
    <div class="stateband"><b>IDLE</b><small>homed · ready</small></div>
    <div class="ident"><b>Makera_Z1_012189</b><span>fw 1.0.12 · 10.0.10.83</span></div>
    <span class="pill"><i class="dot"></i>Live</span>
    <div class="sp"></div>
    <button class="iconbtn" aria-label="Suggestions">{BULB}</button>
    <div class="search">{ICON["search"]}Command or ask… <span class="sp"></span><kbd>⌘K</kbd></div>
    <button class="iconbtn{' on' if on else ''}" aria-label="Settings" title="Settings">{ICON["gear"]}</button>
    <button class="iconbtn" aria-label="Theme">{SUN}</button>
    <button class="stop">STOP</button>
  </div>'''

SECTIONS = [("copilot","Copilot","Opus 5.5",""),("machine","Machine","connected",""),("safety","Safety","",""),("rotary","4th axis","fitted",""),("camera","Camera","",""),("features","Features","",""),("access","Access","no password","warn")]

def nav(active="copilot", search=False, status=True):
    out = [f'<div class="back">{ICON["back"]} Back to the machine</div>', '<h2>Settings</h2>']
    if search: out.append(f'<div class="find">{ICON["search"]} Find a setting</div>')
    for k, name, st, cls in SECTIONS:
        s = f'<span class="st {cls}">{st}</span>' if status and st else ""
        out.append(f'<a class="{"on" if k==active else ""}">{ICON[k]}{name}{s}</a>')
    return '<nav class="nav">' + "\n".join(out) + "</nav>"

def copilot(model_style="cards"):
    if model_style == "cards":
        models = f'''<div class="models">
        <div class="model on"><span class="radio"></span><b>Claude Opus 5.5</b><span class="tag def">default · in use</span><span class="d">Most capable. Slower and costs the most per reply.</span></div>
        <div class="model"><span class="radio"></span><b>Claude Sonnet 5.5</b><span class="tag"></span><span class="d">Faster and cheaper; close to Opus for most questions.</span></div>
        <div class="model"><span class="radio"></span><b>Claude Haiku 5.5</b><span class="tag"></span><span class="d">Fastest and cheapest; weaker at multi-step plans.</span></div>
        <div class="row" style="margin-top:4px"><span class="faint" style="font-size:12px">4 models from Anthropic · checked 14:31</span><span class="sp"></span><button class="ghost sm">Show all</button><button class="ghost sm">Type a model ID</button></div>
      </div>'''
    else:
        models = f'''<div class="row"><div class="select"><span><b>Claude Opus 5.5</b> <span class="code">claude-opus-5-5</span></span>{ICON["down"]}</div><span class="tag def">default</span></div>
      <p class="faint" style="font-size:12px;margin:6px 0 0">The list comes from the provider (4 models). Most capable; slower and costs the most per reply.</p>'''
    return f'''<div class="sec-h"><h1>Copilot</h1><span class="chip ok">{ICON["check"]} Working · last reply 14:12</span></div>
    <p class="sec-p">The assistant in the right column. It reads the machine and proposes plans; nothing moves until you approve.</p>
    <div class="card"><h3>Provider</h3><p class="why">Who runs the model.</p>
      <div class="prov"><div class="opt on"><b><span class="radio"></span>Anthropic</b><span>Claude models. Works with every copilot tool.</span></div>
      <div class="opt"><b><span class="radio"></span>OpenAI-compatible</b><span>OpenAI, or a local server (Ollama, LM Studio) at an address you give.</span></div></div>
    </div>
    <div class="card"><h3>Model</h3><p class="why">Which model answers. You can change it any time; open conversations switch on their next reply.</p>{models}</div>
    <div class="card"><h3>Thinking</h3><p class="why">How long it thinks before answering. More is slower and costs more.</p>
      <div class="seg"><span>Low</span><span class="on">Medium</span><span>High</span><span>Max</span></div> <span class="faint" style="font-size:12px;margin-left:8px">Anthropic only</span>
    </div>
    <div class="card"><h3>API key</h3><p class="why">Kept on this server. The browser never sees it.</p>
      <div class="keyline"><span class="ico">{ICON["check"]}</span><div><b>From the server's environment</b><small>ANTHROPIC_API_KEY is set where the server was started. A key stored here would be used instead.</small></div><span class="sp"></span><button class="sm">Store a key here</button></div>
      <div class="row" style="margin-top:10px"><button class="sm">Test the connection</button><span class="test">{ICON["check"]} Claude Opus 5.5 answered in 1.4 s</span></div>
    </div>
    <div class="card"><h3>Approving its plans</h3><p class="why">What you approve before a copilot plan moves the machine. <span class="faint">(was Approval mode)</span></p>
      <div class="modes"><div><span class="radio"></span>Every step <span>· approve each step before it runs</span></div>
      <div class="on"><span class="radio"></span>Plan, with checkpoints <span>· approve once; risky steps ask again</span></div>
      <div><span class="radio"></span>Plan, in one go <span>· approve once; only blocked steps stop it</span></div></div>
    </div>
    <div class="adv">{ICON["chev"]} Advanced: server address, refusal fallbacks, reply length</div>'''

def page(title, body, theme="dark"):
    return f'''<!doctype html>
<html lang="en" data-theme="{theme}">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{title}</title><link rel="stylesheet" href="settings.css" />
<script>const t = new URLSearchParams(location.search).get("theme"); if (t) document.documentElement.dataset.theme = t; if (new URLSearchParams(location.search).get("tall")) document.documentElement.classList.add("tall");</script>
</head><body>{body}</body></html>
'''

A = page("Settings A · Section list", f'''<div class="app">{top()}
  <div class="set set-a">{nav("copilot")}
    <main class="main"><div class="main-in">{copilot("cards")}</div></main>
  </div></div>''')

B = page("Settings B · One long page", f'''<div class="app">{top()}
  <div class="set set-b">{nav("copilot", search=True, status=False).replace('class="nav"', 'class="nav toc"')}
    <main class="main"><div class="main-in">{copilot("select")}
      <hr class="sep" />
      <div class="sec-h"><h1>Machine</h1><span class="chip ok">connected</span></div>
      <p class="sec-p">Makera Z1 · SN 012189 · fw 1.0.12 · 10.0.10.83</p>
    </div></main>
  </div></div>''')

def tile(k, name, now, go, cls=""):
    return f'<div class="tile {cls}"><div class="th">{ICON[k]}{name}</div><div class="now">{now}</div><div class="go">{go}</div></div>'

C = page("Settings C · Overview first", f'''<div class="app">{top()}
  <div class="over"><div class="back" style="padding-left:0">{ICON["back"]} Back to the machine</div>
    <h1>Settings</h1><p class="sec-p">What each part is set to now. Open one to change it.</p>
    <div class="tiles">
      {tile("copilot","Copilot","<b>Claude Opus 5.5</b> from Anthropic · thinking medium<br/>Key from the server's environment · working","Provider, model, thinking, key, plan approval")}
      {tile("machine","Machine","<b>Connected</b> to Makera_Z1_012189<br/>fw 1.0.12 · Wi-Fi −58 dBm","Release, reconnect, diagnose")}
      {tile("safety","Safety","Asks before: <b>Z down, probing, spindle, offset writes</b> and 6 more<br/>Clearance Z −1","What asks first, limits")}
      {tile("rotary","4th axis","<b>Fitted</b> · axis at Y −125.39, Z −46.3<br/>Drawing sizes: standard module","Positions and sizes")}
      {tile("camera","Camera","<b>On</b> · 1 frame a second while a job runs","Rate, quality")}
      {tile("features","Features","Suggestions <b>on</b> · Parts <b>on</b>","Optional helpers")}
      {tile("access","Access","<b>No password</b>: anyone on the tailnet can control the machine<br/>2 MCP tokens","Password, MCP tokens","warn")}
    </div></div></div>''')

PH = page("Settings · phone", f'''<div class="pair"><div class="phone">
  <div class="ph-top"><div class="stateband" style="min-width:0;padding:4px 10px;border-radius:6px;align-self:center"><b style="font-size:12px">IDLE</b></div><span class="sp"></span><button class="iconbtn on">{ICON["gear"]}</button><button class="stop">STOP</button></div>
  <div style="padding:12px 16px 6px"><div class="back" style="padding-left:0">{ICON["back"]} Machine</div><h2 style="margin:4px 0 6px;font-size:20px">Settings</h2></div>
  <div class="ph-list">
    <a>{ICON["copilot"]}<div>Copilot<small>Claude Opus 5.5 · working</small></div><span class="chev">{ICON["chev"]}</span></a>
    <a>{ICON["machine"]}<div>Machine<small>Connected</small></div><span class="chev">{ICON["chev"]}</span></a>
    <a>{ICON["safety"]}<div>Safety<small>10 kinds of step ask first</small></div><span class="chev">{ICON["chev"]}</span></a>
    <a>{ICON["rotary"]}<div>4th axis<small>Fitted</small></div><span class="chev">{ICON["chev"]}</span></a>
    <a>{ICON["camera"]}<div>Camera<small>On</small></div><span class="chev">{ICON["chev"]}</span></a>
    <a>{ICON["features"]}<div>Features<small>Suggestions on</small></div><span class="chev">{ICON["chev"]}</span></a>
    <a>{ICON["access"]}<div>Access<small style="color:var(--warn)">No password</small></div><span class="chev">{ICON["chev"]}</span></a>
  </div></div>
  <div class="note"><b>Phone, any option:</b> the gear sits beside STOP. Settings opens as a list with what each part is set to; tap one for its page. STOP stays on every screen.</div></div>''')

for name, html in [("a-list", A), ("b-scroll", B), ("c-overview", C), ("phone", PH)]:
    open(f"{name}.html", "w").write(html)
print("ok")
