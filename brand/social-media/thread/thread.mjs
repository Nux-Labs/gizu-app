// X thread visuals, text free: app screens, landing art and the ASCII chameleon on ink.
// Screens are captured from landing/demo.html at 3x (see screen-*.png).
// Usage: node brand/social-media/thread/thread.mjs  (needs playwright-core resolvable)

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { createStyler, frame, hash } from '../../../landing/src/chameleon/field.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const LOGOS = pathToFileURL(join(HERE, '../../../landing/public/logos')).href
const W = 1600
const H = 900

const INK = '#04060a'
const CYAN = '#7ce8f2'
const VIOLET = '#b9a6ff'
const FONT = pathToFileURL(join(HERE, '../../../landing/public/fonts/HelveticaNeue-500.ttf')).href
const logoPath = readFileSync(join(HERE, '../../../frontend/public/gizulogo.svg'), 'utf8').match(/ d="([^"]+)"/)[1]
const logo = (h) => `<svg viewBox="0 0 638 866" height="${h}" style="display:block;overflow:visible">
  <defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${CYAN}"/><stop offset="1" stop-color="${VIOLET}"/></linearGradient></defs>
  <path d="${logoPath}" fill="url(#lg)"/></svg>`
const DUST =['.', '.', '.', '-', "'", ',', '·']

function field({ anchorX, anchorY, scale, time = 4.6, dust = true, cw = 12, ch = 18 }) {
  const fs = Math.round(ch * 0.74)
  const grid = []
  for (let x = cw; x < W; x += cw) grid.push(`<rect x="${x}" width="1" height="${H}"/>`)
  for (let y = ch; y < H; y += ch) grid.push(`<rect y="${y}" width="${W}" height="1"/>`)
  const glyphs = []
  const text = (g, x, y, fill) =>
    `<text x="${x + cw / 2}" y="${y + ch / 2 + 0.5}" fill="${fill}">${g.replace('&', '&amp;').replace('<', '&lt;')}</text>`
  if (dust) {
    const cols = W / cw
    const rows = H / ch
    for (let i = 0; i < (cols * rows) / 90; i++) {
      const a = (0.1 + hash(i, 3, 7) * 0.25).toFixed(3)
      glyphs.push(text(DUST[(hash(i, 4, 7) * DUST.length) | 0], ((hash(i, 1, 7) * cols) | 0) * cw, ((hash(i, 2, 7) * rows) | 0) * ch, `rgba(150,172,205,${a})`))
    }
  }
  const tiles = []
  for (const c of scale ? frame({ width: W, height: H, cw, ch, anchorX, anchorY, scale }, time, createStyler()) : []) {
    if (c.tile) tiles.push(`<rect x="${c.x + 1}" y="${c.y + 1}" width="${cw - 2}" height="${ch - 2}" fill="${c.tile}"/>`)
    glyphs.push(text(c.glyph, c.x, c.y, c.color))
  }
  return `<svg class="abs" width="${W}" height="${H}">
    <g fill="rgba(255,255,255,0.025)">${grid.join('')}</g><g>${tiles.join('')}</g>
    <g font-family="Menlo, Consolas, monospace" font-weight="500" font-size="${fs}" text-anchor="middle" dominant-baseline="middle">${glyphs.join('')}</g></svg>`
}

const glows = (spots) =>
  spots.map(([x, y, r, c, a]) => `<div class="abs" style="background:radial-gradient(${r}px ${r}px at ${x}px ${y}px, ${c}${a}, transparent 70%)"></div>`).join('')

// phone at its native 390x845 point size, scaled by s
const phone = (screen, { x, y, s = 1, rot = 0, z = 1 }) => `
  <div class="phone" style="left:${x}px;top:${y}px;transform:translate(-50%,-50%) rotate(${rot}deg) scale(${s});z-index:${z}">
    <img src="screen-${screen}.png" width="390" height="845"></div>`

// Glass tile, the app's icon well (Review screen shield) at poster scale.
const tile = (inner, { x, y, size, glow = 0, rot = 0, o = 1, blur = 0 }) => `
  <div class="tile" style="left:${x}px;top:${y}px;width:${size}px;height:${size}px;border-radius:${size * 0.28}px;
    transform:translate(-50%,-50%) rotate(${rot}deg);opacity:${o};${blur ? `filter:blur(${blur}px);` : ''}
    box-shadow:0 40px 90px -30px rgba(0,0,0,0.9)${glow ? `, 0 0 ${glow}px -10px ${CYAN}66, inset 0 0 0 1px ${CYAN}40` : ''}">${inner}</div>`

