// X post: comparison table, Gizu vs popular crypto investing apps.
// Kurage brand, same as brand/gizu-x.mjs: ink, cyan to violet, Geist, the app's ASCII chameleon.
// Competitor facts reflect public product information as of December 2026; re-check before reposting.
// Usage: node brand/social-media/gizu-vs-crypto-apps.mjs  (writes .html, then renders .png with Chrome)

import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { createStyler, frame, hash } from '../../landing/src/chameleon/field.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const NAME = 'gizu-vs-crypto-apps'
const TIME = Number(process.env.GIZU_TIME ?? 4.6)
const W = 1600
const H = 900

const INK = '#04060a'
const CYAN = '#7ce8f2'
const VIOLET = '#b9a6ff'
const TEXT = '#f1f4f8'
const MUTED = 'rgba(241,244,248,0.5)'
const FAINT = 'rgba(241,244,248,0.28)'

// y = yes, p = limited, n = no, x = not applicable
const APPS = ['Gizu', 'Fomo', 'Moonshot', 'Robinhood', 'Coinbase']
const ROWS = [
  {
    title: 'Confidentiality',
    sub: 'Unlinkable holdings',
    cells: [['y'], ['n', 'Public trade feed'], ['n', 'One public wallet'], ['x', 'Broker sees all'], ['x', 'Exchange sees all']],
  },
  {
    title: 'Any chain in, any asset out',
    sub: 'Fund from any chain, buy any asset',
    cells: [['y'], ['p', '4 chains'], ['p', 'Solana-first'], ['p', 'Select networks'], ['p', 'Select networks']],
  },
  {
    title: 'Yield vaults',
    sub: 'Invest in DeFi vaults in-app',
    cells: [['y'], ['n', 'Trading only'], ['n', 'Trading only'], ['n', 'Staking only'], ['p', 'USDC vaults only']],
  },
  {
    title: 'Non-custodial',
    sub: 'Only you control your funds',
    cells: [['y'], ['y'], ['y'], ['n', 'Custodial'], ['n', 'Custodial']],
  },
]

const logoPath = readFileSync(join(HERE, '../../frontend/public/gizulogo.svg'), 'utf8').match(/ d="([^"]+)"/)[1]
const logo = (h) =>
  `<svg viewBox="0 0 638 866" height="${h}" style="display:block;overflow:visible">
    <path d="${logoPath}" fill="url(#cv)"/></svg>`

