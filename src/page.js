import { buildStory } from './story.js';
import { renderSlide, slideAccent } from './share-card.js';

// The whole Wrapped as one self-contained document: no fonts, images, scripts
// or requests beyond itself. Slides are the same SVG posters the share button
// saves, so nothing reaches the page except through their escaped text nodes.

const STYLE = `
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:#121212;color:#fff;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;overflow:hidden}
#deck{height:100vh;height:100dvh;overflow-y:auto;scroll-snap-type:y mandatory;scrollbar-width:none;outline:none}
#deck::-webkit-scrollbar{display:none}
.slide{height:100vh;height:100dvh;scroll-snap-align:start;scroll-snap-stop:always;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:44px 16px 20px;
  background:radial-gradient(90% 70% at 18% 0%,color-mix(in srgb,var(--accent) 20%,#121212),#121212 72%)}
.card{height:min(calc(100dvh - 148px),calc((100vw - 32px)*16/9));aspect-ratio:9/16;border-radius:28px;overflow:hidden;cursor:pointer;
  box-shadow:0 30px 80px rgba(0,0,0,.55);transform:scale(.94);opacity:.5;transition:transform .6s cubic-bezier(.2,.8,.2,1),opacity .4s}
.slide.on .card{transform:none;opacity:1}
.card svg{display:block;width:100%;height:100%}
.rise{opacity:0;transform:translateY(46px);transition:opacity .6s,transform .7s cubic-bezier(.2,.8,.2,1);transition-delay:calc(var(--i)*110ms + 150ms)}
.on .rise{opacity:1;transform:none}
.bar{transform-box:fill-box;transform-origin:left center;transform:scaleX(0);transition:transform .9s cubic-bezier(.2,.8,.2,1) .7s}
.on .bar{transform:none}
.blob{transform-box:fill-box;transform-origin:center}
.on .blob{animation:morph var(--time) ease-in-out infinite}
@keyframes morph{50%{transform:translate(var(--dx),var(--dy)) scale(var(--grow))}}
.actions{display:flex;gap:10px;height:48px}
button{font:inherit;font-weight:700;font-size:16px;border:0;border-radius:999px;padding:0 24px;height:48px;cursor:pointer;color:#121212;background:#fff;transition:transform .15s}
button:hover{transform:scale(1.05)}
button:focus-visible,.card:focus-visible{outline:3px solid #fff;outline-offset:3px}
button.quiet{background:rgba(255,255,255,.12);color:#fff}
button[disabled]{opacity:.6;cursor:progress}
#progress{position:fixed;top:14px;left:50%;translate:-50%;width:min(92vw,560px);display:flex;gap:5px;z-index:2}
#progress i{flex:1;height:4px;border-radius:2px;background:rgba(255,255,255,.25);transition:background .3s}
#progress i.done{background:#fff}
#badge{position:fixed;top:28px;left:50%;translate:-50%;font-weight:700;font-size:12px;letter-spacing:.12em;white-space:nowrap;opacity:.8;z-index:2}
#hint{position:fixed;right:18px;bottom:18px;font-size:13px;opacity:.55}
#toast{position:fixed;left:50%;bottom:84px;translate:-50%;background:#fff;color:#111;font-weight:600;font-size:14px;padding:10px 16px;border-radius:12px;opacity:0;transition:opacity .25s;pointer-events:none;z-index:3}
#toast.show{opacity:1}
@media (max-width:640px){#hint{display:none}.slide{padding-top:36px}.card{border-radius:20px}}
@media (prefers-reduced-motion:reduce){.rise,.bar,.card{transition:none}.on .blob{animation:none}}
`;

