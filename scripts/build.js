import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildRecap } from '../src/recap.js';
import { THEMES, artDefs, badge, ground, heatField, renderSlide, stamp } from '../src/share-card.js';
import { buildStory } from '../src/story.js';

// The page at slopifywrapped.dev: one self-contained file, drawn with the same
// heat fields and posters as the Wrapped itself.

const REPO = 'https://github.com/rca-umb/slopify-wrapped';
const PACKAGE = 'https://www.npmjs.com/package/slopify-wrapped';
const INSTALL = 'npm install -g slopify-wrapped';
const ASK = 'Read https://slopifywrapped.dev/agents.txt and make my Slopify Wrapped.';
const SHOWN = ['intro', 'tokens', 'agents', 'cost', 'weekend', 'summary'];
const { accent } = THEMES.lime;
const logo = `<svg class="logo" viewBox="0 0 76 76" aria-hidden="true">${badge(accent)}</svg>`;

// The name stamped over a field that runs past both edges of its box, so it fills any window.
function hero() {
  const lines = [stamp('SLOPIFY', 292, 164, 600), stamp('WRAPPED', 462, 164, 600)];
  const field = [['ripple', 600, 310, 1500, 400, -7, 0.8], ['soft', -260, 120, 860, 360, 16, 0.55],
    ['soft', 1460, 470, 860, 300, -18, 0.5], ['soft', 640, 20, 760, 210, 4, 0.5]];
  return `<svg viewBox="0 0 1200 620" role="img" aria-label="Slopify Wrapped">
  ${artDefs('site')}
  ${heatField('site', 'green', field, { inside: lines.map(line => line.glow).join('') })}
  ${lines.map(line => line.mark).join('')}
</svg>`;
}

