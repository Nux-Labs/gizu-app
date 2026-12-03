// X post: feature spotlight, "Spread across fresh wallets".
// Each investment lands in one to five new wallets, all controlled by one passkey, shown as one portfolio.
// Kurage brand, same as gizu-vs-crypto-apps.mjs: ink, cyan to violet, Geist, the app's ASCII chameleon.
// Addresses and balances are illustrative.
// Usage: node brand/social-media/fresh-wallets.mjs  (writes .html, then renders .png with Chrome)

import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { createStyler, frame, hash } from '../../landing/src/chameleon/field.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const NAME = 'fresh-wallets'
const TIME = Number(process.env.GIZU_TIME ?? 4.6)
const W = 1600
const H = 900

const INK = '#04060a'
const CYAN = '#7ce8f2'
const VIOLET = '#b9a6ff'
const TEXT = '#f1f4f8'
const MUTED = 'rgba(241,244,248,0.5)'
const FAINT = 'rgba(241,244,248,0.28)'

// one investment, five wallets; amounts sum to the position total
const WALLETS = [
  { addr: '0x7a3f…c91e', amount: 2140 },
  { addr: '0xe05b…4d27', amount: 3615 },
  { addr: '0x19c8…a6f3', amount: 1280 },
  { addr: '0xb42d…07e8', amount: 2905 },
  { addr: '0x5f9a…e13c', amount: 760 },
]
const TOTAL = WALLETS.reduce((s, w) => s + w.amount, 0)
const usd = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// cyan to violet, one stop per wallet
const mix = (t) => {
  const a = [0x7c, 0xe8, 0xf2], b = [0xb9, 0xa6, 0xff]
  return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('')
}
const TINT = WALLETS.map((_, i) => mix(i / (WALLETS.length - 1)))

const logoPath = readFileSync(join(HERE, '../../frontend/public/gizulogo.svg'), 'utf8').match(/ d="([^"]+)"/)[1]
const logo = (h) =>
  `<svg viewBox="0 0 638 866" height="${h}" style="display:block;overflow:visible">
    <path d="${logoPath}" fill="url(#cv)"/></svg>`

// 5x5 mirrored identicon, so each address looks like a distinct stranger
const identicon = (seed, color) => {
  const cells = []
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++)
      if (hash(seed, x * 7 + y, 3) > 0.48)
        for (const xx of new Set([x, 4 - x])) cells.push(`<rect x="${xx * 8}" y="${y * 8}" width="8" height="8" rx="1.5"/>`)
  return `<svg width="40" height="40" viewBox="0 0 40 40"><g fill="${color}">${cells.join('')}</g></svg>`
}

const fingerprint = (size, stroke) => `
  <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round">
    <path d="M12 11c0 3.5-1 6.5-3 9"/><path d="M8.5 7.5A5 5 0 0 1 17 11c0 1.6-.1 3.1-.4 4.5"/>
    <path d="M7 11a5 5 0 0 1 .4-2"/><path d="M15 11c0 2.8-.6 5.5-1.8 8"/><path d="M9.5 11a2.5 2.5 0 0 1 5 0"/>
    <path d="M5.5 5.5A9 9 0 0 1 21 11c0 .9 0 1.8-.1 2.6"/><path d="M3.2 15A9 9 0 0 1 3 11c0-1.3.3-2.5.8-3.6"/>
    <path d="M6.3 18.5c.8-1.6 1.2-3.3 1.2-5"/><path d="M17.5 19.5c.4-1 .7-2 .9-3"/></svg>`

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

// layout
const TOP = 318
const ROW = 80
const GAP = 14
const LEFT_X = 80
const LEFT_W = 600
const RIGHT_X = 940
const rowY = (i) => TOP + 46 + i * (ROW + GAP)
const HUB = { x: 810, y: rowY(2) + ROW / 2 }

// one strand per wallet, from its card to the passkey hub, then on to the portfolio card
const strands = WALLETS.map((_, i) => {
  const y = rowY(i) + ROW / 2
  const x0 = LEFT_X + LEFT_W
  return `<path d="M${x0} ${y} C ${x0 + 80} ${y}, ${HUB.x - 70} ${HUB.y}, ${HUB.x - 34} ${HUB.y}"
    stroke="${TINT[i]}" stroke-opacity="0.55" stroke-width="1.6" stroke-dasharray="3 6" fill="none"/>
    <circle cx="${x0}" cy="${y}" r="3.5" fill="${TINT[i]}"/>`
}).join('')

