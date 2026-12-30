// Perps thread: three looping motion videos in the chameleon ASCII language, with synthesized sound.
// Shapes are drawn to an offscreen canvas each frame, then sampled per glyph cell with the chameleon's ramp and tinted tiles.
// Writes <name>.mp4 (1920x1080, 30 fps, 8 s loop, AAC) and a <name>.png still.
// Usage: PLAYWRIGHT=<path to playwright-core> node brand/social-media/perps/posters.mjs [name ...]

import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { createStyler, frame, RAMP } from '../../../landing/src/chameleon/field.ts'
import { synth, wav as toWav } from './sound.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '../../..')
const W = 1600
const H = 900
const CW = 12
const CH = 18
const FPS = 30
const LOOP = 8

const INK = '#04060a'
const CYAN = '#7ce8f2'
const VIOLET = '#b9a6ff'
const font = (w) => pathToFileURL(join(ROOT, `landing/public/fonts/HelveticaNeue-${w}.ttf`)).href
const logoPath = readFileSync(join(ROOT, 'frontend/public/gizulogo.svg'), 'utf8').match(/ d="([^"]+)"/)[1]
const logo = (h) => `<svg viewBox="0 0 638 866" height="${h}" style="display:block">
  <defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${CYAN}"/><stop offset="1" stop-color="${VIOLET}"/></linearGradient></defs>
  <path d="${logoPath}" fill="url(#lg)"/></svg>`

const headline = (text, { x = 96, y = 84, size = 76, width = 900 } = {}) =>
  `<h1 style="position:absolute;left:${x}px;top:${y}px;width:${width}px;font:700 ${size}px/0.98 HN;letter-spacing:-0.045em;color:#f1f4f8">${text}</h1>`
const mark = `<div style="position:absolute;right:96px;top:92px;display:flex;align-items:center;gap:14px">${logo(34)}<span style="font:500 30px/1 HN;letter-spacing:-0.03em;color:#f1f4f8">Gizu</span></div>`
const glows = (spots) =>
  spots.map(([x, y, r, c, a]) => `<div class="abs" style="background:radial-gradient(${r}px ${r}px at ${x}px ${y}px, ${c}${a}, transparent 70%)"></div>`).join('')

// In-page runtime: ASCII sampler, motion helpers, shapes. draw(t, ext) is defined per scene.
const RUNTIME = `
const W=${W},H=${H},CW=${CW},CH=${CH},L=${LOOP},RAMP=${JSON.stringify(RAMP)}
const hash=(x,y,t)=>{let h=Math.imul(x,374761393)^Math.imul(y,668265263)^Math.imul(t,1103515245);h=Math.imul(h^(h>>>13),1274126177);h^=h>>>16;return (h>>>0)/4294967296}
const out=document.getElementById('c'), o=out.getContext('2d'); out.width=W*2; out.height=H*2; o.scale(2,2)
const src=document.createElement('canvas'); src.width=W; src.height=H; const sg=src.getContext('2d',{willReadFrequently:true})
const lerp=(a,b,t)=>a+(b-a)*t, clamp=(v,a=0,b=1)=>v<a?a:v>b?b:v, TAU=Math.PI*2
const outCubic=p=>1-Math.pow(1-clamp(p),3), inOut=p=>{p=clamp(p);return p<0.5?4*p*p*p:1-Math.pow(-2*p+2,3)/2}
const outBack=p=>{p=clamp(p);const c=1.9;return 1+(c+1)*Math.pow(p-1,3)+c*Math.pow(p-1,2)}
let T=0
function cell(col,row,Lv,a,b,mix,alpha=1,over=false){
  if(Lv<0.05||alpha<=0.01) return
  if(over){o.fillStyle='#04060a';o.fillRect(col*CW,row*CH,CW,CH)}
  const lv=Math.min(11,(Lv*12)|0), base=a.map((v,i)=>lerp(v,b[i],mix)), hot=lv>=10
  if(lv>=1){o.fillStyle=hot?'rgba('+base.map(v=>lerp(v*0.58,236,0.6)|0)+','+(0.85*alpha)+')':'rgba('+base.map(v=>v*0.58|0)+','+((0.08+Lv*0.45)*alpha).toFixed(3)+')';o.fillRect(col*CW+1,row*CH+1,CW-2,CH-2)}
  const g=hot?[6,10,16]:base.map(v=>lerp(v,246,Math.min(0.94,0.12+Lv*0.5))|0)
  o.fillStyle='rgba('+g+','+((hot?1:0.4+Lv*0.6)*alpha).toFixed(3)+')'
  const tick=Math.floor(T*2.2+((col*7+row*13)&15)/16)
  o.fillText(RAMP[lv][hash(col,row,tick)<0.55?0:1],col*CW+CW/2,row*CH+CH/2+0.5)
}
function ascii(scene,tint){
  sg.setTransform(1,0,0,1,0,0);sg.clearRect(0,0,W,H);sg.globalAlpha=1;sg.setLineDash([]);scene(sg)
  const d=sg.getImageData(0,0,W,H).data
  for(let row=0;row<H/CH;row++) for(let col=0;col<W/CW;col++){
    let s=0,n=0
    for(let y=row*CH+2;y<row*CH+CH;y+=4) for(let x=col*CW+2;x<col*CW+CW;x+=3){const k=(y*W+x)*4;s+=d[k]/255*d[k+3]/255;n++}
    s/=n; if(s<0.05) continue
    const [a,b,mix,alpha,over]=tint(col,row,s); cell(col,row,s,a,b,mix,alpha,over)
  }
}
function begin(t){
  T=t; o.clearRect(0,0,W,H)
  o.font='500 13px Menlo, Consolas, monospace'; o.textAlign='center'; o.textBaseline='middle'
  o.fillStyle='rgba(255,255,255,0.022)'; for(let x=CW;x<W;x+=CW)o.fillRect(x,0,1,H); for(let y=CH;y<H;y+=CH)o.fillRect(0,y,W,1)
  const D=['.','.','.','-',"'",',','·']
  for(let i=0;i<(W/CW)*(H/CH)/80;i++){const tw=0.5+0.5*Math.sin(TAU*(t/L)*((i%3)+1)+i);o.fillStyle='rgba(150,172,205,'+((0.08+hash(i,3,7)*0.22)*(0.55+0.45*tw)).toFixed(3)+')';o.fillText(D[(hash(i,4,7)*D.length)|0],((hash(i,1,7)*W/CW)|0)*CW+CW/2,((hash(i,2,7)*H/CH)|0)*CH+CH/2)}
}
function reticle(g,x,y,r,w,spin=0){g.strokeStyle='#fff';g.fillStyle='#fff';g.lineWidth=w;g.beginPath();g.arc(x,y,r,0,TAU);g.stroke()
  g.beginPath();g.arc(x,y,r*0.12,0,TAU);g.fill()
  for(let i=0;i<4;i++){const a=spin+i*Math.PI/2,c=Math.cos(a),s=Math.sin(a);g.beginPath();g.moveTo(x+c*r*0.75,y+s*r*0.75);g.lineTo(x+c*r*1.35,y+s*r*1.35);g.stroke()}}
function whale(g,x,y,k,rot=0){g.save();g.translate(x,y);g.rotate(rot);g.scale(k,k)
  const gr=g.createLinearGradient(0,-130,0,120);gr.addColorStop(0,'#fff');gr.addColorStop(0.55,'#c8c8c8');gr.addColorStop(1,'#6a6a6a');g.fillStyle=gr;g.beginPath()
  g.moveTo(-300,0);g.bezierCurveTo(-300,-110,-150,-130,0,-110);g.bezierCurveTo(130,-95,220,-50,300,-30);g.lineTo(330,-90)
  g.bezierCurveTo(360,-112,400,-104,414,-84);g.bezierCurveTo(384,-52,362,-22,342,0);g.bezierCurveTo(362,22,384,52,414,74);g.bezierCurveTo(394,98,356,98,330,78)
  g.lineTo(300,20);g.bezierCurveTo(200,60,60,110,-80,105);g.bezierCurveTo(-220,100,-300,70,-300,0);g.fill()
  g.fillStyle='#8a8a8a';g.beginPath();g.moveTo(-120,70);g.bezierCurveTo(-80,140,-20,172,14,162);g.bezierCurveTo(-20,120,-60,90,-60,70);g.fill()
  g.strokeStyle='rgba(0,0,0,0.55)';g.lineWidth=9;for(let i=0;i<4;i++){g.beginPath();g.moveTo(-275,34+i*15);g.quadraticCurveTo(-130,84+i*14,40,74+i*9);g.stroke()}
  g.fillStyle='#000';g.beginPath();g.arc(-196,6,13,0,TAU);g.fill();g.restore()}
function liqLine(g,y,w,t,speed=60){g.setLineDash([30,18]);g.lineDashOffset=-t*speed;g.strokeStyle='#fff';g.lineWidth=w;g.beginPath();g.moveTo(0,y);g.lineTo(W,y);g.stroke();g.setLineDash([])}
const C=[92,226,240], V=[164,140,255], R=[255,93,108], O=[255,170,120]
const grad=(g,y0,y1)=>{const gr=g.createLinearGradient(0,y0,0,y1);gr.addColorStop(0,'#fff');gr.addColorStop(0.55,'#c8c8c8');gr.addColorStop(1,'#6a6a6a');return gr}
// padlock centred on (x,y); open lifts the shackle out of the body
function padlock(g,x,y,k,open=0){g.save();g.translate(x,y);g.scale(k,k);g.translate(0,-20)
  g.save();g.translate(0,-open*55);g.strokeStyle='#d6d6d6';g.lineWidth=34;g.beginPath();g.moveTo(-62,10);g.lineTo(-62,-50);g.arc(0,-50,62,Math.PI,0);g.lineTo(62,10-open*30);g.stroke();g.restore()
  g.fillStyle=grad(g,-10,170);g.beginPath();g.roundRect(-120,-10,240,180,34);g.fill()
  g.fillStyle='#000';g.beginPath();g.arc(0,62,22,0,TAU);g.fill();g.beginPath();g.moveTo(-9,70);g.lineTo(9,70);g.lineTo(15,122);g.lineTo(-15,122);g.closePath();g.fill();g.restore()}
// filled area chart along pts, drawn up to fraction p
function area(g,pts,base,p=1){const n=(pts.length-1)*clamp(p);if(n<=0)return;const i=Math.floor(n),f=n-i,q=pts.slice(0,i+1)
  if(f>0)q.push([lerp(pts[i][0],pts[i+1][0],f),lerp(pts[i][1],pts[i+1][1],f)])
  const gr=g.createLinearGradient(0,Math.min(...q.map(v=>v[1])),0,base);gr.addColorStop(0,'rgba(255,255,255,0.8)');gr.addColorStop(1,'rgba(255,255,255,0.12)')
  g.fillStyle=gr;g.beginPath();g.moveTo(q[0][0],base);q.forEach(v=>g.lineTo(...v));g.lineTo(q.at(-1)[0],base);g.fill()
  g.strokeStyle='#fff';g.lineWidth=16;g.lineJoin='round';g.lineCap='round';g.beginPath();q.forEach((v,j)=>j?g.lineTo(...v):g.moveTo(...v));g.stroke()}
// wallet node: a disc with a dark card slot
function wallet(g,x,y,r){g.fillStyle=grad(g,y-r,y+r);g.beginPath();g.arc(x,y,r,0,TAU);g.fill();g.fillStyle='#000';g.beginPath();g.roundRect(x-r*0.46,y-r*0.3,r*0.92,r*0.6,r*0.14);g.fill()}
// flowing dashed connector
function link(g,pts,w=10,t=0){g.strokeStyle='#fff';g.lineWidth=w;g.lineCap='round';g.setLineDash([22,14]);g.lineDashOffset=-t*50;g.beginPath();pts.forEach((v,j)=>j?g.lineTo(...v):g.moveTo(...v));g.stroke();g.setLineDash([])}
function label(s,x,y,c='#9aa6b8',a=1,size=15,align='center'){o.save();o.font='500 '+size+'px Menlo, Consolas, monospace';o.textAlign=align;o.globalAlpha=a;o.fillStyle=c;o.fillText(s,x,y);o.restore()}
`