const STYLE = `
*{box-sizing:border-box}
html{background:${ground}}
body{margin:0;background:${ground};color:${accent};font-family:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;text-align:center;overflow-x:hidden;-webkit-font-smoothing:antialiased}
a{color:inherit}
a:focus-visible,button:focus-visible{outline:3px solid #fff;outline-offset:3px}
.wide{display:block;transform:scaleX(1.16);transform-origin:center}
nav{position:absolute;top:0;left:0;right:0;z-index:3;display:flex;justify-content:space-between;padding:18px clamp(16px,4vw,40px)}
.chip{display:inline-flex;align-items:center;gap:10px;height:44px;padding:0 18px;border-radius:999px;background:rgba(18,18,18,.78);color:#fff;font-weight:700;font-size:15px;text-decoration:none;transition:transform .15s}
a.chip:hover{transform:scale(1.05)}
.chip .logo{width:24px;height:24px;margin-left:-6px}
.hero{position:relative;z-index:0;margin:0;padding-top:28px}
.hero svg{display:block;width:100%;height:clamp(230px,52vw,600px);overflow:visible}
.blob{transform-box:fill-box;transform-origin:center}
.hero .blob{animation:morph var(--time) ease-in-out infinite}
.hero.away .blob{animation-play-state:paused}
@keyframes morph{50%{transform:translate(var(--dx),var(--dy)) scale(var(--grow))}}
.grain{position:fixed;inset:0;width:100%;height:100%;z-index:1;pointer-events:none;opacity:.6}
main,footer{position:relative;z-index:2}
main{padding:clamp(56px,9vw,120px) 0 0}
.lede{margin:0 auto;max-width:min(700px,76vw);font-weight:900;font-size:clamp(32px,6vw,72px);line-height:1.04;letter-spacing:-.015em}
.sub{margin:22px auto 0;max-width:min(560px,74vw);font-weight:700;font-size:clamp(16px,2.3vw,22px);line-height:1.32}
.how{display:flex;gap:4px;width:max-content;margin:clamp(34px,5vw,54px) auto 0;padding:4px;border-radius:999px;background:#171717}
.how input{position:absolute;opacity:0;pointer-events:none}
.how label{height:36px;padding:0 18px;border-radius:999px;font-weight:700;font-size:15px;line-height:36px;cursor:pointer}
.how input:checked+label{background:${accent};color:#121212}
.how input:focus-visible+label{outline:3px solid #fff;outline-offset:3px}
.install{display:inline-flex;align-items:center;gap:16px;margin-top:16px;padding:9px 9px 9px 28px;border:2px solid color-mix(in srgb,${accent} 55%,transparent);border-radius:999px;background:#171717}
.install code{font:600 clamp(15px,2.1vw,20px) ui-monospace,'SF Mono',Menlo,Consolas,monospace;white-space:nowrap}
.install code::before{content:'$ ';opacity:.5}
.install .ask{font:600 clamp(15px,2.1vw,20px)/1.2 ui-monospace,'SF Mono',Menlo,Consolas,monospace;white-space:nowrap;text-align:left}
.ask,.fine.agent,main:has(#by-agent:checked) :is(.install code,.fine.hand){display:none}
main:has(#by-agent:checked) :is(.ask,.fine.agent){display:block}
button{font:inherit;font-weight:700;font-size:16px;border:0;border-radius:999px;padding:0 24px;height:48px;min-width:104px;cursor:pointer;color:#121212;background:#fff;transition:transform .15s}
button:hover{transform:scale(1.05)}
.fine{margin:18px auto 0;max-width:86vw;font-weight:500;font-size:15px;line-height:1.5;opacity:.8}
.fine code{font:600 .95em ui-monospace,'SF Mono',Menlo,Consolas,monospace}
.stats{display:grid;grid-template-columns:repeat(3,1fr);max-width:820px;margin:clamp(56px,9vw,104px) auto 0;padding:26px 0 30px;border:solid color-mix(in srgb,${accent} 50%,transparent);border-width:2px 0;width:calc(100% - 2*clamp(16px,4vw,40px))}
.stats dt{font-weight:500;font-size:clamp(13px,1.8vw,17px);opacity:.8}
.stats dd{margin:4px 0 0;font-weight:900;font-size:clamp(40px,8vw,84px);line-height:1}
.strip{margin-top:clamp(56px,9vw,104px)}
.strip h2{margin:0 auto;max-width:76vw;font-weight:800;font-size:clamp(18px,2.6vw,26px)}
.cards{display:flex;gap:18px;margin-top:30px;padding:8px clamp(16px,4vw,40px) 40px;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none}
.cards::-webkit-scrollbar{display:none}
.cards::before,.cards::after{content:'';flex:1 0 0}
.cards svg{flex:none;display:block;width:clamp(210px,58vw,290px);height:auto;aspect-ratio:9/16;border-radius:22px;scroll-snap-align:center;box-shadow:0 24px 60px rgba(0,0,0,.5)}
footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px 28px;max-width:820px;margin:clamp(30px,5vw,60px) auto 0;padding:26px 0 44px;border-top:2px solid color-mix(in srgb,${accent} 50%,transparent);width:calc(100% - 2*clamp(16px,4vw,40px));text-align:left}
footer .logo{width:44px;height:44px;flex:none}
footer .links{display:flex;gap:22px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;font-size:15px}
footer .links a{text-decoration:none}
footer .links a:hover{text-decoration:underline}
footer small{flex-basis:100%;font-size:13px;font-weight:500;opacity:.7}
@media (max-width:520px){.install{flex-direction:column;gap:14px;padding:20px 18px 18px;border-radius:26px;width:calc(100% - 32px)}.install button{width:100%}.install .ask{white-space:normal;text-align:center;overflow-wrap:anywhere}.chip span{display:none}.chip .logo{margin:0 -6px}}
@media (prefers-reduced-motion:reduce){.hero .blob{animation:none}button,.chip{transition:none}}
`;

