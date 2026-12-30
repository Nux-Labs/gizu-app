// Gizu sound kit, matched to gizu-stealth / gizu-watched: 120 BPM grid, F# root,
// sub at 46 Hz, a side-chained detuned pad at 370 Hz, kicks on the beat, glitch blips and a riser
// into each drop, a short dead gap right before it, stepped high arps, and a tail that decays.
// synth(spec, seconds) -> stereo Float32 pair; the tail past the loop end is folded back onto the start so it loops.

const SR = 48000
const BEAT = 0.5
const F = { sub: 46.25, pad: 370, low: 185 }
const ARP = [1479.98, 1760, 1975.53, 2217.46, 2637.02, 2959.96] // F#6 A6 B6 C#7 E7 F#7

function rng(seed) { let s = seed >>> 0; return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9 >>> 0) / 4294967296) }

export function synth({ kicks = [], beds = [], gaps = [], risers = [], glitch = [], arps = [], impacts = [], blips = [] }, seconds, seed = 7) {
  const n = Math.round((seconds + 3) * SR)
  const L = new Float32Array(n), R = new Float32Array(n), send = new Float32Array(n)
  const rand = rng(seed)
  const add = (i, l, r = l, wet = 0) => { if (i >= 0 && i < n) { L[i] += l; R[i] += r; send[i] += (l + r) * 0.5 * wet } }

  // kick: pitch-dropping sine with a click
  for (const [t0, g = 1] of kicks) {
    let ph = 0
    for (let k = 0; k < SR * 0.7; k++) {
      const tau = k / SR, f = F.sub + 150 * Math.exp(-28 * tau)
      ph += (2 * Math.PI * f) / SR
      const v = g * (0.95 * Math.sin(ph) * Math.exp(-5.5 * tau) + 0.25 * Math.sin(2 * Math.PI * 2100 * tau) * Math.exp(-180 * tau))
      add(Math.round(t0 * SR) + k, v, v, 0.08)
    }
  }

  // bed: sub + detuned saw pad around 370 Hz, ducked on every half beat (side-chain pump)
  for (const [a, b, g = 1, root = F.pad] of beds) {
    const i0 = Math.round(a * SR), i1 = Math.round(b * SR)
    for (let i = i0; i < i1; i++) {
      const t = i / SR, tau = t - a
      const env = Math.min(1, tau / 0.02) * Math.min(1, (b - t) / 0.08)
      const pump = 1 - 0.82 * Math.exp(-11 * (((t % BEAT) + BEAT) % BEAT))
      let l = 0, r = 0
      for (let h = 1; h <= 7; h++) {
        const w = 1 / (h * h * h * 0.5 + 0.5)
        l += w * (Math.sin(2 * Math.PI * root * h * t) + Math.sin(2 * Math.PI * root * 1.009 * h * t + 1.3))
        r += w * (Math.sin(2 * Math.PI * root * 0.991 * h * t + 0.7) + Math.sin(2 * Math.PI * root * 1.002 * h * t + 2.1))
      }
      const sub = 0.3 * Math.sin(2 * Math.PI * F.sub * t)
      const sway = 0.85 + 0.15 * Math.sin(2 * Math.PI * t * 0.25)
      add(i, g * env * pump * (0.13 * l * sway + sub), g * env * pump * (0.13 * r * sway + sub), 0.25)
    }
  }

  // riser: band-passed noise sweeping up plus a rising tone
  for (const [a, b, g = 1] of risers) {
    let y1 = 0, y2 = 0, ph = 0
    for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) {
      const p = (i / SR - a) / (b - a), fc = 300 * Math.pow(30, p), w = (2 * Math.PI * fc) / SR, q = 0.35
      const x = rand() * 2 - 1
      const y = x * w * q + y1 * (2 - w * w - w * q) - y2 * (1 - w * q)
      y2 = y1; y1 = Math.max(-4, Math.min(4, y))
      ph += (2 * Math.PI * (220 + 1200 * p * p)) / SR
      const v = g * p * p * (0.22 * y + 0.05 * Math.sin(ph))
      add(i, v * (0.8 + 0.2 * Math.sin(ph * 0.01)), v, 0.4)
    }
  }

  // glitch: data blips on a 16th grid, 4-9 kHz, very short
  for (const [a, b, g = 1] of glitch) {
    for (let t = a; t < b; t += BEAT / 4) {
      if (rand() < 0.45) continue
      const f = 3800 + rand() * 5200, len = 0.012 + rand() * 0.03, pan = rand()
      for (let k = 0; k < len * SR; k++) { const v = g * 0.09 * Math.sign(Math.sin(2 * Math.PI * f * k / SR)) * (1 - k / (len * SR)); add(Math.round(t * SR) + k, v * pan, v * (1 - pan), 0.3) }
    }
  }

  // stepped arps: 16ths climbing the F# minor pentatonic
  for (const [a, b, g = 1] of arps) {
    let step = 0
    for (let t = a; t < b; t += BEAT / 4, step++) {
      const f = ARP[(step % 4) + Math.floor(step / 8) % 3], pan = 0.5 + 0.35 * Math.sin(step)
      for (let k = 0; k < SR * 0.12; k++) {
        const tau = k / SR, v = g * 0.07 * (Math.sin(2 * Math.PI * f * tau) + 0.3 * Math.sin(6 * Math.PI * f * tau)) * Math.exp(-28 * tau)
        add(Math.round(t * SR) + k, v * pan, v * (1 - pan), 0.5)
      }
    }
  }

  // single pitched blips (pings, lock beeps)
  for (const [t0, f, len = 0.25, g = 1] of blips) {
    for (let k = 0; k < len * SR; k++) { const tau = k / SR, v = g * 0.16 * Math.sin(2 * Math.PI * f * tau) * Math.exp(-14 * tau); add(Math.round(t0 * SR) + k, v, v, 0.6) }
  }

  // impact: deep boom + noise crack, big reverb send
  for (const [t0, g = 1] of impacts) {
    let ph = 0
    for (let k = 0; k < SR * 2.2; k++) {
      const tau = k / SR
      ph += (2 * Math.PI * (34 + 90 * Math.exp(-10 * tau))) / SR
      const v = g * (1.0 * Math.sin(ph) * Math.exp(-2.4 * tau) + 0.3 * (rand() * 2 - 1) * Math.exp(-22 * tau))
      add(Math.round(t0 * SR) + k, v, v, 0.5)
    }
  }

  // reverb: 4 combs + 2 allpasses on the send bus, slightly different per side
  const verb = (buf, offs) => {
    const out = new Float32Array(n)
    for (const [d, fb] of [[1557, 0.84], [1617, 0.83], [1491, 0.85], [1422, 0.84]].map(([d, f]) => [d + offs, f])) {
      const z = new Float32Array(d); let lp = 0
      for (let i = 0; i < n; i++) { const y = z[i % d]; lp = y * 0.6 + lp * 0.4; z[i % d] = buf[i] + lp * fb; out[i] += y * 0.25 }
    }
    for (const d of [225 + offs, 556 + offs]) {
      const z = new Float32Array(d)
      for (let i = 0; i < n; i++) { const y = z[i % d], x = out[i]; z[i % d] = x + y * 0.5; out[i] = y - x * 0.5 }
    }
    return out
  }
  const vl = verb(send, 0), vr = verb(send, 23)
  for (let i = 0; i < n; i++) { L[i] += vl[i] * 0.55; R[i] += vr[i] * 0.55 }

  // dead air right before a drop (everything but the reverb tail of what came before is cut)
  for (const [a, b] of gaps) for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) { L[i] *= 0.08; R[i] *= 0.08 }

  // fold the tail into the start so the loop is seamless
  const m = Math.round(seconds * SR)
  for (let i = m; i < n; i++) { L[i - m] += L[i]; R[i - m] += R[i] }
  return [L.subarray(0, m), R.subarray(0, m)]
}

export function wav([L, R]) {
  let peak = 1e-9
  for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]))
  const g = 0.95 / peak, buf = Buffer.alloc(44 + L.length * 4)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + L.length * 4, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(L.length * 4, 40)
  for (let i = 0; i < L.length; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i] * g)) * 32767), 44 + i * 4)
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i] * g)) * 32767), 46 + i * 4)
  }
  return buf
}