const mark = (kind, size = 40) => {
  const inner = {
    y: `<circle cx="20" cy="20" r="19" fill="url(#cv)"/>
        <path d="M11 20.5l6 6 12-13" stroke="${INK}" stroke-width="3.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
    p: `<circle cx="20" cy="20" r="17.5" fill="none" stroke="${VIOLET}" stroke-width="2.6"/>
        <path d="M20 6.5a13.5 13.5 0 0 1 0 27z" fill="${VIOLET}"/>`,
    n: `<circle cx="20" cy="20" r="17.5" fill="none" stroke="rgba(241,244,248,0.22)" stroke-width="2.6"/>
        <path d="M13.5 13.5l13 13M26.5 13.5l-13 13" stroke="rgba(241,244,248,0.5)" stroke-width="3" stroke-linecap="round"/>`,
    x: `<circle cx="20" cy="20" r="17.5" fill="none" stroke="rgba(241,244,248,0.22)" stroke-width="2.6" stroke-dasharray="3.5 4.5"/>
        <path d="M13 20h14" stroke="rgba(241,244,248,0.5)" stroke-width="3" stroke-linecap="round"/>`,
  }[kind]
  return `<svg width="${size}" height="${size}" viewBox="0 0 40 40">${inner}</svg>`
}

const DUST = ['.', '.', '.', '-', '-', "'", ',', '·']

// Faint cell grid, drifting dust and the chameleon mosaic, as one SVG layer (from brand/gizu-x.mjs).
function field(width, height, { anchorX, anchorY, scale, cw = 10, ch = 15 }) {
  const fs = Math.round(ch * 0.74)
  const out = []
  for (let x = cw; x < width; x += cw) out.push(`<rect x="${x}" width="1" height="${height}"/>`)
  for (let y = ch; y < height; y += ch) out.push(`<rect y="${y}" width="${width}" height="1"/>`)
  const grid = `<g fill="rgba(255,255,255,0.03)">${out.join('')}</g>`
  const glyphs = []
  const text = (g, x, y, fill) =>
    `<text x="${x + cw / 2}" y="${y + ch / 2 + 0.5}" fill="${fill}">${g.replace('&', '&amp;').replace('<', '&lt;')}</text>`
  const cols = width / cw
  const rows = height / ch
  for (let i = 0; i < (cols * rows) / 80; i++) {
    const col = (hash(i, 1, 7) * cols) | 0
    const row = (hash(i, 2, 7) * rows) | 0
    const a = (0.14 + hash(i, 3, 7) * 0.3).toFixed(3)
    glyphs.push(text(DUST[(hash(i, 4, 7) * DUST.length) | 0], col * cw, row * ch, `rgba(150,172,205,${a})`))
  }
  const tiles = []
  for (const c of frame({ width, height, cw, ch, anchorX, anchorY, scale }, TIME, createStyler())) {
    if (c.tile) tiles.push(`<rect x="${c.x + 1}" y="${c.y + 1}" width="${cw - 2}" height="${ch - 2}" fill="${c.tile}"/>`)
    glyphs.push(text(c.glyph, c.x, c.y, c.color))
  }
  return `<svg class="abs" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    ${grid}<g>${tiles.join('')}</g>
    <g font-family="Geist Mono, ui-monospace, Menlo, monospace" font-weight="500" font-size="${fs}"
       text-anchor="middle" dominant-baseline="middle">${glyphs.join('')}</g></svg>`
}

const glows = (spots) =>
  spots.map(([x, y, r, c, a]) =>
    `<div class="abs" style="background: radial-gradient(${r}px ${r}px at ${x}px ${y}px, ${c}${a}, transparent 70%)"></div>`).join('')

// App Store icons in ./logos (fetched from the iTunes Search API); Gizu is drawn in brand colours.
const icon = (a) => a === 'Gizu'
  ? `<div class="ic gz">${logo(30)}</div>`
  : `<img class="ic" src="logos/${a.toLowerCase()}.png" alt="${a}">`
const head = APPS.map((a, i) => `<div class="ch${i ? '' : ' me'}">${icon(a)}</div>`).join('')
const body = ROWS.map((row) => `
  <div class="row">
    <div class="label"><div class="rt">${row.title}</div><div class="rs">${row.sub}</div></div>
    ${row.cells.map(([k, note], i) => `
      <div class="cell${i ? '' : ' me'}">${mark(k)}${note ? `<div class="note">${note}</div>` : ''}</div>`).join('')}
  </div>`).join('')

const legend = [['y', 'Yes'], ['p', 'Limited'], ['n', 'No'], ['x', 'Not applicable']]
  .map(([k, t]) => `<span class="lg">${mark(k, 20)}${t}</span>`).join('')

const html = `<!doctype html>
<html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=block" rel="stylesheet">
<style>
  * { margin: 0; box-sizing: border-box; }
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: ${INK}; }
  body { position: relative; font-family: Geist, 'Helvetica Neue', Arial, sans-serif; color: ${TEXT}; }
  .abs { position: absolute; inset: 0; }
  .grad { background: linear-gradient(100deg, ${CYAN}, ${VIOLET}); -webkit-background-clip: text; background-clip: text; color: transparent; }
  .mono { font-family: 'Geist Mono', ui-monospace, Menlo, monospace; }

  .brand { position: absolute; left: 80px; top: 56px; display: flex; align-items: center; gap: 14px; }
  .brand span { font-size: 26px; font-weight: 500; letter-spacing: -0.03em; }
  h1 { position: absolute; left: 80px; top: 140px; font-size: 58px; font-weight: 600; line-height: 1; letter-spacing: -0.045em; }
  h1 .m { color: ${MUTED}; }
  .sub { position: absolute; left: 82px; top: 204px; font-size: 22px; color: ${MUTED}; letter-spacing: -0.01em; }

  .table { position: absolute; left: 80px; right: 80px; top: 262px; padding: 0 28px;
           background: rgba(10,14,21,0.82); border: 1px solid rgba(255,255,255,0.09); border-radius: 28px;
           backdrop-filter: blur(6px); }
  .grid { display: grid; grid-template-columns: 412px repeat(5, 1fr); }
  .row { display: contents; }
  .head > div, .row > div { border-bottom: 1px solid rgba(255,255,255,0.06); }
  .row:last-child > div { border-bottom: 0; }
  .ch { height: 92px; display: flex; align-items: center; justify-content: center; }
  .ic { width: 56px; height: 56px; border-radius: 14px; display: block;
        box-shadow: 0 0 0 1px rgba(255,255,255,0.14), 0 6px 18px rgba(0,0,0,0.45); }
  .gz { display: flex; align-items: center; justify-content: center; background: #0a0e15;
        box-shadow: 0 0 0 1.5px rgba(124,232,242,0.7), 0 0 24px rgba(124,232,242,0.28); }
  .gz svg { filter: drop-shadow(0 0 8px rgba(124,232,242,0.45)); }
  .label { height: 100px; display: flex; flex-direction: column; justify-content: center; gap: 6px; }
  .rt { font-size: 27px; font-weight: 600; letter-spacing: -0.03em; }
  .rs { font-size: 18px; color: ${MUTED}; }
  .cell { height: 100px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; }
  .note { font-size: 16px; color: ${MUTED}; }
  .me { position: relative; }

  .col { position: absolute; top: -14px; bottom: -14px; border-radius: 22px;
         background: linear-gradient(180deg, rgba(124,232,242,0.12), rgba(185,166,255,0.06));
         box-shadow: 0 0 40px rgba(124,232,242,0.14); }
  .col::before { content: ''; position: absolute; inset: 0; border-radius: 22px; padding: 1.5px;
         background: linear-gradient(180deg, ${CYAN}, ${VIOLET});
         -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
         -webkit-mask-composite: xor; mask-composite: exclude; }

  .foot { position: absolute; left: 80px; right: 80px; bottom: 40px; display: flex; align-items: center; justify-content: space-between; }
  .legend { display: flex; gap: 26px; }
  .lg { display: flex; align-items: center; gap: 9px; font-size: 17px; color: ${MUTED}; }
  .note-f { font-size: 12px; letter-spacing: 0.22em; text-transform: uppercase; color: ${FAINT}; background: ${INK}; padding: 4px 0 4px 14px; }
</style></head><body>
  <svg width="0" height="0" style="position:absolute"><defs>
    <linearGradient id="cv" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${CYAN}"/><stop offset="1" stop-color="${VIOLET}"/></linearGradient>
  </defs></svg>

  ${glows([[1260, 150, 560, CYAN, '22'], [1480, 300, 480, VIOLET, '26'], [300, 160, 520, CYAN, '10'], [700, 820, 700, VIOLET, '12']])}
  ${field(W, H, { anchorX: 0.835, anchorY: 0.17, scale: 100 })}
  <div class="abs" style="background: linear-gradient(90deg, ${INK} 0%, ${INK}cc 34%, transparent 62%)"></div>

  <div class="brand"><div style="filter: drop-shadow(0 0 12px rgba(124,232,242,0.4))">${logo(40)}</div><span>Gizu</span></div>
  <h1><span class="m">Invest on</span> <span class="grad">any chain.</span> <span class="m">Leave</span> <span class="grad">no trail.</span></h1>

  <div class="table">
    <div class="col" id="col"></div>
    <div class="grid">
      <div class="row head"><div></div>${head}</div>
      ${body}
    </div>
  </div>

  <div class="foot">
    <div class="legend">${legend}</div>
    <div class="mono note-f">Public product info · Dec 2026 · Not affiliated</div>
  </div>

  <script>
    // pin the highlight to the Gizu column
    const c = document.querySelector('.ch.me'), t = document.querySelector('.table'), col = document.getElementById('col')
    const r = c.getBoundingClientRect(), tr = t.getBoundingClientRect()
    col.style.left = (r.left - tr.left + 10) + 'px'
    col.style.width = (r.width - 20) + 'px'
  </script>
</body></html>`

const src = join(HERE, `${NAME}.html`)
writeFileSync(src, html)
console.log(`${NAME}.html written`)

const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome']
  .find(existsSync)
if (CHROME) {
  // virtual time lets the Google Fonts stylesheet and faces load before the shot
  execFileSync(CHROME, ['--headless', '--disable-gpu', '--hide-scrollbars', '--virtual-time-budget=6000',
    `--window-size=${W},${H}`, `--screenshot=${join(HERE, `${NAME}.png`)}`, pathToFileURL(src).href], { stdio: 'ignore' })
  console.log(`${NAME}.png written`)
}
