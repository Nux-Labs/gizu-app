// 7-day X plan (Dec 31 to Jan 6): one visual per post, named <day>-<post> (1 = main post, 2+ = replies).
// Scenes use the posters.mjs runtime; render with: node ../perps/posters.mjs --still [name ...]
export default ({ glows, headline, mark, reveal, CYAN, VIOLET }) => ({
  // Dec 31: one reused address on the left fans out into five fresh wallets.
  '31-1': {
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
  // Dec 31, reply 1: a revealed public key is targeted; funds move to fresh wallets whose keys were never revealed.
  '31-2': {
    still: 5,
    html: `${glows([[1150, 560, 700, CYAN, '18'], [1300, 760, 560, VIOLET, '20'], [470, 560, 520, '#ff5d6c', '0c']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Move to keys that were<br>never revealed.', { size: 60, width: 1100 })}${mark}`,
    script: `const KX=470,KY=570,RX=1200,YS=[430,570,710]
      function key(g,x,y,k){g.save();g.translate(x,y);g.scale(k,k);g.fillStyle=grad(g,-90,90);g.beginPath();g.arc(-150,0,90,0,TAU);g.fill();g.fillRect(-80,-22,330,44);g.fillRect(170,22,30,50);g.fillRect(220,22,30,72)
        g.fillStyle='#000';g.beginPath();g.arc(-150,0,34,0,TAU);g.fill();g.restore()}
      window.draw=(t)=>{begin(t)
      ascii(g=>key(g,KX,KY,1),(c,r)=>{const red=clamp(1-Math.hypot(c*CW-KX+150,r*CH-KY)/260);return [[120,134,160].map((v,i)=>lerp(v,R[i],red)),[120,134,160].map((v,i)=>lerp(v,O[i],red)),0,0.95]})
      ascii(g=>{g.setLineDash([22,12]);g.lineDashOffset=-t*40;reticle(g,KX-150,KY,120,12,Math.PI/4+0.1*Math.sin(TAU*t/L));g.setLineDash([])},()=>[R,O,0.15,1,true])
      ascii(g=>YS.forEach(y=>link(g,[[KX+300,KY],[KX+430,KY],[RX-200,y],[RX-60,y]],9,t)),(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>YS.forEach(y=>wallet(g,RX,y,48)),(c,r)=>[C,V,r/(H/CH),1])
      label('public key revealed',KX,KY+180,'#ff9aa3');label('never revealed',RX,YS[2]+100,'#7ce8f2')
      label('no such attack exists today',W/2,870,'#6c7789',1,13)}`,
  },
  // Dec 31, reply 2: one address guards everything and is watched; Gizu splits it into many fresh wallets.
  '31-3': {
    still: 5,
    html: `${glows([[1200, 580, 700, CYAN, '18'], [1350, 760, 560, VIOLET, '20'], [400, 580, 500, '#ff5d6c', '0c']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('One key for everything?<br>Split it.', { size: 60, width: 1100 })}${mark}`,
    script: `const LX=400,LY=590,GX=[1060,1210,1360],GY=[430,590,750]
      window.draw=(t)=>{begin(t)
      ascii(g=>wallet(g,LX,LY,120),(c,r)=>{const red=clamp(1-Math.hypot(c*CW-LX,r*CH-LY)/240)*0.8;return [[120,134,160].map((v,i)=>lerp(v,R[i],red)),[120,134,160].map((v,i)=>lerp(v,O[i],red)),0,0.95]})
      ascii(g=>{g.setLineDash([22,12]);g.lineDashOffset=-t*40;reticle(g,LX,LY,150,12,Math.PI/4);g.setLineDash([])},()=>[R,O,0.15,1,true])
      ascii(g=>GY.forEach(y=>link(g,[[LX+190,LY],[LX+360,LY],[GX[0]-150,y],[GX[0]-50,y]],9,t)),(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>GX.forEach(x=>GY.forEach(y=>wallet(g,x,y,40))),(c,r)=>[C,V,r/(H/CH),1])
      label('one address, years of history',LX,LY+200,'#ff9aa3')
      label('new wallets for each investment and withdrawal',GX[1],850,'#b9a6ff')}`,
  },
  // Dec 31, reply 3: the honest limit, as a text reveal.
  '31-4': reveal({ lines: [['Not post-quantum yet.', 400], ['Less exposure per key.', 585]], fs: 150, sub: 'standard ethereum signatures today · bunker mode while the industry upgrades' }),
  // Jan 1: a public wallet history; rows get sealed one by one.
  '1-1': {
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
  // Jan 1, reply: a 24-word seed grid is struck out; a passkey fingerprint replaces it.
  '1-2': {
    still: 5,
    html: `${glows([[1150, 560, 700, CYAN, '18'], [1300, 760, 560, VIOLET, '20']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('No seed phrase.<br>Just a passkey.', { size: 64 })}${mark}`,
    script: `const GX=240,GY=360,FX=1150,FY=570
      window.draw=(t)=>{begin(t)
      ascii(g=>{g.fillStyle='rgba(255,255,255,0.5)';for(let r=0;r<6;r++)for(let c=0;c<4;c++){g.beginPath();g.roundRect(GX+c*150,GY+r*72,128,40,20);g.fill()}},()=>[[120,134,160],[120,134,160],0,0.9])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=16;g.lineCap='round';g.beginPath();g.moveTo(GX-20,GY-20);g.lineTo(GX+600,GY+430);g.moveTo(GX+600,GY-20);g.lineTo(GX-20,GY+430);g.stroke()},()=>[R,O,0.3,1,true])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=12;g.lineCap='round';for(let i=1;i<=6;i++){const r=i*26,s=0.04*i;g.beginPath();g.arc(FX,FY,r,Math.PI*(1.05+s),Math.PI*(1.95-s));g.stroke();g.beginPath();g.arc(FX,FY,r,Math.PI*(0.1+s),Math.PI*(0.9-s*2));g.stroke()}},(c,r)=>[C,V,r/(H/CH),1])
      label('24 words in a drawer',GX+290,GY+480,'#ff9aa3');label('passkey · keys stay on your phone',FX,FY+220,'#7ce8f2')}`,
  },
  // Jan 2, main: one number.
  '2-1': reveal({ lines: [['$18.8B', 430], ['onchain stock volume.', 600]], fs: 200, sub: 'stock tokens on robinhood chain · uniswap volume in under six months · dec 29' }),
  // Jan 2: four-step stock buy: USDC, private balance, fresh wallets, each buys its share.
  '2-2': {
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
  '3-1': reveal({ lines: [['35.4%', 430], ['exposed keys.', 615]], fs: 210, sub: 'share of BTC supply behind exposed public keys · glassnode, november 2026' }),
  // Jan 3, reply: many fresh wallets flow into one portfolio, nothing to manage.
  '3-2': {
    still: 5,
    html: `${glows([[1180, 580, 700, CYAN, '18'], [1300, 760, 560, VIOLET, '22']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Address hygiene,<br>on autopilot.', { size: 64 })}${mark}`,
    script: `const GX=[230,380,530,680],GY=[420,580,740],PX=1200,PY=580
      const PTS=Array.from({length:9},(_,i)=>[PX-180+i*45,PY+70-i*14-Math.sin(i*1.3)*22])
      window.draw=(t)=>{begin(t)
      ascii(g=>GY.forEach(y=>link(g,[[GX[3]+50,y],[PX-380,PY],[PX-240,PY]],9,t)),(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>GX.forEach(x=>GY.forEach(y=>wallet(g,x,y,36))),(c,r)=>[C,V,c/(W/CW)*0.6,1])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=12;g.beginPath();g.roundRect(PX-230,PY-170,460,340,40);g.stroke();area(g,PTS,PY+120)},(c,r)=>[C,V,r/(H/CH),1])
      label('fresh wallets for every investment and withdrawal',(GX[0]+GX[3])/2,850,'#b9a6ff');label('one portfolio',PX,PY+220,'#7ce8f2')}`,
  },
  // Jan 4: three stack layers converge into one passkey approval on a phone.
  '4-1': {
    still: 5,
    html: `${glows([[1150, 560, 760, CYAN, '18'], [1300, 760, 600, VIOLET, '22'], [400, 560, 520, VIOLET, '0c']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Private investing takes<br>a serious stack.', { size: 60, width: 1000 })}${mark}`,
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
  // Jan 4, reply: three things the stack gives you.
  '4-2': {
    still: 5,
    html: `${glows([[800, 580, 860, CYAN, '16'], [1250, 740, 600, VIOLET, '20']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Complex underneath.<br>One approval on top.', { size: 60, width: 1000 })}${mark}`,
    script: `const XS=[330,800,1270],Y0=540
      window.draw=(t)=>{begin(t)
      ascii(g=>{padlock(g,XS[0],Y0+10,0.55,0);g.strokeStyle='#fff';g.lineWidth=12;g.lineCap='round';g.beginPath();g.arc(XS[0],Y0,150,-Math.PI*0.35,Math.PI*1.45);g.stroke()
        const a=-Math.PI*0.35,x=XS[0]+150*Math.cos(a),y=Y0+150*Math.sin(a);g.fillStyle='#fff';g.beginPath();g.moveTo(x+30,y-6);g.lineTo(x-14,y-30);g.lineTo(x-6,y+24);g.closePath();g.fill()},(c,r)=>[C,V,r/(H/CH),1])
      ascii(g=>{const x=XS[1];g.strokeStyle='#fff';g.lineWidth=12;g.beginPath();g.roundRect(x-120,Y0-150,240,300,28);g.stroke();g.fillStyle='rgba(255,255,255,0.45)';[150,110,130].forEach((w,i)=>{g.beginPath();g.roundRect(x-80,Y0-100+i*50,w,22,11);g.fill()})
        g.fillStyle='#fff';g.beginPath();g.roundRect(x-80,Y0+70,160,34,17);g.fill()},(c,r)=>[C,V,r/(H/CH),1])
      ascii(g=>{const x=XS[2];g.strokeStyle='#fff';g.lineWidth=12;g.beginPath();g.roundRect(x-95,Y0-165,190,330,36);g.stroke();g.lineWidth=14;g.lineCap='round';g.beginPath();g.arc(x,Y0,58,-Math.PI/2,-Math.PI/2+TAU*0.62);g.stroke()},(c,r)=>[C,V,r/(H/CH),1])
      ;['sell back into private USDC','minimum received, shown before you sign','progress saved if your phone dies'].forEach((s,i)=>label(s,XS[i],Y0+240,i?'#b9a6ff':'#7ce8f2'))}`,
  },
  // Jan 5, main: the real Earn screen from the app (captured from the mobile web harness, demo data).
  '5-1': {
    still: 5,
    html: `${glows([[1180, 470, 700, CYAN, '20'], [1300, 700, 560, VIOLET, '22']])}
      <canvas id="c"></canvas><div class="fade"></div>
      ${headline('Your yield strategy<br>is not a broadcast.', { y: 300, size: 64, width: 760 })}
      <p style="position:absolute;left:100px;top:470px;width:640px;font:500 26px/1.4 HN;letter-spacing:-0.02em;color:#f1f4f8a0">Vaults from Morpho, Curvance and Aave, funded from a private USDC balance and held across fresh wallets.</p>
      <p style="position:absolute;left:100px;top:620px;font:500 15px/1 Menlo,Consolas,monospace;color:#6c7789">returns change and are not guaranteed</p>
      <div style="position:absolute;left:96px;top:92px;display:flex;align-items:center;gap:14px">${mark.match(/<svg[\s\S]*<\/svg>/)[0]}<span style="font:500 30px/1 HN;letter-spacing:-0.03em;color:#f1f4f8">Gizu</span></div>
      <img src="screen-earn.png" style="position:absolute;left:1000px;top:40px;height:820px;border-radius:52px;box-shadow:0 0 0 2px #ffffff1c,0 40px 120px #000">`,
    script: `window.draw=(t)=>{begin(t)}`,
  },
  // Jan 5, reply: what you see before entering a vault.
  '5-2': {
    still: 5,
    html: `${glows([[1000, 600, 800, CYAN, '16'], [1250, 760, 600, VIOLET, '20']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Know the vault<br>before you enter.', { size: 64 })}${mark}`,
    script: `const X0=1000,Y0=590,ROWS=['curator','strategy','current rate','withdrawal terms'],BW=[200,260,120,230]
      window.draw=(t)=>{begin(t)
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=12;g.beginPath();g.roundRect(X0-360,Y0-220,720,440,40);g.stroke();g.fillStyle='rgba(255,255,255,0.55)';BW.forEach((w,i)=>{g.beginPath();g.roundRect(X0+290-w,Y0-152+i*96,w,30,15);g.fill()})},(c,r)=>[C,V,(c*CW-X0+360)/720,1])
      ROWS.forEach((s,i)=>label(s,X0-300,Y0-130+i*96,'#f1f4f8',1,20,'left'))
      label('returns change and are not guaranteed',X0,Y0+280,'#6c7789',1,14)}`,
  },
  // Jan 6: two columns, what stays private and what stays public.
  '6-1': {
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
  // Jan 6, reply: today and next on PQC.
  '6-2': {
    still: 5,
    html: `${glows([[520, 580, 620, CYAN, '18'], [1120, 600, 620, VIOLET, '14']])}
      <canvas id="c"></canvas><div class="fade"></div>${headline('Where we stand<br>on PQC.', { size: 68 })}${mark}`,
    script: `const AX=480,BX=1120,Y0=540
      window.draw=(t)=>{begin(t)
      ascii(g=>link(g,[[AX+130,Y0],[BX-120,Y0]],9,t),(c)=>[C,V,c/(W/CW),0.5])
      ascii(g=>padlock(g,AX,Y0+10,0.62,0),(c,r)=>[C,V,r/(H/CH),1])
      ascii(g=>{g.strokeStyle='#fff';g.lineWidth=12;g.setLineDash([26,18]);g.lineDashOffset=-t*20;g.beginPath();g.arc(BX,Y0,100,0,TAU);g.stroke();g.setLineDash([])},()=>[V,V,0,0.6])
      label('today',AX,Y0+170,'#7ce8f2',1,22);label('bunker mode: fresh wallets, no address reuse',AX,Y0+202)
      label('next',BX,Y0+170,'#b9a6ff',1,22);label("following ethereum's post-quantum work",BX,Y0+202)
      label('what would you want from a post-quantum investment app?',W/2,850,'#6c7789',1,14)}`,
  },
})