const cards = WALLETS.map((w, i) => `
  <div class="wl" style="top:${rowY(i)}px; left:${LEFT_X + [0, 22, 6, 30, 12][i]}px; width:${LEFT_W - [0, 22, 6, 30, 12][i]}px">
    <div class="idn">${identicon(i + 11, TINT[i])}</div>
    <div class="wm">
      <div class="addr mono">${w.addr}</div>
      <div class="meta">New wallet · no prior history</div>
    </div>
    <div class="amt mono">${usd(w.amount)}</div>
  </div>`).join('')

const bar = WALLETS.map((w, i) =>
  `<div style="flex:${w.amount}; background:${TINT[i]}"></div>`).join('')
const split = WALLETS.map((w, i) => `
  <div class="sp"><i style="background:${TINT[i]}"></i><span class="mono">${w.addr.slice(0, 6)}</span><b class="mono">${Math.round((w.amount / TOTAL) * 100)}%</b></div>`).join('')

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
  .kicker { position: absolute; left: 82px; top: 132px; font-size: 13px; letter-spacing: 0.24em; text-transform: uppercase; color: ${CYAN}; }
  h1 { position: absolute; left: 80px; top: 162px; font-size: 62px; font-weight: 600; line-height: 1; letter-spacing: -0.045em; }
  h1 .m { color: ${MUTED}; }
  .sub { position: absolute; left: 82px; top: 238px; font-size: 23px; color: ${MUTED}; letter-spacing: -0.01em; }
  .sub b { color: ${TEXT}; font-weight: 500; }

  .lbl { position: absolute; top: ${TOP}px; font-size: 13px; letter-spacing: 0.22em; text-transform: uppercase; color: ${FAINT}; }

  .wl { position: absolute; height: ${ROW}px; display: flex; align-items: center; gap: 18px; padding: 0 24px 0 20px;
        background: rgba(10,14,21,0.86); border: 1px dashed rgba(255,255,255,0.13); border-radius: 18px; }
  .idn { width: 48px; height: 48px; border-radius: 12px; background: rgba(255,255,255,0.04);
         display: flex; align-items: center; justify-content: center; }
  .idn svg { width: 32px; height: 32px; opacity: 0.85; }
  .wm { flex: 1; display: flex; flex-direction: column; gap: 6px; }
  .addr { font-size: 21px; letter-spacing: -0.01em; }
  .meta { font-size: 15px; color: ${MUTED}; }
  .amt { font-size: 21px; color: ${MUTED}; }

  .hub { position: absolute; left: ${HUB.x - 34}px; top: ${HUB.y - 34}px; width: 68px; height: 68px; border-radius: 50%;
         display: flex; align-items: center; justify-content: center; background: #0a0e15;
         box-shadow: 0 0 0 1.5px rgba(124,232,242,0.75), 0 0 34px rgba(124,232,242,0.32); }
  .hub-l { position: absolute; left: ${HUB.x - 60}px; width: 120px; top: ${HUB.y + 46}px; text-align: center;
           font-size: 12px; letter-spacing: 0.2em; text-transform: uppercase; color: ${MUTED}; }

  .pf { position: absolute; left: ${RIGHT_X}px; right: 80px; top: ${TOP + 46}px; height: ${5 * ROW + 4 * GAP}px;
        padding: 34px 38px; border-radius: 28px; background: rgba(10,14,21,0.9); backdrop-filter: blur(6px);
        display: flex; flex-direction: column; }
  .pf::before { content: ''; position: absolute; inset: 0; border-radius: 28px; padding: 1.5px;
         background: linear-gradient(160deg, ${CYAN}, ${VIOLET});
         -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
         -webkit-mask-composite: xor; mask-composite: exclude; }
  .pf { box-shadow: 0 0 60px rgba(124,232,242,0.12); }
  .pf-h { display: flex; align-items: center; justify-content: space-between; }
  .pf-t { font-size: 20px; color: ${MUTED}; }
  .chip { display: flex; align-items: center; gap: 8px; font-size: 15px; color: ${CYAN};
          padding: 7px 14px 7px 10px; border-radius: 999px; background: rgba(124,232,242,0.08); border: 1px solid rgba(124,232,242,0.25); }
  .big { margin-top: 18px; font-size: 76px; font-weight: 600; letter-spacing: -0.05em; line-height: 1; }
  .pos { margin-top: 12px; font-size: 19px; color: ${MUTED}; }
  .pos b { color: ${TEXT}; font-weight: 500; }
  .bar { margin-top: 34px; height: 14px; border-radius: 999px; overflow: hidden; display: flex; gap: 3px; }
  .splits { margin-top: 18px; display: flex; justify-content: space-between; }
  .sp { display: flex; align-items: center; gap: 7px; font-size: 13px; color: ${MUTED}; }
  .sp i { width: 9px; height: 9px; border-radius: 3px; display: block; }
  .sp b { color: ${TEXT}; font-weight: 500; }

  .stats { margin-top: auto; display: grid; grid-template-columns: repeat(3, 1fr);
           border-top: 1px solid rgba(255,255,255,0.08); padding-top: 22px; }
  .stats div { display: flex; flex-direction: column; gap: 4px; }
  .stats div + div { padding-left: 26px; border-left: 1px solid rgba(255,255,255,0.08); }
  .stats b { font-size: 40px; font-weight: 600; letter-spacing: -0.04em; line-height: 1; }
  .stats span { font-size: 16px; color: ${MUTED}; }

  .foot { position: absolute; left: 80px; right: 80px; bottom: 40px; display: flex; align-items: center; justify-content: space-between; }
  .url { font-size: 18px; color: ${MUTED}; letter-spacing: -0.01em; }
  .note-f { font-size: 12px; letter-spacing: 0.22em; text-transform: uppercase; color: ${FAINT}; }
