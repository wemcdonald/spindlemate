import sys
sys.path.insert(0, "../settings")
from _parts import top, nav, ICON

def page(title, body):
    return f'''<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" /><title>{title}</title>
<link rel="stylesheet" href="cs.css" />
<script>const q=new URLSearchParams(location.search); if(q.get("theme")) document.documentElement.dataset.theme=q.get("theme"); if(q.get("tall")) document.documentElement.classList.add("tall");</script>
</head><body>{body}</body></html>'''

head = '''<div class="sec-h"><h1>Copilot</h1><span class="chip ok">''' + ICON["check"] + ''' Working · Claude Opus 5.5 · last reply 14:12</span></div>
<p class="sec-p">The assistant in the right column. It reads the machine, edits Parts and proposes plans; nothing moves until you approve.</p>'''

model_tiers = '''<div class="tier">
  <div class="t on"><span class="radio"></span><b>Newest Opus</b><span class="now">now Claude Opus 5.5</span><span class="sp"></span><span class="now">most capable · slower · costs most</span></div>
  <div class="t"><span class="radio"></span><b>Newest Sonnet</b><span class="now">now Claude Sonnet 5.5</span><span class="sp"></span><span class="now">faster, cheaper</span></div>
  <div class="t"><span class="radio"></span><b>Newest Haiku</b><span class="now">now Claude Haiku 5.5</span><span class="sp"></span><span class="now">fastest, cheapest</span></div>
  <div class="t"><span class="radio"></span><b>A specific model</b><span class="sp"></span><span class="select2">claude-opus-5-5 ''' + ICON["down"] + '''</span></div>
</div>
<div class="h">"Newest" moves up by itself when Anthropic ships one (you get a note). Model list from Anthropic, checked 2 h ago · <u>Refresh</u></div>'''

think = '''<span class="seg"><span>Low</span><span class="on">Medium</span><span>High</span><span>Extra</span><span>Max</span></span>
<div class="h">How long it thinks before answering. More is slower and costs more. Opus 5.5 supports all five.</div>'''

access = '''<div class="opt2 on"><span class="radio"></span><span><b>API key</b> <span class="d">· </span><span class="key" style="display:inline-flex"><span class="dotok"></span> saved, ends …3f2a <span class="btn">Replace</span><span class="btn ghost">Remove</span></span></span></div>
<div class="opt2"><span class="radio"></span><span><b>My Claude subscription</b> <span class="d">· through Claude Code on this computer (signed in as you). Uses your plan's limits, no API bill.</span></span></div>
<div class="h">Kept on this server; the browser never sees a key. <u>Test connection</u></div>'''

safety = '''<hr class="hair" />
<div class="grp-h"><h2>Safety</h2></div>
<p class="grp-p">What the copilot (and every other plan source) may do without asking you. Machine motion is always a plan.</p>
<div class="subh">Approving plans</div>
<div class="opt2"><span class="radio"></span><span><b>Every step</b> <span class="d">· approve each step before it runs</span></span></div>
<div class="opt2 on"><span class="radio"></span><span><b>Plan, with checkpoints</b> <span class="d">· approve once; risky steps ask again</span></span></div>
<div class="opt2"><span class="radio"></span><span><b>Plan, in one go</b> <span class="d">· approve once; only blocked steps stop it</span></span></div>
<div class="subh">Code in Parts</div>
<div class="opt2 on"><span class="box"></span><span><b>Edits and runs code in Parts</b> <span class="d">· sandboxed to the Part's folder; can't read your keys</span></span></div>
<div class="opt2"><span class="radio"></span><span>Ask before running a command: <b>Never</b> · <span class="d">Only code it changed · Always</span></span></div>
<div class="opt2 on"><span class="box"></span><span><b>Code can use the network</b> <span class="d">· uv / pip installs</span></span></div>
<div class="opt2"><span class="radio"></span><span>Pushing commits: <b>controller branch</b> · <span class="d">don't push · controller + main</span></span></div>'''

def prov_row(name, status, cls="", on=False, right=""):
    return f'<div class="pi{" on" if on else ""}"><span class="radio"></span><b>{name}</b><span class="s {cls}">{status}</span><span class="r">{right}</span></div>'

A = page("Copilot settings A · Provider list, opens in place", f'''<div class="app">{top()}
<div class="set set-a">{nav("copilot")}
<main class="main"><div class="main-in">{head}
<div class="grp-h"><h2>Provider</h2></div><p class="grp-p">Who runs the model. Each provider keeps its own key and model, so switching back is one click.</p>
<div class="plist">
{prov_row("Anthropic", "subscription or key saved · Opus 5.5", "ok", True, "in use")}
<div class="open">
  <div class="f"><div class="l">Access</div><div>{access}</div></div>
  <div class="f"><div class="l">Model</div><div>{model_tiers}</div></div>
  <div class="f"><div class="l">Thinking</div><div>{think}</div></div>
  <div class="adv2">{ICON["chev"]} Advanced: server address, refusal fallbacks, longest reply</div>
</div>
{prov_row("OpenAI", "key saved · GPT-6", "ok")}
{prov_row("Google", "not set up")}
{prov_row("xAI (Grok)", "not set up")}
{prov_row("OpenRouter", "not set up", right="any model, one key")}
{prov_row("Custom", "not set up", right="OpenAI-compatible: Ollama, LM Studio…")}
</div>
{safety}
</div></main></div></div>''')

B = page("Copilot settings B · Provider strip and one form", f'''<div class="app">{top()}
<div class="set set-a">{nav("copilot")}
<main class="main"><div class="main-in">{head}
<div class="grp-h"><h2>Provider</h2></div>
<div class="strip"><span class="on"><i></i>Anthropic</span><span><i></i>OpenAI</span><span>Google</span><span>xAI (Grok)</span><span>OpenRouter</span><span>Custom</span></div>
<p class="grp-p" style="margin-top:6px">A dot means it's set up. Settings below are Anthropic's; each provider keeps its own.</p>
<div class="form">
  <div class="f"><div class="l">Access<small>how it's paid for</small></div><div>{access}</div></div>
  <div class="f"><div class="l">Model</div><div>{model_tiers}</div></div>
  <div class="f"><div class="l">Thinking</div><div>{think}</div></div>
  <div class="adv2">{ICON["chev"]} Advanced: server address, refusal fallbacks, longest reply</div>
</div>
{safety}
</div></main></div></div>''')

C = page("Copilot settings C · Two panes", f'''<div class="app">{top()}
<div class="set set-a">{nav("copilot")}
<main class="main"><div class="main-in">{head}
<div class="grp-h"><h2>Provider</h2></div><p class="grp-p">Pick one on the left; its settings are on the right.</p>
<div class="two"><div class="left">
<div class="on">Anthropic<small class="ok">in use · Opus 5.5</small></div>
<div>OpenAI<small class="ok">key saved</small></div>
<div>Google<small>not set up</small></div>
<div>xAI (Grok)<small>not set up</small></div>
<div>OpenRouter<small>not set up</small></div>
<div>Custom<small>OpenAI-compatible</small></div>
</div><div class="right">
  <div class="f"><div class="l">Access</div><div>{access}</div></div>
  <div class="f"><div class="l">Model</div><div>{model_tiers}</div></div>
  <div class="f"><div class="l">Thinking</div><div>{think}</div></div>
  <div class="adv2">{ICON["chev"]} Advanced</div>
</div></div>
{safety}
</div></main></div></div>''')

for n, h in (("a-list", A), ("b-strip", B), ("c-panes", C)):
    open(f"{n}.html", "w").write(h)
