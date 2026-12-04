// Waitlist email assets: the ASCII chameleon striking with its tongue as a looping GIF, plus the Gizu wordmark as a PNG.
// Email clients don't run canvas, SVG or web fonts reliably, so everything visual ships as images.
// Usage: PLAYWRIGHT=<path to playwright-core> node brand/email/render.mjs   (needs ffmpeg on PATH)

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createStyler, frame } from '../../landing/src/chameleon/field.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '../..')
const OUT = join(HERE, 'assets')
const INK = '#04060a'
const W = 560, H = 220, CW = 8, CH = 12, FPS = 20
// One tongue strike sits at t≈5.33–5.98 (field.ts pose); play 3.6→6.9 forward then back, so the loop is seamless
// and stays inside the first palette's hold. The strike is symmetric, so it reads the same both ways.
const T0 = 3.6, T1 = 6.9

const logoPath = readFileSync(join(ROOT, 'frontend/public/gizulogo.svg'), 'utf8').match(/ d="([^"]+)"/)[1]
// inlined: setContent pages can't load file:// fonts
const font = (w) => 'data:font/ttf;base64,' + readFileSync(join(ROOT, `landing/public/fonts/HelveticaNeue-${w}.ttf`)).toString('base64')

const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright-core')
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge' })
const tab = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 2 })
tab.on('pageerror', (e) => console.error('page:', e.message))
mkdirSync(OUT, { recursive: true })

// Wordmark: gradient mark + "Gizu", transparent background, 2x for retina (shown at 104x28).
await tab.setViewportSize({ width: 104, height: 28 })
await tab.setContent(`<style>@font-face{font-family:HN;font-weight:500;src:url('${font(500)}')}*{margin:0}html,body{background:transparent}</style>
  <div style="display:flex;align-items:center;gap:9px;height:28px"><svg viewBox="0 0 638 866" height="24"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7ce8f2"/><stop offset="1" stop-color="#b9a6ff"/></linearGradient></defs><path d="${logoPath}" fill="url(#g)"/></svg>
  <span style="font:500 22px/1 HN;letter-spacing:-0.03em;color:#f1f4f8">Gizu</span></div>`)
await tab.evaluate(() => document.fonts.ready)
await tab.screenshot({ path: join(OUT, 'gizu-wordmark.png'), omitBackground: true })

// Chameleon GIF.
await tab.setViewportSize({ width: W, height: H })
await tab.setContent(`<style>*{margin:0}html,body{background:${INK}}</style><canvas id="c" style="width:${W}px;height:${H}px"></canvas>
<script>const c=document.getElementById('c'),o=c.getContext('2d');c.width=${W * 2};c.height=${H * 2};o.scale(2,2)
window.draw=(cells)=>{o.fillStyle='${INK}';o.fillRect(0,0,${W},${H})
  // soft glows that fade to pure ink before the edges, so the GIF sits seamlessly on the email background
  for(const [x,y,r,col] of [[220,110,200,'124,232,242'],[370,130,170,'185,166,255']]){const g=o.createRadialGradient(x,y,0,x,y,r);g.addColorStop(0,'rgba('+col+',0.09)');g.addColorStop(1,'rgba('+col+',0)');o.fillStyle=g;o.fillRect(0,0,${W},${H})}
  o.font='500 9px Menlo, Consolas, monospace';o.textAlign='center';o.textBaseline='middle'
  for(const k of cells){if(k.tile){o.fillStyle=k.tile;o.fillRect(k.x+0.5,k.y+0.5,${CW - 1},${CH - 1})}o.fillStyle=k.color;o.fillText(k.glyph,k.x+${CW / 2},k.y+${CH / 2}+0.5)}}</script>`)
const styler = createStyler()
const layout = { width: W, height: H, cw: CW, ch: CH, anchorX: 0.365, anchorY: 0.45, scale: 90 }
const tmp = join(OUT, 'frames')
mkdirSync(tmp, { recursive: true })
const n = Math.round((T1 - T0) * FPS)
const times = [...Array(n).keys()].map((i) => T0 + i / FPS)
const loop = [...times, ...times.slice(1, -1).reverse()]
for (const [i, t] of loop.entries()) {
  await tab.evaluate((cells) => window.draw(cells), frame(layout, t, styler))
  await tab.screenshot({ path: join(tmp, `${String(i).padStart(4, '0')}.png`) })
}
await browser.close()

const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(tmp, '%04d.png'),
  '-vf', 'split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
  '-loop', '0', join(OUT, 'chameleon.gif')], { stdio: 'inherit' })
if (ff.status) throw new Error('ffmpeg failed')
spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', join(tmp, String(Math.round((5.65 - T0) * FPS)).padStart(4, '0') + '.png'), join(OUT, 'chameleon-still.png')], { stdio: 'inherit' })
rmSync(tmp, { recursive: true })
console.log('assets written to', OUT)
