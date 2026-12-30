// Renders each poster as a looping cloth-banner video (cloth.html) to <name>.mp4.
// Usage: PLAYWRIGHT=<path to playwright-core> node brand/social-media/perps/render.mjs [name ...] [--frames 0,60,120 for stills]

import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, extname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '../../..')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png' }

const args = process.argv.slice(2)
const stillsAt = args.includes('--frames') ? args[args.indexOf('--frames') + 1].split(',').map(Number) : null
const names = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--frames')
const posters = names.length ? names : ['1-whale', '2-hunt', '3-perps']

const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    const body = await readFile(join(ROOT, path))
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' })
    res.end(body)
  } catch { res.writeHead(404); res.end() }
}).listen(0)
const base = `http://127.0.0.1:${server.address().port}`

const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright-core')
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge', args: ['--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'] })
const tab = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
tab.on('pageerror', (e) => console.error('page:', e.message))

const grab = () => tab.evaluate(() => document.querySelector('canvas').toDataURL('image/png').split(',')[1])

for (const name of posters) {
  await tab.goto(`${base}/brand/social-media/perps/cloth.html?capture&poster=/brand/social-media/perps/${name}.png`)
  await tab.waitForFunction(() => window.ready === true, null, { timeout: 120000 })
  if (stillsAt) {
    for (const f of stillsAt) {
      await tab.evaluate((n) => window.frame(n), f)
      await writeFile(join(process.env.STILLS ?? HERE, `${name}-f${f}.png`), Buffer.from(await grab(), 'base64'))
    }
    console.log(`${name} stills written`)
    continue
  }
  const frames = await tab.evaluate(() => window.FRAMES)
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', '60', '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(HERE, `${name}.mp4`)], { stdio: ['pipe', 'inherit', 'inherit'] })
  const t0 = Date.now()
  for (let f = 0; f < frames; f++) {
    await tab.evaluate((n) => window.frame(n), f)
    if (!ff.stdin.write(Buffer.from(await grab(), 'base64'))) await new Promise((r) => ff.stdin.once('drain', r))
    if (f % 60 === 0) console.log(`${name} ${f}/${frames} (${((Date.now() - t0) / 1000).toFixed(0)}s)`)
  }
  ff.stdin.end()
  await new Promise((r) => ff.on('close', r))
  console.log(`${name}.mp4 written`)
}
await browser.close()
server.close()