</style></head><body>
  <svg width="0" height="0" style="position:absolute"><defs>
    <linearGradient id="cv" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${CYAN}"/><stop offset="1" stop-color="${VIOLET}"/></linearGradient>
  </defs></svg>

  ${glows([[1260, 150, 560, CYAN, '22'], [1480, 360, 480, VIOLET, '26'], [300, 160, 520, CYAN, '10'], [1200, 820, 600, VIOLET, '14']])}
  ${field(W, H, { anchorX: 0.835, anchorY: 0.17, scale: 100 })}
  <div class="abs" style="background: linear-gradient(90deg, ${INK} 0%, ${INK}cc 34%, transparent 62%)"></div>

  <div class="brand"><div style="filter: drop-shadow(0 0 12px rgba(124,232,242,0.4))">${logo(40)}</div><span>Gizu</span></div>
  <div class="kicker mono">Feature · Fresh wallets</div>
  <h1><span class="m">One investment.</span> <span class="grad">Five fresh wallets.</span></h1>
  <div class="sub">No single address shows the full picture. <b>Gizu shows it to you as one portfolio.</b></div>

  <div class="lbl mono" style="left:${LEFT_X + 2}px">What a block explorer sees</div>
  <div class="lbl mono" style="left:${RIGHT_X + 2}px">What you see in Gizu</div>

  <svg class="abs" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    ${strands}
    <path d="M${HUB.x + 34} ${HUB.y} L ${RIGHT_X} ${HUB.y}" stroke="${CYAN}" stroke-opacity="0.8" stroke-width="2" fill="none"/>
  </svg>
  ${cards}
  <div class="hub">${fingerprint(34, CYAN)}</div>
  <div class="hub-l mono">1 passkey</div>

  <div class="pf">
    <div class="pf-h">
      <div class="pf-t">Yield vault position</div>
      <div class="chip">${fingerprint(18, CYAN)}Unlocked with Face ID</div>
    </div>
    <div class="big grad">${usd(TOTAL)}</div>
    <div class="pos"><b>1 position</b> · held across ${WALLETS.length} wallets you control</div>
    <div class="bar">${bar}</div>
    <div class="splits">${split}</div>
    <div class="stats">
      <div><b class="grad">${WALLETS.length}</b><span>fresh wallets</span></div>
      <div><b class="grad">1</b><span>passkey</span></div>
      <div><b class="grad">0</b><span>seed phrases</span></div>
    </div>
  </div>

  <div class="foot">
    <div class="url">gizu.io</div>
    <div class="mono note-f">Illustrative addresses and balances</div>
  </div>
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