const page = (body, script) => `<!doctype html><html><head><meta charset="utf-8"><style>
  @font-face { font-family: HN; font-weight: 500; src: url('${font(500)}'); }
  @font-face { font-family: HN; font-weight: 700; src: url('${font(700)}'); }
  * { margin: 0; box-sizing: border-box; }
  html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: ${INK}; }
  body { position: relative; }
  .abs { position: absolute; inset: 0; }
  canvas { position: absolute; inset: 0; width: ${W}px; height: ${H}px; }
  .fade { position: absolute; inset: 0; background: radial-gradient(ellipse 75% 75% at 50% 50%, transparent 55%, ${INK} 100%); }
</style></head><body>${body}<script>${RUNTIME}${script}</script></body></html>`

const TICKERS = ['NVDA', 'AAPL', 'TSLA', 'GOOGL', 'META', 'AMZN', 'MSFT', 'AVGO']
const stockPath = (t) => readFileSync(join(HERE, `logos/${t}.svg`), 'utf8').match(/ d="([^"]+)"/)[1]

// Drop-at-4s sound shared by the scenes built on the 8 s riser -> drop structure.
const DROP = {
  glitch: [[0.3, 2.5, 0.5]], risers: [[2.6, 3.85, 1]], gaps: [[3.85, 4]],
  kicks: [[0, 0.7], [1, 0.6], [2, 0.6], [4, 1.1], [4.5, 0.8], [5, 0.8], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
  beds: [[0, 3.85, 0.6], [4, 7.7, 1]], arps: [[4.5, 7]], impacts: [[4, 0.5]],
  blips: [[0.3, 1479.98, 0.3], [4, 1760, 0.1, 1.2], [4.12, 2217.46, 0.1, 1.2], [4.24, 2637.02, 0.12, 1.2], [5.2, 1975.53, 0.15]],
}
// Text reveal: two lines decode as ASCII left to right, glitch through the riser, and at the drop resolve into clean type
// (line 1 white, line 2 cyan -> violet). Lines wider than the frame shrink to fit.
const reveal = ({ lines, fs = 200, sub }) => ({
  still: 5.8, sound: DROP,
  html: `${glows([[800, 470, 900, CYAN, '16'], [1150, 620, 700, VIOLET, '20'], [380, 300, 520, VIOLET, '10']])}
      <canvas id="c"></canvas><div class="fade"></div>${mark}<span style="position:absolute;opacity:0;font:700 10px HN">.</span>`,
  script: `const LINES=${JSON.stringify(lines)},X0=W/2,TOP=LINES[0][1]-165,BOT=LINES[1][1]+60
      let FS=${fs},fit=false
      const setF=g=>{g.font='700 '+FS+'px HN';g.textAlign='center';g.textBaseline='alphabetic';g.letterSpacing=(-FS*0.035)+'px'}
      window.draw=(t)=>{begin(t)
      if(!fit){setF(sg);const m=Math.max(...LINES.map(l=>sg.measureText(l[0]).width));if(m>1440)FS*=1440/m;fit=true}
      const out=1-inOut((t-7.2)/0.6), rev=clamp((t-0.25)/2.3), gl=Math.pow(clamp((t-2.6)/1.25),2), res=t>=4
      const fx=lerp(60,W-60,rev)
      // ASCII copy of the lines, sliced and shoved sideways as the riser builds
      ascii(g=>{setF(g);g.fillStyle='#fff'
        for(let y=TOP;y<BOT;y+=27){const b=(y/27)|0,hit=hash(b,(t*14)|0,3)>0.62?1:0,dx=(hash(b,(t*14)|0,4)-0.5)*170*gl*hit
          g.save();g.beginPath();g.rect(0,y,W,27);g.clip();for(const [s,ly] of LINES)g.fillText(s,X0+dx,ly);g.restore()}},
        (c,r,s)=>{const x=c*CW,th=(x-60)/(W-120)+hash(c,r,6)*0.05,a=t<4?clamp((rev-th)/0.02):lerp(1,0.13,clamp((t-4-hash(c,r,5)*0.6)/0.2))
          const edge=t<2.6?clamp(1-Math.abs(x-fx)/90):0
          return [C,V,clamp(c/(W/CW)*1.3-0.15)*(1-edge),a*out]})
      // decode head: a bright bar sweeping ahead of the reveal
      if(rev>0&&rev<1)ascii(g=>{const gr=g.createLinearGradient(fx-60,0,fx+8,0);gr.addColorStop(0,'rgba(255,255,255,0)');gr.addColorStop(1,'#fff');g.fillStyle=gr;g.fillRect(fx-60,TOP-10,68,BOT-TOP+20)},()=>[C,C,0,0.85])
      // the drop: clean type takes over
      if(res){const k=outCubic((t-4)/0.35)
        o.save();setF(o);o.globalAlpha=k*out;o.fillStyle='#f1f4f8';o.fillText(LINES[0][0],X0,LINES[0][1]+(1-k)*14)
        const gr=o.createLinearGradient(X0-520,0,X0+520,0);gr.addColorStop(0,'#7ce8f2');gr.addColorStop(1,'#b9a6ff');o.fillStyle=gr;o.fillText(LINES[1][0],X0,LINES[1][1]+(1-k)*14)
        o.globalAlpha=clamp((t-5)/0.5)*out;o.font='500 20px Menlo, Consolas, monospace';o.letterSpacing='0px';o.fillStyle='#9aa6b8';o.fillText(${JSON.stringify(sub)},X0,BOT+90)
        o.restore()}}`,
})


const SCENES = {
  // 1/ A whale everyone can watch; the crosshair wanders, then locks on him.
  '1-whale': {
    still: 5.6,
    sound: {
      glitch: [[0, 1]], risers: [[0, 1, 0.6], [3, 4.55, 1]], gaps: [[4.55, 5]],
      kicks: [[1, 0.7], [2, 0.7], [3, 0.7], [4, 0.7], [5, 1.1], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
      beds: [[1, 4.55, 0.7], [5, 7.7, 1]], arps: [[5, 7]], impacts: [[5, 0.45]],
      blips: [[0.25, 1479.98, 0.35], [5, 1760, 0.1, 1.2], [5.12, 1760, 0.1, 1.2]],
    },
    html: `${glows([[900, 470, 820, CYAN, '18'], [1250, 760, 620, VIOLET, '22']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Everyone knew<br>the wallet was his.', { size: 68 })}${mark}`,
    script: `window.draw=(t)=>{begin(t);const ph=TAU*t/L
      const wx=760+40*Math.sin(ph), wy=560+16*Math.sin(2*ph), rot=0.025*Math.cos(ph)
      const lock=t<4.2?0:t<5?outBack((t-4.2)/0.8):t<7.2?1:1-inOut((t-7.2)/0.8)
      const hx=wx-150, hy=wy-40
      const rx=hx+(1-lock)*(260*Math.sin(ph*2+1)+120), ry=hy+(1-lock)*(55*Math.cos(ph*3)+20)
      const rr=lerp(230,150,lock)+lock*6*Math.sin(TAU*t*2), flash=t>=5&&t<5.35?1-(t-5)/0.35:0
      ascii(g=>whale(g,wx,wy,1.3,rot),(c,r)=>{const d=Math.hypot(c*CW-rx,r*CH-ry);const red=lock*clamp(1-d/(rr*1.1));return [C.map((v,i)=>lerp(v,R[i],red)),V.map((v,i)=>lerp(v,O[i],red)),c/(W/CW)*(1-red),1]})
      ascii(g=>{liqLine(g,790,14,t);reticle(g,rx,ry,rr,15,lock*Math.PI/4+(1-lock)*ph*0.5)},()=>[R,O,0.15+flash*0.6,1,true])}`,
  },
  // 2/ Price slides into a public liq line while hunters close in; impact, reset.
  '2-hunt': {
    still: 4.8,
    sound: {
      glitch: [[0, 1.5]], risers: [[1.5, 4.3, 1.2]], gaps: [[4.3, 4.5]],
      kicks: [[1, 0.6], [2, 0.6], [3, 0.7], [3.5, 0.7], [4, 0.8], [4.25, 0.8], [5.5, 0.8], [6.5, 0.8]],
      beds: [[1, 4.3, 0.5], [4.5, 7.4, 1, 185]], impacts: [[4.5, 1.2]],
      blips: [[3, 2637.02, 0.1], [3.5, 2637.02, 0.1], [4, 2959.96, 0.1]],
    },
    html: `${glows([[1100, 620, 760, '#ff5d6c', '14'], [500, 300, 620, VIOLET, '18']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('“They’re coming<br>for me again.”')}${mark}`,
    script: `const pt=i=>[600+i*21,330+i*8.6+Math.sin(i*1.7)*22+Math.sin(i*0.55)*30]
      const HUNT=[[1190,500,58,11,-500,-300],[1310,830,48,10,400,300],[980,820,40,9,-500,350],[1440,440,38,9,300,-400]]
      window.draw=(t)=>{begin(t)
      const fade=clamp(t/0.3)*(1-clamp((t-7.2)/0.8)), n=42*inOut((t-0.3)/4.2), hit=t>=4.5?Math.exp(-(t-4.5)*2.2):0
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=30;g.lineJoin='round';g.lineCap='round';g.beginPath()
        for(let i=0;i<=Math.floor(n);i++){const [x,y]=pt(i);i?g.lineTo(x,y):g.moveTo(x,y)}
        if(n%1){const [a,b]=pt(Math.floor(n)),[c,d]=pt(Math.ceil(n));g.lineTo(lerp(a,c,n%1),lerp(b,d,n%1))} g.stroke()
        g.globalAlpha=0.5;for(let i=0;i<n;i+=2){const [x,y]=pt(i);g.fillRect(x-7,y-48,14,96)}},
        (c)=>[C,V,c/(W/CW),fade])
      ascii(g=>{liqLine(g,700,14+hit*16,t)
        HUNT.forEach(([x,y,r,w,sx,sy],i)=>{const k=outCubic((t-1.4-i*0.5)/1.6);if(k<=0)return;g.globalAlpha=k;reticle(g,x+sx*(1-k),y+sy*(1-k),r*(1+(1-k)),w,(1-k)*2);g.globalAlpha=1})
        const m=outBack((t-3.5)/1.0);if(m>0)reticle(g,1480,700,lerp(320,110,m),15,(1-m)*1.5)
        if(hit>0.02){g.globalAlpha=hit;g.lineWidth=12;g.beginPath();g.arc(1480,700,(1-hit)*700,0,TAU);g.stroke();g.globalAlpha=1}},
        ()=>[R,O,0.15+hit*0.7,fade,true])}`,
  },
  // 3/ Gizu: the chameleon breathes in and out of view while the crosshair searches and finds nothing.
  '3-perps': {
    still: 2.0, chameleon: true,
    sound: {
      glitch: [[0, 1, 0.7], [4, 5, 0.7]], beds: [[0, 8, 0.7]], arps: [[2, 6, 0.8]],
      kicks: [0, 1, 2, 3, 4, 5, 6, 7].map((t) => [t, 0.6]),
      blips: [[1, 1179.73, 0.3, 0.8], [5, 1179.73, 0.3, 0.8]],
    },
    html: `${glows([[1080, 470, 840, CYAN, '22'], [1320, 780, 640, VIOLET, '28'], [380, 300, 560, VIOLET, '12']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('No whale<br>to aim at.', { size: 92 })}${mark}`,
    script: `window.draw=(t,cells)=>{begin(t);const ph=TAU*t/L,a=0.62+0.38*Math.cos(ph)
      o.globalAlpha=a;for(const k of cells){if(k.tile){o.fillStyle=k.tile;o.fillRect(k.x+1,k.y+1,CW-2,CH-2)} o.fillStyle=k.color;o.fillText(k.glyph,k.x+CW/2,k.y+CH/2+0.5)} o.globalAlpha=1
      const x=900+230*Math.sin(ph), y=200+45*Math.sin(2*ph+0.6), r=92+10*Math.sin(3*ph)
      ascii(g=>{g.setLineDash([20,12]);g.lineDashOffset=-t*40;reticle(g,x,y,r,13,ph)},()=>[C,V,0.3,0.85])}`,
  },
  // Tokenized stocks on Base: one-colour stock marks (logos/, simple-icons CC0; MSFT drawn by hand) tinted cyan to violet, ride an ASCII arc left to right; one crests every beat.
  '4-stocks': {
    still: 4.35,
    sound: {
      glitch: [[0, 1, 0.6]], beds: [[0, 8, 0.8]], arps: [[4, 7.5, 0.7]],
      kicks: [0, 1, 2, 3, 4, 5, 6, 7].map((t) => [t, t % 4 ? 0.6 : 0.8]),
      blips: [0, 1, 2, 3, 4, 5, 6, 7].map((t) => [t, [1479.98, 1760, 1975.53, 2217.46][t % 4], 0.2, 0.7]),
    },
    html: `${glows([[880, 520, 860, CYAN, '1c'], [1350, 780, 620, VIOLET, '24'], [300, 760, 520, VIOLET, '14']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Wall Street,<br>onchain.', { size: 92 })}
      <p style="position:absolute;left:100px;top:290px;font:500 26px/1.35 HN;letter-spacing:-0.02em;color:#f1f4f8a0">Tokenized stocks on Base.<br>Buy with USDC.</p>${mark}`,
    script: `const TK=${JSON.stringify(TICKERS)}, LP=${JSON.stringify(TICKERS.map(stockPath))}.map(d=>new Path2D(d))
      const AX=880,AY=1480,AR=1100,SPAN=0.95
      // u in [0,1): left end -> crest (0.5) -> right end; logo i crests at whole seconds, so the 8 s loop is seamless
      const at=u=>{const p=(u*2-1)*SPAN;return [AX+AR*Math.sin(p),AY-AR*Math.cos(p)]}
      window.draw=(t)=>{begin(t)
      const L8=TK.map((s,i)=>{const u=((i+t)/8+0.5)%1,[x,y]=at(u),crest=Math.cos((u-0.5)*Math.PI),edge=clamp(Math.min(u,1-u)/0.09);return {i,u,x,y,r:lerp(30,56,crest*crest),edge}})
      ascii(g=>{g.setLineDash([26,16]);g.lineDashOffset=t*60;g.strokeStyle='#fff';g.lineWidth=11;g.beginPath();g.arc(AX,AY,AR,-Math.PI/2-SPAN,-Math.PI/2+SPAN);g.stroke();g.setLineDash([])
        for(const k of L8){const gr=g.createRadialGradient(k.x,k.y,0,k.x,k.y,k.r*2.1);gr.addColorStop(0,'rgba(255,255,255,'+(0.9*k.edge)+')');gr.addColorStop(1,'rgba(255,255,255,0)');g.fillStyle=gr;g.fillRect(k.x-k.r*2.2,k.y-k.r*2.2,k.r*4.4,k.r*4.4)
          const d=k.u-0.5;if(d>=0&&d<0.07){const e=d/0.07;g.globalAlpha=1-e;g.lineWidth=10;g.beginPath();g.arc(k.x,k.y,k.r*(1.3+e*2.6),0,TAU);g.stroke();g.globalAlpha=1}}},
        (c)=>[C,V,c/(W/CW),0.9])
      o.font='500 17px Menlo, Consolas, monospace'
      for(const k of L8){if(k.edge<=0)continue;o.save();o.globalAlpha=k.edge
        o.shadowColor='rgba(124,232,242,0.55)';o.shadowBlur=28;o.fillStyle='#04060a';o.beginPath();o.arc(k.x,k.y,k.r,0,TAU);o.fill();o.shadowBlur=0
        const s=k.r*1.1/24;o.save();o.translate(k.x-12*s,k.y-12*s);o.scale(s,s);const lg=o.createLinearGradient(0,0,24,24);lg.addColorStop(0,'#7ce8f2');lg.addColorStop(1,'#b9a6ff');o.fillStyle=lg;o.fill(LP[k.i]);o.restore()
        o.strokeStyle='rgba(241,244,248,0.35)';o.lineWidth=2;o.beginPath();o.arc(k.x,k.y,k.r,0,TAU);o.stroke()
        o.fillStyle='rgba(241,244,248,'+(0.45+0.4*clamp(1-Math.abs(k.u-0.5)*6))+')';o.fillText('$'+TK[k.i],k.x,k.y+k.r+22);o.restore()}}`,
  },
  // Passkey: an ASCII phone holds a dim fingerprint; a scan line sweeps it, ridges light up behind it, it unlocks on the drop.
  '5-passkey': {
    still: 5.3,
    sound: {
      glitch: [[0, 1.4, 0.6]], beds: [[0, 2.6, 0.6], [4.5, 7.6, 1]], risers: [[2.6, 4.35, 1]], gaps: [[4.35, 4.5]],
      kicks: [[0, 0.8], [0.5, 0.8], [1, 0.8], [2, 0.6], [3, 0.6], [3.5, 0.6], [4, 0.7], [4.5, 1.1], [5, 0.8], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
      arps: [[4.5, 7]], impacts: [[4.5, 0.4]],
      blips: [[0, 1479.98, 0.12, 1.1], [0.5, 1760, 0.12, 1.1], [1, 1975.53, 0.12, 1.1], [1.6, 1179.73, 0.3, 0.7], [2.1, 1179.73, 0.3, 0.7], [4.5, 1760, 0.1, 1.2], [4.62, 2217.46, 0.12, 1.2]],
    },
    html: `${glows([[1130, 430, 760, CYAN, '1c'], [1300, 780, 600, VIOLET, '24'], [300, 700, 520, VIOLET, '12']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('<span class="ln">No seed phrase.</span><br><span class="ln">No extension.</span><br><span class="ln">No custodian.</span>', { size: 72 })}
      <p id="sub" style="position:absolute;left:100px;top:340px;font:500 26px/1.35 HN;letter-spacing:-0.02em;color:#f1f4f8a0">Self-custody, opened with a passkey.<br>Your keys stay on your phone.</p>${mark}`,
    script: `const PX=1130,PY=455,FX=1130,FY=420,TOP=150,BOT=700, LN=[...document.querySelectorAll('.ln')], SUB=document.getElementById('sub')
      LN.forEach(e=>{e.style.display='inline-block'})
      // the phone outline traces itself in over the first second
      // ~9:19.5 like a real phone: tall body, big corner radius, a Dynamic Island pill and side buttons
      function phone(g){const p=outCubic(T/1.1);g.strokeStyle='#fff';g.lineWidth=10;g.setLineDash([2400*p,4000]);g.beginPath();g.roundRect(PX-176,PY-375,352,750,74);g.stroke();g.setLineDash([])
        g.globalAlpha=clamp((T-0.8)/0.3);g.fillStyle='#fff';g.beginPath();g.roundRect(PX-50,PY-348,100,28,14);g.fill()
        g.fillRect(PX+178,PY-240,10,105);for(const y of [-275,-200,-115])g.fillRect(PX-188,y+PY,10,y===-275?38:66);g.globalAlpha=1}
      // ridges grow out from the core one by one, and their breaks drift so the print never sits still
      function finger(g){g.strokeStyle='#fff';g.lineWidth=8;g.lineCap='round'
        for(let k=0;k<7;k++){const rx=10+k*25,ry=16+k*40,cx=FX+(k-3)*1.5,gap=hash(k,5,1)*TAU+T*(k%2?0.5:-0.4),grow=outCubic((T-0.25-k*0.14)/0.7),a0=Math.PI*0.72,a1=a0+Math.PI*1.56*grow
          for(let a=a0;a<a1;a+=0.05){if(Math.abs(((a-gap+TAU*2)%TAU)-0.2)<0.2)continue;g.beginPath();g.ellipse(cx,FY,rx,ry,0,a,a+0.055);g.stroke()}}}
      window.draw=(t)=>{begin(t)
      const scan=inOut((t-2.6)/1.8), sy=lerp(TOP,BOT,scan), on=t<4.5?0:1-inOut((t-7)/1), unlock=t>=4.5?Math.exp(-(t-4.5)*2.4):0, out=1-inOut((t-7.3)/0.6)
      LN.forEach((e,i)=>{const p=outCubic((t-i*0.5)/0.45);e.style.opacity=p*out;e.style.transform='translateY('+((1-p)*50)+'px)'})
      const sp=outCubic((t-1.4)/0.6);SUB.style.opacity=sp*out;SUB.style.transform='translateY('+((1-sp)*20)+'px)'
      ascii(phone,(c,r)=>[V,C,r/(H/CH),(0.55+0.35*on)*out])
      ascii(finger,(c,r)=>{const y=r*CH,lit=Math.max(on,t>2.6&&t<4.5&&y<sy?1:0);return [lit?C:[110,124,150],lit?V:[110,124,150],(y-TOP)/(BOT-TOP),(0.35+0.65*lit)*out]})
      for(const p0 of [1.6,2.1]){const e=clamp((t-p0)/0.9);if(e>0&&e<1)ascii(g=>{g.strokeStyle='#fff';g.lineWidth=8;g.globalAlpha=1-e;g.beginPath();g.ellipse(FX,FY,190+e*160,290+e*160,0,0,TAU);g.stroke()},()=>[C,V,0.3,0.7])}
      if(t>2.6&&t<4.5)ascii(g=>{g.fillStyle='#fff';g.fillRect(PX-160,sy-6,320,12)},()=>[C,C,0,0.9,true])
      if(unlock>0.02)ascii(g=>{g.strokeStyle='#fff';g.lineWidth=12;g.globalAlpha=unlock;g.beginPath();g.arc(FX,FY,(1-unlock)*520+120,0,TAU);g.stroke()},()=>[C,V,0.4,1])
      if(on>0){o.save();o.globalAlpha=on*clamp((t-4.55)/0.3);o.font='500 18px Menlo, Consolas, monospace';o.fillStyle='#7ce8f2';o.fillText('passkey verified',PX,BOT+70);o.restore()}}`,
  },
  // Confidential split: one public wallet wired to its positions; the links cut, funds sink into a confidential balance,
  // then burst onto fresh addresses of random size while a crosshair searches and locks onto nothing.
  '6-split': {
    still: 5.4,
    sound: {
      glitch: [[0, 1, 0.6]], beds: [[0, 2.6, 0.6, 185], [4, 7.6, 1]], risers: [[2.6, 3.85, 1]], gaps: [[3.85, 4]],
      kicks: [[0, 0.7], [1, 0.7], [2, 0.7], [4, 1.1], [4.5, 0.8], [5, 0.8], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
      arps: [[4.5, 7]], impacts: [[4, 0.5]],
      blips: [[0.25, 1479.98, 0.35], [2.9, 1179.73, 0.3, 0.8], [4, 1760, 0.1, 1.2], [4.12, 2217.46, 0.1, 1.2], [4.24, 2637.02, 0.12, 1.2]],
    },
    html: `${glows([[1080, 600, 820, VIOLET, '1e'], [1300, 400, 620, CYAN, '18'], [300, 700, 520, VIOLET, '12']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Invest without<br>broadcasting<br>your strategy.', { size: 68 })}${mark}`,
    script: `const W0=[740,620],CB=[1080,600],POS=[[1290,340],[1450,470],[1330,600],[1470,730],[1280,820],[1150,420]]
      const NODES=Array.from({length:9},(_,i)=>{const a=-Math.PI*0.95+(i+0.5)*(Math.PI*1.9/9)+(hash(i,1,3)-0.5)*0.2,r=240+hash(i,2,3)*150
        let h='0x';for(let k=0;k<4;k++)h+='0123456789abcdef'[(hash(i,k,9)*16)|0];h+='…';for(let k=0;k<3;k++)h+='0123456789abcdef'[(hash(i,k,8)*16)|0]
        return {x:CB[0]+Math.cos(a)*r*1.1,y:CB[1]+Math.sin(a)*r*0.7,r:18+hash(i,4,3)*30,d:i*0.04,addr:h}})
      const ring=(g,x,y,r)=>{g.beginPath();g.arc(x,y,r,0,TAU)}
      window.draw=(t)=>{begin(t)
      const out=1-inOut((t-7.2)/0.6), cut=inOut((t-2.5)/0.6), sink=inOut((t-2.7)/0.7), cbIn=outBack((t-2.8)/0.5), burst=t>=4?1:0
      // 1. public: wallet wired to every position
      if(t<3.6)ascii(g=>{g.strokeStyle='#fff';g.fillStyle='#fff';g.setLineDash([22,12]);g.lineDashOffset=-t*50;g.lineWidth=9
        POS.forEach(([x,y],i)=>{const k=outCubic((t-0.2-i*0.12)/0.6)*(1-cut);if(k<=0)return;g.beginPath();g.moveTo(...W0);g.lineTo(lerp(W0[0],x,k),lerp(W0[1],y,k));g.stroke()})
        g.setLineDash([]);POS.forEach(([x,y],i)=>{const k=clamp((t-0.6-i*0.12)/0.25)*(1-cut);if(k>0){ring(g,x,y,26*k);g.fill()}})
        const wx=lerp(W0[0],CB[0],sink),wy=lerp(W0[1],CB[1],sink),wr=46*outBack(t/0.4)*(1-sink*0.6);ring(g,wx,wy,wr);g.fill()},
        (c,r)=>[R,O,0.3,(1-clamp((t-3.2)/0.4))])
      // 2. confidential balance: a dashed spinning ring with scrambled noise inside
      const cbr=(t<4?110*cbIn:lerp(110,64,outCubic((t-4)/0.4)))
      if(t>2.8)ascii(g=>{const gr=g.createRadialGradient(CB[0],CB[1],0,CB[0],CB[1],cbr);gr.addColorStop(0,'rgba(255,255,255,0.75)');gr.addColorStop(1,'rgba(255,255,255,0.15)');g.fillStyle=gr;ring(g,CB[0],CB[1],cbr);g.fill()
        g.strokeStyle='#fff';g.lineWidth=12;g.setLineDash([28,14]);g.lineDashOffset=t*80;ring(g,CB[0],CB[1],cbr+24);g.stroke();g.setLineDash([])},
        ()=>[V,C,0.25,out*(t<4?1:0.75)])
      // 3. fresh addresses of random size, trails fading behind them
      if(burst)ascii(g=>{g.fillStyle='#fff';g.strokeStyle='#fff'
        for(const n of NODES){const k=outCubic((t-4-n.d)/0.6);if(k<=0)continue;const x=lerp(CB[0],n.x,k),y=lerp(CB[1],n.y,k)+6*Math.sin(t*2+n.r)
          const tr=1-clamp((t-4.3-n.d)/0.6);if(tr>0){g.globalAlpha=tr;g.lineWidth=6;g.setLineDash([16,12]);g.beginPath();g.moveTo(...CB);g.lineTo(x,y);g.stroke();g.setLineDash([])}
          g.globalAlpha=1;ring(g,x,y,n.r*(0.4+0.6*k));g.fill()}},
        (c)=>[C,V,c/(W/CW),out])
      // 4. a crosshair hunts for the wallet and finds nothing to lock on
      const hu=clamp((t-4.8)/0.4)*(1-clamp((t-6.8)/0.4))
      if(hu>0){const ph=(t-4.8)*1.6,x=1080+300*Math.sin(ph),y=560+150*Math.sin(ph*1.7+0.5)
        ascii(g=>{g.setLineDash([20,12]);g.lineDashOffset=-t*40;g.globalAlpha=hu;reticle(g,x,y,84,12,ph)},()=>[R,O,0.2,0.85])}
      o.save();o.font='500 15px Menlo, Consolas, monospace'
      o.globalAlpha=clamp((t-0.5)/0.4)*(1-clamp((t-2.5)/0.3));o.fillStyle='#ff9aa3';o.fillText('your wallet',W0[0],W0[1]+80)
      o.globalAlpha=clamp((t-3)/0.3)*(1-clamp((t-3.9)/0.2));o.fillStyle='#b9a6ff';o.fillText('confidential balance',CB[0],CB[1]+170)
      o.fillStyle='#f1f4f8';for(const n of NODES){o.globalAlpha=0.55*clamp((t-4.6-n.d)/0.4)*out;o.fillText(n.addr,n.x,n.y+n.r+22)}
      o.restore()}`,
  },
  // USDG earn: private balance sends USDG along an arc into a vault; at the drop the vault pulses yield,
  // then bigger drops arc back home and the balance grows.
  '7-usdg': {
    still: 5.6,
    sound: {
      glitch: [[0, 1, 0.5]], beds: [[0, 2.6, 0.6, 220], [4, 7.6, 1]], risers: [[2.6, 3.85, 1]], gaps: [[3.85, 4]],
      kicks: [[0, 0.7], [1, 0.7], [2, 0.7], [3, 0.6], [4, 1.1], [4.5, 0.8], [5, 0.8], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
      arps: [[4.5, 7]], impacts: [[4, 0.5]],
      blips: [[0.4, 1479.98, 0.3], [4, 1760, 0.1, 1.2], [4.12, 2217.46, 0.1, 1.2], [4.24, 2637.02, 0.12, 1.2], [5.9, 1975.53, 0.12], [6.6, 2217.46, 0.12]],
    },
    html: `${glows([[700, 600, 700, VIOLET, '1e'], [1300, 580, 700, CYAN, '1a'], [1000, 300, 520, VIOLET, '10']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Dollars that work.<br>Quietly.', { size: 76 })}${mark}`,
    script: `const RG=[690,610],VT=[1310,590],N=14
      const bez=(p,a,b,lift)=>{const cx=(a[0]+b[0])/2,cy=(a[1]+b[1])/2+lift,q=1-p;return [q*q*a[0]+2*q*p*cx+p*p*b[0],q*q*a[1]+2*q*p*cy+p*p*b[1]]}
      const ring=(g,x,y,r)=>{g.beginPath();g.arc(x,y,r,0,TAU)}
      window.draw=(t)=>{begin(t)
      const out=1-inOut((t-7.2)/0.6), drop=t>=4
      const sent=clamp((t-0.4)/2.6), back=clamp((t-5.2)/1.7)
      const rr=outBack(t/0.5)*(90-24*sent+40*back)
      // private balance
      ascii(g=>{const gr=g.createRadialGradient(RG[0],RG[1],0,RG[0],RG[1],rr);gr.addColorStop(0,'rgba(255,255,255,0.8)');gr.addColorStop(1,'rgba(255,255,255,0.15)');g.fillStyle=gr;ring(g,RG[0],RG[1],rr);g.fill()
        g.strokeStyle='#fff';g.lineWidth=12;g.setLineDash([28,14]);g.lineDashOffset=t*70;ring(g,RG[0],RG[1],rr+26);g.stroke()},()=>[V,C,0.2,out])
      // vault: rounded box with a dial that spins up into the drop
      const spin=t<4?t*0.8+Math.pow(clamp((t-2.6)/1.4),3)*9:9+3.2+(t-4)*0.6
      ascii(g=>{g.strokeStyle='#fff';g.fillStyle='#fff';g.lineWidth=14;g.lineDashOffset=0;g.setLineDash([1100*outCubic((t-0.1)/0.9),3000])
        g.beginPath();g.roundRect(VT[0]-135,VT[1]-135,270,270,40);g.stroke();g.setLineDash([])
        const k=clamp((t-0.5)/0.5);g.globalAlpha=k;g.lineWidth=10;ring(g,VT[0],VT[1],72);g.stroke();ring(g,VT[0],VT[1],16);g.fill()
        for(let i=0;i<6;i++){const a=spin+i*TAU/6;g.beginPath();g.moveTo(VT[0]+Math.cos(a)*26,VT[1]+Math.sin(a)*26);g.lineTo(VT[0]+Math.cos(a)*60,VT[1]+Math.sin(a)*60);g.stroke()}
        for(let i=0;i<4;i++){const y=VT[1]-90+i*60;g.fillRect(VT[0]+112,y,14,30)}},
        ()=>[C,V,0.15,out*(drop?1:0.85)])
      // yield pulses after the drop
      if(drop)ascii(g=>{g.strokeStyle='#fff';for(let k=0;k<5;k++){const e=(t-4-k*0.5)/1.3;if(e<0||e>1)continue;g.globalAlpha=1-e;g.lineWidth=14*(1-e)+2;g.beginPath();g.roundRect(VT[0]-150-e*170,VT[1]-150-e*170,300+e*340,300+e*340,50+e*80);g.stroke()}},
        ()=>[C,V,0.4,out*0.9])
      // USDG out along the upper arc, grown drops back along the lower arc
      ascii(g=>{g.fillStyle='#fff'
        for(let i=0;i<N;i++){const s=0.4+i*0.18;for(let k=0;k<4;k++){const p=clamp((t-s-k*0.035)/0.95);if(p<=0||p>=1)continue;const [x,y]=bez(inOut(p),RG,VT,-260);g.globalAlpha=1-k*0.25;ring(g,x,y,(18+hash(i,1,5)*8)*(1-k*0.18));g.fill()}}
        for(let i=0;i<N;i++){const s=5.1+i*0.12;for(let k=0;k<4;k++){const p=clamp((t-s-k*0.035)/0.9);if(p<=0||p>=1)continue;const [x,y]=bez(inOut(p),VT,RG,220);g.globalAlpha=1-k*0.25;ring(g,x,y,(24+hash(i,2,5)*10)*(1-k*0.18));g.fill()}}},
        (c)=>[V,C,clamp((c*CW-RG[0])/(VT[0]-RG[0])),out])
      o.save();o.font='500 15px Menlo, Consolas, monospace'
      o.globalAlpha=clamp((t-0.6)/0.4)*out;o.fillStyle='#b9a6ff';o.fillText('private USDC',RG[0],RG[1]+175)
      o.globalAlpha=clamp((t-0.9)/0.4)*out;o.fillStyle='#7ce8f2';o.fillText('USDG vault',VT[0],VT[1]+200)
      o.globalAlpha=clamp((t-1)/0.3)*(1-clamp((t-3.4)/0.3));o.fillStyle='#f1f4f8';o.fillText('USDG',(RG[0]+VT[0])/2,RG[1]-180)
      o.globalAlpha=clamp((t-4.3)/0.3)*(1-clamp((t-6.6)/0.4));o.fillStyle='#7ce8f2';o.fillText('+ yield',VT[0],VT[1]-210)
      o.restore()}`,
  },
  // Public profile -> shielded. The crosshair locks onto a profile card; at the drop it becomes a passkey shield
  // and the crosshair circles it without finding anything to lock onto.
  '8-shielded': {
    still: 5.6,
    sound: {
      glitch: [[0, 1, 0.6]], risers: [[2.6, 3.85, 1]], gaps: [[3.85, 4]],
      kicks: [[0, 0.7], [1, 0.7], [2, 0.7], [3, 0.7], [4, 1.1], [4.5, 0.8], [5, 0.8], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
      beds: [[0, 3.85, 0.7], [4, 7.7, 1]], arps: [[4.5, 7]], impacts: [[4, 0.5]],
      blips: [[0.25, 1479.98, 0.35], [2.2, 1760, 0.1, 1.2], [2.32, 1760, 0.1, 1.2], [4, 1760, 0.1, 1.2], [4.12, 2217.46, 0.1, 1.2], [4.24, 2637.02, 0.12, 1.2]],
    },
    html: `${glows([[1080, 560, 820, CYAN, '18'], [1300, 760, 620, VIOLET, '22'], [400, 320, 520, VIOLET, '10']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Your portfolio isn’t<br>a public profile.', { size: 68 })}${mark}`,
    script: `const X0=1090,Y0=575
      const shade=(g,y0,y1)=>{const gr=g.createLinearGradient(0,y0,0,y1);gr.addColorStop(0,'#fff');gr.addColorStop(0.55,'#c8c8c8');gr.addColorStop(1,'#6a6a6a');return gr}
      function card(g,x,y,k,rot){g.save();g.translate(x,y);g.rotate(rot);g.scale(k,k)
        g.fillStyle=shade(g,-200,200);g.beginPath();g.roundRect(-320,-200,640,400,44);g.fill()
        g.fillStyle='#000';g.beginPath();g.arc(-180,-40,74,0,TAU);g.fill();g.beginPath();g.roundRect(-270,58,180,84,40);g.fill()
        ;[300,210,260,150].forEach((w,i)=>{g.beginPath();g.roundRect(-50,-118+i*64,w,30,15);g.fill()});g.restore()}
      function shield(g,x,y,k,rot){g.save();g.translate(x,y);g.rotate(rot);g.scale(k,k)
        const p=()=>{g.beginPath();g.moveTo(0,-120);g.bezierCurveTo(50,-96,85,-100,110,-100);g.lineTo(110,0);g.bezierCurveTo(110,70,60,112,0,135);g.bezierCurveTo(-60,112,-110,70,-110,0);g.lineTo(-110,-100);g.bezierCurveTo(-85,-100,-50,-96,0,-120);g.closePath()}
        g.fillStyle=shade(g,-120,135);p();g.fill()
        g.save();g.scale(0.84,0.84);g.translate(0,4);g.fillStyle='rgba(0,0,0,0.28)';p();g.fill();g.restore()
        g.strokeStyle='#000';g.lineWidth=8;g.lineCap='round'
        for(let i=0;i<4;i++){const r=14+i*15,a0=Math.PI*(1.06-i*0.04),a1=Math.PI*(1.94+i*0.04);g.beginPath();g.arc(0,12,r,a0,a1);g.stroke()
          g.beginPath();g.arc(0,12,r,Math.PI*0.18+i*0.05,Math.PI*0.62);g.stroke()}
        g.restore()}
      window.draw=(t)=>{begin(t);const ph=TAU*t/L
      const out=clamp(t/0.35)*(1-inOut((t-7.2)/0.6)), mix=inOut((t-3.3)/0.6), pop=outBack((t-3.7)/0.5)
      const bx=X0+18*Math.sin(ph), by=Y0+12*Math.sin(2*ph), rot=0.03*Math.cos(ph)
      // crosshair: wanders, locks onto the card, gets thrown off by the shield and never relocks
      const lock=t<1.2?0:t<2.1?outBack((t-1.2)/0.9):t<3.3?1:1-inOut((t-3.3)/0.4)
      const hx=bx-180, hy=by-40
      const wx=bx+330*Math.sin(ph*1.6+0.8), wy=by-40+150*Math.sin(ph*2.3)
      const oa=ph*1.4+2.2, rx=t<4?lerp(wx,hx,lock):bx+390*Math.cos(oa), ry=t<4?lerp(wy,hy,lock):by-20+250*Math.sin(oa), rr=lerp(200,130,lock)+lock*6*Math.sin(TAU*t*2)
      const flash=t>=4&&t<4.4?1-(t-4)/0.4:0, hunt=t<3.3?1:t<4.3?0:clamp((t-4.3)/0.4)*(1-clamp((t-6.6)/0.5))
      ascii(g=>{if(mix<1){g.globalAlpha=1-mix;card(g,bx,by,1.12-mix*0.35,rot)}
        if(t>3.7){g.globalAlpha=1;shield(g,bx,by,2.05*pop,rot)}},
        (c,r)=>{const d=Math.hypot(c*CW-rx,r*CH-ry),red=(t<3.6?lock:0)*clamp(1-d/(rr*1.25));return [C.map((v,i)=>lerp(v,R[i],red)),V.map((v,i)=>lerp(v,O[i],red)),c/(W/CW)*(1-red),out]})
      ascii(g=>{if(hunt>0){g.globalAlpha=hunt;g.setLineDash([22,12]);g.lineDashOffset=-t*40;reticle(g,rx,ry,rr,14,lock*Math.PI/4+(1-lock)*ph*0.6);g.setLineDash([])}
        if(flash>0){g.globalAlpha=flash;g.strokeStyle='#fff';g.lineWidth=16;g.beginPath();g.arc(bx,by,(1-flash)*720+180,0,TAU);g.stroke()}},
        ()=>[R,O,0.15+flash*0.5,out,true])}`,
  },
  // Bunker mode: the line decodes as ASCII left to right, glitches through the riser, and at the drop resolves into clean type.
  '9-bunker': reveal({ lines: [['Bunker mode,', 395], ['by default.', 590]], sub: 'nothing to switch on.' }),
  // Sealed Strategies 1/4: a strategy chart is watched and copied; at the drop a padlock slams shut and the copies dissolve.
  '10-sealed-leak': {
    still: 5.4,
    sound: { ...DROP, blips: [[0.3, 1479.98, 0.3], [1.5, 1760, 0.1, 1.2], [2, 1760, 0.1, 1.2], [2.5, 1760, 0.1, 1.2], [4, 1760, 0.1, 1.2], [4.12, 2217.46, 0.1, 1.2], [4.24, 2637.02, 0.12, 1.2]] },
    html: `${glows([[1060, 600, 820, CYAN, '18'], [1300, 780, 620, VIOLET, '22'], [400, 320, 520, VIOLET, '10']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Most strategies leak<br>the moment you act.', { size: 64 })}${mark}`,
    script: `const CX=1060,CY=590,BASE=CY+160
      const PTS=Array.from({length:15},(_,i)=>[CX-360+i*720/14,CY+90-i*13-Math.sin(i*1.3)*38-Math.sin(i*0.6)*24])
      const COP=[[470,740],[1450,300],[1480,800]]
      window.draw=(t)=>{begin(t);const ph=TAU*t/L
      const out=clamp(t/0.3)*(1-inOut((t-7.2)/0.6)), drop=t>=4, seal=outBack((t-3.85)/0.45), shut=t<4.15?1:1-outCubic((t-4.15)/0.12)
      const flash=t>=4.15&&t<4.55?1-(t-4.15)/0.4:0, dis=clamp((t-4.1)/0.7)
      // crosshair: watches the chart, locks on, is thrown off by the seal
      const lock=t<1?0:t<1.8?outBack((t-1)/0.8):t<4?1:1-inOut((t-4)/0.4)
      const hx=PTS[10][0],hy=PTS[10][1],wx=CX+300*Math.sin(ph*1.5+0.5),wy=CY-150+90*Math.sin(ph*2.2)
      const rx=lerp(wx,hx,lock)+(drop?(t-4)*260:0),ry=lerp(wy,hy,lock)-(drop?(t-4)*120:0),rr=lerp(170,110,lock)+lock*5*Math.sin(TAU*t*2)
      ascii(g=>area(g,PTS,BASE,t/1.2),(c,r)=>{const d=Math.hypot(c*CW-rx,r*CH-ry),red=(drop?0:lock)*clamp(1-d/(rr*1.3));return [C.map((v,i)=>lerp(v,R[i],red)),V.map((v,i)=>lerp(v,O[i],red)),c/(W/CW)*(1-red),out*(drop?lerp(1,0.32,dis):1)]})
      // copies peel off the chart toward the watchers, then break apart once it is sealed
      ascii(g=>COP.forEach(([x,y],i)=>{const k=outCubic((t-1.4-i*0.5)/1.1);if(k<=0)return;g.save();g.translate(lerp(CX,x,k),lerp(CY,y,k));g.scale(lerp(1,0.4,k),lerp(1,0.4,k));g.translate(-CX,-CY);area(g,PTS,BASE);g.restore()}),
        (c,r)=>[R,O,0.3,out*0.8*(hash(c,r,7)>dis?1:0)])
      ascii(g=>{const h=1-clamp((t-4)/0.5);if(h>0){g.globalAlpha=h;g.setLineDash([22,12]);g.lineDashOffset=-t*40;reticle(g,rx,ry,rr,14,lock*Math.PI/4+(1-lock)*ph*0.6);g.setLineDash([])}
        if(flash>0){g.globalAlpha=flash;g.strokeStyle='#fff';g.lineWidth=16;g.beginPath();g.arc(CX,CY-20,(1-flash)*700+200,0,TAU);g.stroke()}},
        ()=>[R,O,0.15+flash*0.5,out,true])
      if(t>3.85)ascii(g=>padlock(g,CX,CY-20,1.15*seal,shut),(c,r)=>[C,V,r/(H/CH),out,true])
      o.save();o.font='500 15px Menlo, Consolas, monospace'
      o.globalAlpha=clamp((t-0.6)/0.4)*(1-clamp((t-3.6)/0.3));o.fillStyle='#7ce8f2';o.fillText('your strategy',CX,BASE+40)
      o.fillStyle='#ff9aa3';COP.forEach(([x,y],i)=>{o.globalAlpha=clamp((t-2.3-i*0.5)/0.3)*(1-dis);o.fillText(['copied','front-run','copied'][i],x,y+105)})
      o.globalAlpha=clamp((t-4.5)/0.4)*out;o.fillStyle='#7ce8f2';o.fillText('sealed strategy',CX,BASE+40)
      o.restore()}`,
  },
  // 2/4: rules are written, the card folds into an open padlock, it snaps shut at the drop, then the strategy runs
  // (a progress ring) while a crosshair circles and never locks.
  '11-sealed-commit': {
    still: 5.6,
    sound: { ...DROP, blips: [[0.4, 1479.98, 0.12, 1.1], [0.85, 1760, 0.12, 1.1], [1.3, 1975.53, 0.12, 1.1], [1.75, 2217.46, 0.12, 1.1], [4, 1760, 0.1, 1.2], [4.12, 2217.46, 0.1, 1.2], [4.24, 2637.02, 0.12, 1.2]] },
    html: `${glows([[1090, 560, 820, CYAN, '18'], [1300, 760, 620, VIOLET, '22'], [400, 320, 520, VIOLET, '10']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Committed before it runs.<br>Private while it runs.', { size: 60 })}${mark}`,
    script: `const X0=1090,Y0=530
      function rules(g,k){g.save();g.translate(X0,Y0);g.scale(k,k)
        g.fillStyle=grad(g,-190,190);g.beginPath();g.roundRect(-300,-190,600,380,44);g.fill();g.fillStyle='#000'
        ;[380,300,350,220].forEach((w,i)=>{const p=outCubic((T-0.35-i*0.45)/0.5);if(p<=0)return;g.beginPath();g.arc(-220,-105+i*70,17,0,TAU);g.fill();g.beginPath();g.roundRect(-175,-120+i*70,w*p,30,15);g.fill()})
        g.restore()}
      window.draw=(t)=>{begin(t);const ph=TAU*t/L
      const out=clamp(t/0.3)*(1-inOut((t-7.2)/0.6)), mix=inOut((t-3.2)/0.6), pop=outBack((t-3.5)/0.45), shut=t<3.95?1:1-outCubic((t-3.95)/0.1)
      const flash=t>=4&&t<4.4?1-(t-4)/0.4:0, run=clamp((t-4.3)/2.7), hunt=clamp((t-4.6)/0.4)*(1-clamp((t-6.7)/0.5))
      ascii(g=>{if(mix<1){g.globalAlpha=1-mix;rules(g,1-mix*0.6)}},(c)=>[C,V,c/(W/CW),out])
      if(t>3.5)ascii(g=>padlock(g,X0,Y0,1.4*pop,shut),(c,r)=>[C,V,r/(H/CH),out])
      // running: a solid ring sweeps around the lock
      ascii(g=>{g.strokeStyle='#fff';if(run>0){g.lineWidth=18;g.lineCap='round';g.beginPath();g.arc(X0,Y0,250,-Math.PI/2,-Math.PI/2+TAU*run);g.stroke()}
        if(flash>0){g.globalAlpha=flash;g.lineWidth=16;g.beginPath();g.arc(X0,Y0,(1-flash)*700+200,0,TAU);g.stroke()}},
        ()=>[C,V,0.35,out*0.9])
      if(hunt>0){const a=ph*1.4+2.2,x=X0+400*Math.cos(a),y=Y0-10+250*Math.sin(a)
        ascii(g=>{g.globalAlpha=hunt;g.setLineDash([22,12]);g.lineDashOffset=-t*40;reticle(g,x,y,90,13,ph*0.6);g.setLineDash([])},()=>[R,O,0.15,out,true])}
      o.save();o.font='500 15px Menlo, Consolas, monospace'
      o.globalAlpha=clamp((t-0.5)/0.4)*(1-clamp((t-3.1)/0.3));o.fillStyle='#7ce8f2';o.fillText('your rules',X0,Y0+235)
      o.globalAlpha=clamp((t-4.2)/0.3)*out;o.fillStyle='#7ce8f2';o.fillText('committed',X0,Y0+292)
      o.globalAlpha=clamp((t-5)/0.4)*out;o.fillStyle='#b9a6ff';o.fillText('running · private',X0,Y0+318)
      o.restore()}`,
  },
  // 3/4: a padlock stamps a line into the timeline; only then does the outcome play out to its right.
  '12-sealed-signal': {
    still: 6.2,
    sound: {
      glitch: [[0, 1, 0.5]], beds: [[0, 1.5, 0.6], [1.5, 7.7, 1]], risers: [[0.4, 1.4, 0.8]], gaps: [[1.4, 1.5]], impacts: [[1.5, 0.5]], arps: [[3, 7]],
      kicks: [[0, 0.7], [1, 0.6], [1.5, 1.1], [2, 0.8], [2.5, 0.8], [3, 0.8], [3.5, 0.8], [4, 0.9], [4.5, 0.8], [5, 0.9], [5.5, 0.8], [6, 0.9], [6.5, 0.8], [7, 0.9]],
      blips: [[0.2, 1479.98, 0.3], [1.5, 1760, 0.1, 1.2], [1.62, 2217.46, 0.1, 1.2], [1.74, 2637.02, 0.12, 1.2], [6, 1975.53, 0.15]],
    },
    html: `${glows([[1000, 600, 860, CYAN, '18'], [1350, 700, 620, VIOLET, '24'], [400, 640, 520, VIOLET, '10']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Locked in before<br>the outcome.', { size: 72 })}
      <p id="sub" style="position:absolute;left:100px;top:262px;font:500 26px/1.35 HN;letter-spacing:-0.02em;color:#f1f4f8a0">Anyone can claim conviction.<br>This shows it.</p>${mark}`,
    script: `const LX=800,BASE=800,SUB=document.getElementById('sub')
      const HP=Array.from({length:7},(_,i)=>[140+i*(LX-140)/6,640+Math.sin(i*1.9)*30])
      const OP=Array.from({length:17},(_,i)=>[LX+i*680/16,HP[6][1]-i*16-Math.sin(i*1.25)*52-Math.sin(i*0.5)*20+(i?0:0)])
      window.draw=(t)=>{begin(t)
      const out=clamp(t/0.3)*(1-inOut((t-7.2)/0.6)), drop=outBack((t-1.05)/0.45), bar=outCubic((t-1.5)/0.4), oc=inOut((t-1.9)/4.2)
      const flash=t>=1.5&&t<1.9?1-(t-1.5)/0.4:0
      ascii(g=>area(g,HP,BASE,t/1),()=>[[110,124,150],[110,124,150],0,out*0.8])
      ascii(g=>area(g,OP,BASE,oc),(c)=>[C,V,clamp((c*CW-LX)/680),out])
      // head of the outcome line
      if(oc>0&&oc<1){const n=(OP.length-1)*oc,i=Math.floor(n),f=n-i,x=lerp(OP[i][0],OP[i+1][0],f),y=lerp(OP[i][1],OP[i+1][1],f)
        ascii(g=>{const gr=g.createRadialGradient(x,y,0,x,y,60);gr.addColorStop(0,'#fff');gr.addColorStop(1,'rgba(255,255,255,0)');g.fillStyle=gr;g.fillRect(x-60,y-60,120,120)},()=>[C,C,0,0.9])}
      // the seal: a padlock drops onto the line and stamps a bar down to the baseline
      ascii(g=>{g.fillStyle='#fff';if(bar>0)g.fillRect(LX-7,470,14,(BASE-470)*bar)
        if(t>1.05)padlock(g,LX,lerp(-150,370,drop),0.78,0)
        if(flash>0){g.strokeStyle='#fff';g.globalAlpha=flash;g.lineWidth=14;g.beginPath();g.arc(LX,370,(1-flash)*560+140,0,TAU);g.stroke()}},
        (c,r)=>[C,V,r/(H/CH),out,true])
      const sp=outCubic((t-5.4)/0.6);SUB.style.opacity=sp*out;SUB.style.transform='translateY('+((1-sp)*20)+'px)'
      o.save();o.font='500 15px Menlo, Consolas, monospace'
      o.globalAlpha=clamp((t-0.4)/0.4)*out;o.fillStyle='#9aa6b8';o.fillText('before',(140+LX)/2,BASE+36)
      o.globalAlpha=clamp((t-1.7)/0.3)*out;o.fillStyle='#7ce8f2';o.fillText('sealed',LX,BASE+36)
      o.globalAlpha=clamp((t-5.6)/0.4)*out;o.fillStyle='#b9a6ff';o.fillText('outcome',LX+340,BASE+36)
      o.restore()}`,
  },
  // 4/4: closing line as a text reveal.
  '13-sealed-edge': reveal({ lines: [['Keep your edge.', 400], ['Prove you have one.', 585]], fs: 170, sub: 'sealed strategies · coming to gizu' }),
  // Nobody's business: a public portfolio, linked to its funding wallet, is locked on by crosshairs; at the drop the link
  // snaps and the positions scramble into ciphertext while the crosshairs are thrown off.
  '14-nobodys-business': {
    still: 5.6, sound: DROP,
    html: `${glows([[1080, 580, 820, CYAN, '18'], [1300, 760, 620, VIOLET, '22'], [380, 560, 480, VIOLET, '12']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Your portfolio is<br>nobody&rsquo;s business.', { size: 64 })}${mark}`,
    script: `const X0=1080,Y0=580,NX=330,LA=NX+70,LB=X0-290,MID=(LA+LB)/2
      const ROWS=[380,280,330], TG=[[X0-120,Y0-96],[X0+130,Y0+20],[X0-40,Y0+112]]
      function card(g,enc){g.save();g.translate(X0,Y0)
        g.fillStyle=grad(g,-180,180);g.beginPath();g.roundRect(-290,-180,580,360,44);g.fill();g.fillStyle='#000'
        const bar=(x,y,w,h,k)=>{if(!enc){g.beginPath();g.roundRect(x,y,w,h,h/2);g.fill();return}
          for(let s=0;s*24<410;s++)if(hash(k,s,(T*12)|0)>0.5)g.fillRect(x+s*24,y,20,h)}
        bar(-230,-130,300,58,9)
        ROWS.forEach((w,i)=>{const y=-34+i*76;g.beginPath();g.arc(-212,y+18,20,0,TAU);g.fill();bar(-170,y,w,36,i)})
        g.restore()}
      window.draw=(t)=>{begin(t);const ph=TAU*t/L
      const out=clamp(t/0.3)*(1-inOut((t-7.2)/0.6)), drop=t>=4, cut=outCubic((t-4)/0.4), flash=drop&&t<4.4?1-(t-4)/0.4:0
      const R3=TG.map(([hx,hy],i)=>{const lock=t<1+i*0.5?0:outBack((t-1-i*0.5)/0.7),a=ph*1.3+i*2.1
        const wx=X0+380*Math.cos(a),wy=Y0+230*Math.sin(a),th=drop?outCubic((t-4)/0.6):0
        return [lerp(wx,hx,lock)+(hx-X0)*th*4,lerp(wy,hy,lock)+(hy-Y0)*th*4,lerp(100,62,lock),lock,(1-th)]})
      // funding wallet and the public link to the portfolio; the drop cuts it
      ascii(g=>{g.fillStyle=grad(g,Y0-70,Y0+70);g.beginPath();g.arc(NX,Y0,70,0,TAU);g.fill();g.fillStyle='#000';g.beginPath();g.roundRect(NX-32,Y0-22,64,44,10);g.fill()
        g.strokeStyle='#fff';g.lineWidth=14;g.lineCap='round';g.beginPath()
        if(!drop){g.setLineDash([26,16]);g.lineDashOffset=-t*60;g.moveTo(LA,Y0);g.lineTo(LB,Y0)}
        else{const gp=cut*120;g.globalAlpha=lerp(1,0.35,cut);g.moveTo(LA,Y0);g.lineTo(MID-gp,Y0);g.moveTo(MID+gp,Y0);g.lineTo(LB,Y0)}
        g.stroke();g.setLineDash([])},(c)=>[C,V,c/(W/CW),out])
      ascii(g=>card(g,drop),(c,r)=>{let red=0;if(!drop)for(const [x,y,rr,lk] of R3)red=Math.max(red,lk*clamp(1-Math.hypot(c*CW-x,r*CH-y)/(rr*1.4)))
        return [C.map((v,i)=>lerp(v,R[i],red)),V.map((v,i)=>lerp(v,O[i],red)),c/(W/CW)*(1-red),out]})
      ascii(g=>{g.setLineDash([22,12]);g.lineDashOffset=-t*40;R3.forEach(([x,y,rr,lk,a])=>{if(a<=0)return;g.globalAlpha=a;reticle(g,x,y,rr,12,lk*Math.PI/4+(1-lk)*ph*0.6)});g.setLineDash([])
        if(flash>0){g.globalAlpha=flash;g.strokeStyle='#fff';g.lineWidth=16;g.beginPath();g.arc(X0,Y0,(1-flash)*700+200,0,TAU);g.stroke()}},
        ()=>[R,O,0.15+flash*0.5,out,true])
      o.save();o.font='500 15px Menlo, Consolas, monospace'
      o.globalAlpha=clamp((t-0.5)/0.4)*out;o.fillStyle='#9aa6b8';o.fillText('your wallet',NX,Y0+110)
      o.globalAlpha=clamp((t-0.8)/0.4)*(1-clamp((t-3.7)/0.3));o.fillStyle='#ff9aa3';o.fillText('public',X0,Y0+222)
      o.globalAlpha=clamp((t-4.4)/0.4)*out;o.fillStyle='#b9a6ff';o.fillText('unlinked',MID,Y0+50)
      o.globalAlpha=clamp((t-4.7)/0.4)*out;o.fillStyle='#7ce8f2';o.fillText('encrypted',X0,Y0+222)
      o.restore()}`,
  },
  // ---- 7-day X plan (Dec 31 to Jan 6). Static post visuals, written to ../weekly: render with --still. ----
  // Dec 31: one reused address on the left fans out into five fresh wallets.
  '15-bunker-on': {
    dir: 'weekly',
    still: 5,
    html: `${glows([[1150, 560, 760, CYAN, '18'], [1300, 760, 600, VIOLET, '22'], [340, 560, 460, VIOLET, '0c']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Bunker mode: on.', { size: 76 })}${mark}`,
    script: `const LX=330,LY=560,RX=1130,YS=[340,450,560,670,780],HEX=['0x7a3f…c19e','0x2d90…4b07','0xe51c…8a3d','0x09bb…f6e2','0x4c78…13a9']
      window.draw=(t)=>{begin(t)
      ascii(g=>wallet(g,LX,LY,96),()=>[[110,124,150],[110,124,150],0,0.9])
      ascii(g=>YS.forEach(y=>link(g,[[LX+110,LY],[LX+380,LY],[RX-260,y],[RX-58,y]],9,t)),(c)=>[C,V,c/(W/CW),0.55])
      ascii(g=>YS.forEach(y=>wallet(g,RX,y,46)),(c,r)=>[C,V,r/(H/CH),1])
      label('one address',LX,LY+140);label('reused for years',LX,LY+164,'#6c7789')
      YS.forEach((y,i)=>label(HEX[i],RX+78,y+5,'#7ce8f2',0.8,15,'left'))
      label('fresh wallets · never reused',RX+40,850,'#b9a6ff')}`,
  },
  // Jan 1: a public wallet history; rows get sealed one by one.
  '16-resolution': {
    dir: 'weekly',
    still: 3.4,
    html: `${glows([[1000, 600, 800, CYAN, '16'], [1250, 760, 600, VIOLET, '20']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('2027 resolution:<br>stop publishing your portfolio.', { size: 60, width: 1100 })}${mark}`,
    script: `const X0=980,Y0=590,ROW=[[300,120],[220,160],[340,90],[260,140],[190,110]]
      window.draw=(t)=>{begin(t)
      const sealed=i=>outCubic((t-1-i*0.9)/0.35)
      ascii(g=>{g.save();g.translate(X0,Y0);g.strokeStyle='#fff';g.lineWidth=10;g.beginPath();g.roundRect(-360,-230,720,460,40);g.stroke();g.fillStyle='rgba(255,255,255,0.5)'
        ROW.forEach(([a,b],i)=>{const y=-170+i*80;g.beginPath();g.arc(-290,y+20,18,0,TAU);g.fill();g.beginPath();g.roundRect(-250,y+6,a,28,14);g.fill();g.beginPath();g.roundRect(300-b,y+6,b,28,14);g.fill()})
        g.restore()},()=>[[130,144,170],[130,144,170],0,0.85])
      ascii(g=>{g.fillStyle='#fff';ROW.forEach((_,i)=>{const k=sealed(i);if(k>0){g.beginPath();g.roundRect(X0-320,Y0-178+i*80,640*k,52,10);g.fill()}})},(c)=>[C,V,clamp((c*CW-X0+330)/660),1,true])
      label('your public wallet history',X0,Y0+272)}`,
  },
  // Jan 2: four-step stock buy: USDC, private balance, fresh wallets, each buys its share.
  '17-stock-flow': {
    dir: 'weekly',
    still: 5,
    html: `${glows([[900, 580, 860, CYAN, '16'], [1250, 720, 600, VIOLET, '20']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Wall Street is closed.<br>Onchain stocks are not.', { size: 60, width: 1100 })}${mark}`,
    script: `const Y0=560,X1=230,X2=590,X3=960,X4=1300,WS=[430,560,690]
      const mini=(i)=>Array.from({length:7},(_,j)=>[X4-90+j*30,WS[i]+24-j*6-Math.sin(j*1.4+i)*12])
      window.draw=(t)=>{begin(t)
      ascii(g=>{link(g,[[X1+110,Y0],[X2-130,Y0]],9,t);WS.forEach(y=>link(g,[[X2+130,Y0],[X3-60,y]],9,t));WS.forEach(y=>link(g,[[X3+56,y],[X4-120,y]],9,t))},(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=16;g.beginPath();g.arc(X1,Y0,90,0,TAU);g.stroke();g.fillStyle='#fff';g.font='700 130px HN';g.textAlign='center';g.textBaseline='middle';g.fillText('$',X1,Y0+6)
        padlock(g,X2,Y0,0.72,0);WS.forEach(y=>wallet(g,X3,y,46))},(c,r)=>[C,V,c/(W/CW),1])
      ascii(g=>WS.forEach((_,i)=>area(g,mini(i),WS[i]+44)),(c)=>[C,V,0.6+c/(W/CW)*0.4,1])
      ;[[X1,'1  add USDC'],[X2,'2  private balance'],[X3,'3  fresh wallets'],[X4,'4  each buys its share']].forEach(([x,s],i)=>label(s,x,810,i<2?'#7ce8f2':'#b9a6ff'))}`,
  },
  // Jan 3: one number.
  '18-exposed-keys': { ...reveal({ lines: [['35.4%', 430], ['exposed keys.', 615]], fs: 210, sub: 'share of BTC supply behind exposed public keys · glassnode, november 2026' }), dir: 'weekly' },
  // Jan 4: three stack layers converge into one passkey approval on a phone.
  '19-stack': {
    dir: 'weekly',
    still: 5,
    html: `${glows([[1150, 560, 760, CYAN, '18'], [1300, 760, 600, VIOLET, '22'], [400, 560, 520, VIOLET, '0c']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Complex underneath.<br>One approval on top.', { size: 60, width: 1000 })}${mark}`,
    script: `const TX=380,YS=[400,560,720],PX=1180,PY=575,TILES=[['Aurora','confidential balance'],['1inch Fusion','stock trades'],['Monad','USDC funding']]
      window.draw=(t)=>{begin(t)
      ascii(g=>YS.forEach(y=>link(g,[[TX+200,y],[TX+380,y],[PX-330,PY],[PX-175,PY]],9,t)),(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=10;YS.forEach(y=>{g.beginPath();g.roundRect(TX-200,y-55,400,110,30);g.stroke()})},(c,r)=>[C,V,r/(H/CH),0.85])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=14;g.beginPath();g.roundRect(PX-150,PY-290,300,580,52);g.stroke()
        g.lineWidth=10;g.lineCap='round';for(let i=1;i<=4;i++){g.beginPath();g.arc(PX,PY-40,i*22,Math.PI*(1.1+i*0.03),Math.PI*(1.9-i*0.03));g.stroke();g.beginPath();g.arc(PX,PY-40,i*22,Math.PI*(0.15),Math.PI*(0.85));g.stroke()}
        g.fillStyle='#fff';g.beginPath();g.roundRect(PX-110,PY+170,220,64,32);g.fill()},(c,r)=>[C,V,(c*CW-PX+150)/300,1])
      YS.forEach((y,i)=>{label(TILES[i][0],TX,y-6,'#f1f4f8',1,20);label(TILES[i][1],TX,y+22,'#9aa6b8')})
      o.save();o.fillStyle='#04060a';o.fillRect(PX-90,PY+186,180,32);o.restore();label('Approve',PX,PY+208,'#7ce8f2',1,20)
      label('passkey',PX,PY+112,'#b9a6ff')}`,
  },
  // Jan 5: private USDC funds three vaults, each held in a fresh wallet.
  '20-earn': {
    dir: 'weekly',
    still: 5,
    html: `${glows([[1000, 580, 820, CYAN, '16'], [1250, 740, 600, VIOLET, '22']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Yield, without<br>the broadcast.', { size: 68 })}${mark}`,
    script: `const LX=330,Y0=570,VX=880,NX=1330,YS=[410,570,730],V3=['Morpho','Curvance','Aave']
      window.draw=(t)=>{begin(t)
      ascii(g=>{YS.forEach(y=>link(g,[[LX+120,Y0],[LX+260,Y0],[VX-260,y],[VX-180,y]],9,t));YS.forEach(y=>link(g,[[VX+180,y],[NX-60,y]],9,t))},(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>padlock(g,LX,Y0,0.85,0),(c,r)=>[C,V,r/(H/CH),1])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=10;YS.forEach(y=>{g.beginPath();g.roundRect(VX-180,y-55,360,110,30);g.stroke()})},(c,r)=>[C,V,r/(H/CH),0.85])
      ascii(g=>YS.forEach(y=>wallet(g,NX,y,46)),(c,r)=>[C,V,r/(H/CH),1])
      YS.forEach((y,i)=>label(V3[i],VX,y+7,'#f1f4f8',1,20))
      label('private USDC',LX,Y0+150,'#7ce8f2');label('fresh wallets',NX,820,'#b9a6ff')
      label('returns change and are not guaranteed',W/2,872,'#6c7789',1,13)}`,
  },
  // Jan 6: two columns, what stays private and what stays public.
  '21-private-public': {
    dir: 'weekly',
    still: 5,
    html: `${glows([[540, 560, 620, CYAN, '18'], [1080, 600, 620, VIOLET, '0e']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('What we hide.<br>What we don&rsquo;t.', { size: 68 })}${mark}
      ${[[520, 'Private', '#7ce8f2', ['your private USDC balance', 'the direct link from funding to holdings']], [1080, 'Public', '#9aa6b8', ['deposits to your funding address', 'what each fresh wallet holds']]].map(([x, h, c, items]) => `
      <div style="position:absolute;left:${x - 240}px;top:575px;width:480px;text-align:center">
        <div style="font:700 44px/1 HN;letter-spacing:-0.03em;color:${c}">${h}</div>
        ${items.map((s) => `<div style="margin-top:22px;font:500 24px/1.3 HN;letter-spacing:-0.01em;color:#f1f4f8cc">${s}</div>`).join('')}</div>`).join('')}
      <div style="position:absolute;left:800px;top:350px;width:1px;height:450px;background:#ffffff1c"></div>`,
    script: `window.draw=(t)=>{begin(t)
      ascii(g=>padlock(g,520,430,0.62,0),(c,r)=>[C,V,r/(H/CH),1])
      ascii(g=>padlock(g,1080,430,0.62,1),()=>[[120,134,160],[120,134,160],0,0.9])}`,
  },
}

const chameleonAt = (t) => frame({ width: W, height: H, cw: CW, ch: CH, anchorX: 0.64, anchorY: 0.55, scale: 250 }, 4.6 + 1.4 * Math.sin((2 * Math.PI * t) / LOOP), createStyler())

const run = (args, stdin) => new Promise((res, rej) => {
  const p = spawn('ffmpeg', args, { stdio: [stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'] })
  p.on('close', (c) => (c ? rej(new Error(`ffmpeg ${c}`)) : res()))
  if (stdin) stdin(p.stdin)
})

const only = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const stillOnly = process.argv.includes('--still')
const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright-core')
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? 'msedge' })
const tab = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1.2 })
tab.on('pageerror', (e) => console.error('page:', e.message))

for (const [name, scene] of Object.entries(SCENES)) {
  if (only.length && !only.includes(name)) continue
  const OUT = scene.dir ? join(HERE, '..', scene.dir) : HERE
  const src = join(OUT, `${name}.html`)
  writeFileSync(src, page(scene.html, scene.script))
  await tab.goto(pathToFileURL(src).href, { waitUntil: 'load' })
  await tab.evaluate(() => document.fonts.ready)
  const draw = (t) => tab.evaluate(([t, cells]) => window.draw(t, cells), [t, scene.chameleon ? chameleonAt(t) : null])

  await draw(scene.still)
  await tab.screenshot({ path: join(OUT, `${name}.png`) })
  if (stillOnly) { console.log(`${name}.png written`); continue }

  const wav = join(OUT, `${name}.wav`)
  writeFileSync(wav, toWav(synth(scene.sound, LOOP)))
  const frames = []
  for (let f = 0; f < FPS * LOOP; f++) { await draw(f / FPS); frames.push(await tab.screenshot({ type: 'png' })) }
  await run(['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-', '-i', wav,
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-af', 'loudnorm=I=-15.5:TP=-1:LRA=6', '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', join(OUT, `${name}.mp4`)],
  async (stdin) => { for (const b of frames) if (!stdin.write(b)) await new Promise((r) => stdin.once('drain', r)); stdin.end() })
  rmSync(wav)
  console.log(`${name}.mp4 written`)
}
await browser.close()