const img = (file, size) => `<img src="${LOGOS}/${file}" style="width:${size}px;height:${size}px;border-radius:${size / 2}px;object-fit:contain">`
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>
  @font-face { font-family: 'HN'; font-weight: 500; src: url('${FONT}'); }
  * { margin: 0; box-sizing: border-box; }
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: ${INK}; }
  body { position: relative; }
  .abs { position: absolute; inset: 0; }
  .phone { position: absolute; padding: 11px; border-radius: 58px; background: linear-gradient(160deg, #1a212c, #0a0e15 60%);
    border: 1px solid rgba(255,255,255,0.12);
    box-shadow: 0 0 0 1px rgba(0,0,0,0.6), 0 60px 140px -40px rgba(0,0,0,0.9), 0 0 120px -30px ${CYAN}55; }
  .phone img { display: block; border-radius: 47px; }
  .tile { position: absolute; display: flex; align-items: center; justify-content: center;
    background: linear-gradient(155deg, #161d28, #0a0e15 70%); border: 1px solid rgba(255,255,255,0.1); }
  .fade { position: absolute; inset: 0; background: radial-gradient(ellipse 70% 70% at 50% 50%, transparent 55%, ${INK} 100%); }
</style></head><body>${body}</body></html>`


const SHOTS = {
  // Cover: logo and wordmark, the chameleon camouflaged beside it.
  '1-confidential': page(`
    ${glows([[1080, 470, 820, CYAN, '20'], [1320, 760, 640, VIOLET, '26'], [400, 420, 560, CYAN, '12']])}
    ${field({ anchorX: 0.68, anchorY: 0.56, scale: 270 })}
    <div class="abs" style="background:linear-gradient(90deg, ${INK} 0%, ${INK}d9 30%, transparent 58%)"></div>
    <div class="fade"></div>
    <div style="position:absolute;left:150px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:40px">
      <div style="filter:drop-shadow(0 0 40px rgba(124,232,242,0.45))">${logo(190)}</div>
      <span style="font:500 150px/1 'HN','Helvetica Neue',Arial,sans-serif;letter-spacing:-0.045em;color:#f1f4f8">Gizu</span>
    </div>`),

  // Scattered to one app: protocols and chains float around a single Earn screen.
  '2-one-app': page(`
    ${glows([[800, 470, 820, CYAN, '1a'], [1100, 760, 600, VIOLET, '22'], [420, 260, 520, VIOLET, '14']])}
    ${field({ dust: true })}
    <div class="fade"></div>
    ${tile(img('morpho.png', 60), { x: 330, y: 250, size: 132, rot: -8 })}
    ${tile(img('usdc.png', 64), { x: 520, y: 470, size: 148, rot: 5, glow: 60 })}
    ${tile(img('aave.png', 52), { x: 270, y: 640, size: 116, rot: 7, o: 0.7, blur: 1 })}
    ${tile(img('ethereum.svg', 40), { x: 140, y: 420, size: 92, rot: -4, o: 0.45, blur: 2 })}
    ${tile(img('curvance.png', 60), { x: 1270, y: 260, size: 132, rot: 8 })}
    ${tile(img('monad.png', 64), { x: 1090, y: 520, size: 148, rot: -5, glow: 60 })}
    ${tile(img('robinhood-chain.svg', 52), { x: 1330, y: 660, size: 116, rot: -7, o: 0.7, blur: 1 })}
    ${phone('earn', { x: 800, y: 470, s: 0.86, z: 2 })}`),

  // Trackable to confidential: your portfolio, on your phone, out of sight of trackers.
  '3-shielded': page(`
    ${glows([[800, 470, 820, CYAN, '20'], [1120, 760, 640, VIOLET, '26'], [460, 760, 520, VIOLET, '16']])}
    ${field({ dust: true })}
    <div class="fade"></div>
    ${phone('home', { x: 800, y: 470, s: 0.86, z: 2 })}`),

  // How it works: pick an asset, approve with your passkey.
  '4-how-it-works': page(`
    ${glows([[620, 470, 700, CYAN, '1e'], [1000, 520, 700, VIOLET, '22']])}
    ${field({ dust: true })}
    <div class="fade"></div>
    ${phone('vault', { x: 610, y: 480, s: 0.82, rot: -4 })}
    ${phone('review', { x: 990, y: 470, s: 0.86, rot: 3, z: 2 })}`),

  // Close: the app itself, three screens.
  '5-live': page(`
    ${glows([[800, 520, 900, CYAN, '1e'], [1150, 760, 700, VIOLET, '24'], [420, 760, 600, VIOLET, '18']])}
    ${field({ dust: true })}
    <div class="fade"></div>
    ${phone('earn', { x: 470, y: 560, s: 0.82, rot: -9 })}
    ${phone('review', { x: 1130, y: 560, s: 0.82, rot: 9 })}
    ${phone('home', { x: 800, y: 520, s: 0.92, z: 2 })}`),
}

const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright-core')
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' })
const tab = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 2 })
for (const [name, html] of Object.entries(SHOTS)) {
  const src = join(HERE, `${name}.html`)
  writeFileSync(src, html)
  await tab.goto(pathToFileURL(src).href, { waitUntil: 'load' })
  await tab.screenshot({ path: join(HERE, `${name}.png`) })
  console.log(`${name}.png written`)
}
await browser.close()