function client() {
  // The heat is redrawn on every frame its blobs move, so it is worked out only where this window
  // can show it, with four deviations of slack for the blur. Without the script it covers all
  // the blobs can reach, which on most windows is several times the screen.
  const field = document.querySelector('.hero svg');
  const heat = document.getElementById('heat-site');
  const slack = 4 * heat.querySelector('feGaussianBlur').getAttribute('stdDeviation');
  const [left, top, width, height] = ['x', 'y', 'width', 'height'].map(name => Number(heat.getAttribute(name)));
  new ResizeObserver(() => {
    const { a: scale, e: x, f: y } = field.getScreenCTM();
    const from = Math.max(left, Math.floor(-x / scale - slack));
    const to = Math.min(left + width, Math.ceil((document.documentElement.clientWidth - x) / scale + slack));
    const high = Math.max(top, Math.floor((-scrollY - y) / scale - slack));
    heat.setAttribute('x', from);
    heat.setAttribute('width', Math.max(0, to - from));
    heat.setAttribute('y', high);
    heat.setAttribute('height', Math.max(0, top + height - high));
  }).observe(field);
  // Moving blobs cost a layout and paint every frame even when scrolled out of sight, so they rest there.
  new IntersectionObserver(([entry]) => field.parentNode.classList.toggle('away', !entry.isIntersecting))
    .observe(heat.nextElementSibling);

  const button = document.getElementById('copy');
  button.addEventListener('click', async () => {
    // Whichever the switch is showing: the command, or the words to give an agent.
    const shown = document.getElementById(document.getElementById('by-agent').checked ? 'ask' : 'command');
    try {
      await navigator.clipboard.writeText(shown.dataset.copy ?? shown.textContent);
      button.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(shown);
      button.textContent = 'Selected';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1600);
  });
}

// The function's source carries the line endings of the checkout it was read from.
const script = client.toString().replace(/\r\n/g, '\n');

export async function renderSite() {
  const demo = JSON.parse(await readFile(new URL('../examples/demo.json', import.meta.url), 'utf8'));
  const story = buildStory(buildRecap(demo, { year: 2026, timezone: 'UTC', privacy: {} }));
  const cards = SHOWN.map(id => renderSlide(story.find(slide => slide.id === id), { year: 2026, note: 'demo · synthetic data, not real usage' })).join('');
  const icon = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 76 76">${badge(accent)}</svg>`);
  const about = 'Your AI coding year, wrapped. Slopify reads the logs your coding agents already keep and turns the year into cards you can share. Offline, with no dependencies.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Slopify Wrapped: your AI coding year, wrapped</title>
<meta name="description" content="${about}">
<meta name="theme-color" content="${ground}">
<meta property="og:title" content="Slopify Wrapped">
<meta property="og:description" content="${about}">
<meta property="og:url" content="https://slopifywrapped.dev/">
<meta property="og:type" content="website">
<link rel="icon" href="data:image/svg+xml,${icon}">
<style>${STYLE}</style>
</head>
<body>
<nav>
<span class="chip">${logo}<span>Slopify Wrapped</span></span>
<a class="chip" href="${REPO}">GitHub</a>
</nav>
<h1 class="hero">${hero()}</h1>
<svg class="grain" aria-hidden="true"><rect width="100%" height="100%" filter="url(#grain-site)"/></svg>
<main>
<p class="lede wide">Your AI coding year, wrapped.</p>
<p class="sub wide">Slopify reads the logs your coding agents already keep and turns the year into cards you can share.</p>
<div class="how" role="radiogroup" aria-label="Who installs it"><input type="radio" name="how" id="by-hand" checked><label for="by-hand">Terminal</label><input type="radio" name="how" id="by-agent"><label for="by-agent">Agent</label></div>
<div class="install"><code id="command">${INSTALL}</code><span class="ask" id="ask" data-copy="${ASK}">Read slopifywrapped.dev/agents.txt<br>and make my Wrapped</span><button type="button" id="copy">Copy</button></div>
<p class="fine hand">Then run <code>slopify-wrapped</code>. Needs Node.js 22.13 or later.<br>Just looking? <code>npx slopify-wrapped demo</code> plays a made-up year.</p>
<p class="fine agent">Paste this into your coding agent and it will do the rest.<br>It follows <a href="/agents.txt">agents.txt</a>, which you can read too.</p>
<dl class="stats">
<div><dt>Coding agents</dt><dd class="wide">17</dd></div>
<div><dt>Network calls</dt><dd class="wide">0</dd></div>
<div><dt>Dependencies</dt><dd class="wide">0</dd></div>
</dl>
<section class="strip">
<h2 class="wide">Every screen is a card you can share</h2>
<div class="cards">${cards}</div>
</section>
</main>
<footer>
${logo}
<div class="links"><a href="${REPO}">GitHub</a><a href="${PACKAGE}">npm</a></div>
<small>Demo cards show synthetic data. An independent project, not affiliated with Spotify.</small>
</footer>
<script>(${script})();</script>
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(new URL('../site/index.html', import.meta.url), await renderSite());
  console.log('Wrote site/index.html');
}