// Runs in the browser. It only reads the posters already in the document.
function client() {
  const deck = document.getElementById('deck');
  const slides = [...document.querySelectorAll('.slide')];
  const marks = [...document.querySelectorAll('#progress i')];
  const toast = document.getElementById('toast');
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let current = -1;

  function compact(value) {
    const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [size, unit] of units) {
      if (value < size) continue;
      const scaled = value / size;
      return (scaled >= 100 ? Math.round(scaled) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)) + unit;
    }
    return String(Math.round(value));
  }
  function countUp(node) {
    const { count, prefix, suffix, decimals, final } = node.dataset;
    const target = Number(count);
    if (calm || !Number.isFinite(target)) { node.textContent = final; return; }
    const started = performance.now();
    const digits = Number(decimals) || 0;
    function frame(now) {
      const progress = Math.min(1, (now - started - 250) / 1300);
      if (progress >= 1) { node.textContent = final; return; }
      const value = target * (1 - Math.pow(1 - Math.max(0, progress), 4));
      node.textContent = prefix + (node.dataset.compact ? compact(value)
        : value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })) + suffix;
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
  function show(index) {
    if (index === current) return;
    current = index;
    slides.forEach((slide, i) => slide.classList.toggle('on', i === index));
    marks.forEach((mark, i) => mark.classList.toggle('done', i <= index));
    slides[index].querySelectorAll('[data-count]').forEach(countUp);
  }
  const go = index => slides[Math.max(0, Math.min(slides.length - 1, index))].scrollIntoView({ behavior: calm ? 'auto' : 'smooth' });
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) show(slides.indexOf(entry.target));
  }, { root: deck, threshold: 0.6 });
  slides.forEach(slide => observer.observe(slide));
  addEventListener('keydown', event => {
    if (event.target.closest('button')) return;
    if (['ArrowDown', 'ArrowRight', 'PageDown', ' '].includes(event.key)) { event.preventDefault(); go(current + 1); }
    if (['ArrowUp', 'ArrowLeft', 'PageUp'].includes(event.key)) { event.preventDefault(); go(current - 1); }
    if (event.key === 'Home') go(0);
    if (event.key === 'End') go(slides.length - 1);
  });

  function notify(message) {
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => toast.classList.remove('show'), 2600);
  }
  // Draw the poster, at full size and with its final numbers, into a PNG.
  async function image(slide) {
    const poster = slide.querySelector('svg').cloneNode(true);
    poster.querySelectorAll('[data-final]').forEach(node => { node.textContent = node.dataset.final; });
    poster.querySelectorAll('[class]').forEach(node => node.removeAttribute('class'));
    const source = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(poster)], { type: 'image/svg+xml' }));
    try {
      const picture = new Image();
      await new Promise((resolve, reject) => { picture.onload = resolve; picture.onerror = reject; picture.src = source; });
      const canvas = document.createElement('canvas');
      canvas.width = 1080;
      canvas.height = 1920;
      canvas.getContext('2d').drawImage(picture, 0, 0, 1080, 1920);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('empty image');
      return new File([blob], `slopify-wrapped-${document.body.dataset.year}-${slide.dataset.id}.png`, { type: 'image/png' });
    } finally { URL.revokeObjectURL(source); }
  }
  function save(file) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    notify(`Saved ${file.name}`);
  }
  for (const slide of slides) {
    const [share, download] = slide.querySelectorAll('button');
    const run = (button, action) => button.addEventListener('click', async () => {
      button.disabled = true;
      try { await action(await image(slide)); }
      catch (error) { if (error.name !== 'AbortError') notify('Could not make the image in this browser.'); }
      button.disabled = false;
    });
    run(download, save);
    run(share, async file => {
      // The words go with the image where the share sheet takes both.
      const post = [{ files: [file], text: document.body.dataset.share }, { files: [file] }].find(post => navigator.canShare?.(post));
      if (post) await navigator.share(post);
      else save(file);
    });
    slide.querySelector('.card').addEventListener('click', () => go(slides.indexOf(slide) + 1));
  }
  // An address ending in #cost opens on that screen.
  const first = Math.max(0, slides.findIndex(slide => slide.dataset.id === location.hash.slice(1)));
  if (first) slides[first].scrollIntoView();
  show(first);
  deck.focus();
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

export function renderPage(summary, { demo = false } = {}) {
  const year = Number(summary.year);
  const story = buildStory(summary);
  const note = demo ? 'demo · synthetic data, not real usage' : undefined;
  // What Share posts beside the image. The tag is how shared cards can be found again.
  const words = `${demo ? 'A demo of Slopify Wrapped: your AI coding year, wrapped.' : 'My AI coding year, wrapped.'} Make yours: slopifywrapped.dev #SlopifyWrapped`;
  const slides = story.map(slide => `<section class="slide" data-id="${escapeHtml(slide.id)}" style="--accent:${slideAccent(slide)}">
<div class="card">${renderSlide(slide, { year, ...(note ? { note } : {}) })}</div>
<div class="actions"><button type="button">Share</button><button type="button" class="quiet">Save image</button></div>
</section>`).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Slopify Wrapped ${year}</title>
<style>${STYLE}</style>
</head>
<body data-year="${year}" data-share="${escapeHtml(words)}">
<nav id="progress" aria-hidden="true">${story.map(() => '<i></i>').join('')}</nav>
${demo ? '<div id="badge">DEMO · SYNTHETIC DATA</div>' : ''}
<main id="deck" tabindex="-1">
${slides}
</main>
<div id="hint">↑ ↓ or scroll</div>
<div id="toast" role="status"></div>
<script>(${client.toString()})();</script>
</body>
</html>
`;
}
