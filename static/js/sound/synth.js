// Shared Web Audio pieces: noise, the engine's waveform, a reverb, the crowd / rain beds, and every one-shot
// effect (start beeps, lights-out boom, whooshes, crashes, wheel guns, battery surges, chimes, the fanfare).
// Everything is synthesized: no audio files to download.

export function makeShared(ctx) {
  const sr = ctx.sampleRate;
  const noise = ctx.createBuffer(1, Math.floor(sr * 3), sr);   // 3 s of white noise, looped by anything that hisses
  const d = noise.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return { noise, engineWave: engineWave(ctx), drive: driveCurve(2.4), reverb: impulse(ctx, 2.6, 3.2) };
}

/** One engine cycle (two crank turns) of a turbo V6: strong pulses at the 6 firings, the V's bank-to-bank
 *  imbalance at 3, and a little cycle-to-cycle roughness everywhere else. Played at rpm / 120 Hz. */
function engineWave(ctx) {
  const N = 72, re = new Float32Array(N + 1), im = new Float32Array(N + 1);
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 1; k <= N; k++) {
    let a;
    if (k % 6 === 0) a = 1 / Math.pow(k / 6, 0.7);
    else if (k % 3 === 0) a = 0.34 / Math.pow(k / 3, 0.85);
    else a = (0.05 + 0.13 * rnd()) / Math.pow(k, 0.5);
    const ph = rnd() * Math.PI * 2;
    re[k] = a * Math.cos(ph); im[k] = a * Math.sin(ph);
  }
  return ctx.createPeriodicWave(re, im);
}
function driveCurve(k) {
  const n = 2048, c = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(k * x) / Math.tanh(k); }
  return c;
}
function impulse(ctx, secs, decay) {   // a stereo hall: decaying noise with a soft onset
  const sr = ctx.sampleRate, len = Math.floor(sr * secs), b = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = b.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay) * Math.min(1, i / (sr * 0.015));
  }
  return b;
}

// ---------------------------------------------------------------- small helpers
export const gainN = (ctx, v = 0) => { const g = ctx.createGain(); g.gain.value = v; return g; };
export function filt(ctx, type, f, q = 0.7) { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; }
export function noiseSrc(A, t, dur) {
  const s = A.ctx.createBufferSource(); s.buffer = A.sh.noise; s.loop = true;
  s.start(t, Math.random() * 2.5); s.stop(t + dur + 0.05); return s;
}
export function osc(ctx, type, f, t, dur) {
  const o = ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, t); o.start(t); o.stop(t + dur + 0.05); return o;
}
export const chain = (...n) => { for (let i = 0; i < n.length - 1; i++) n[i].connect(n[i + 1]); return n[n.length - 1]; };
/** Attack to `peak` in `a` s, hold, then an exponential tail of `d` s. */
export function env(g, t, peak, a, d, hold = 0) {
  const p = g.gain;
  p.setValueAtTime(0.0001, t);
  p.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a);
  if (hold) p.setValueAtTime(Math.max(0.0002, peak), t + a + hold);
  p.exponentialRampToValueAtTime(0.0001, t + a + hold + d);
}
/** A gain that also feeds the reverb by `wet`; connect sources to the returned node. */
function wet(A, out, amt) { const g = gainN(A.ctx, 1); g.connect(out); if (amt) { const s = gainN(A.ctx, amt); g.connect(s); s.connect(A.verb); } return g; }

/** A spot on track (sim metres) to play a one-shot from, heard from wherever the camera is. */
export function placeAt(A, x, y) {
  const p = A.ctx.createPanner();
  p.panningModel = "equalpower"; p.distanceModel = "inverse"; p.refDistance = 15; p.rolloffFactor = 0.6; p.maxDistance = 3000;
  if (p.positionX) { p.positionX.value = x; p.positionY.value = 0.6; p.positionZ.value = -y; } else p.setPosition(x, 0.6, -y);
  p.connect(A.buses.fx);
  return p;
}

// ---------------------------------------------------------------- crowd and rain
export class Ambience {
  constructor(A) {
    const ctx = A.ctx, t = ctx.currentTime;
    const src = ctx.createBufferSource(); src.buffer = A.sh.noise; src.loop = true; src.start(t, 0.7);
    this.crowd = gainN(ctx, 0); this.rain = gainN(ctx, 0);
    chain(src, filt(ctx, "bandpass", 620, 0.6), this.crowd, A.buses.fx);
    chain(src, filt(ctx, "highpass", 1600, 0.5), filt(ctx, "lowpass", 7500, 0.5), this.rain, A.buses.fx);
    this.A = A;
  }
  set(crowd, rain) {
    const t = this.A.ctx.currentTime;
    this.crowd.gain.setTargetAtTime(crowd, t, 1.2);
    this.rain.gain.setTargetAtTime(rain, t, 2);
  }
}

// ---------------------------------------------------------------- one-shots: SFX.name(A, t, ...)
export const SFX = {
  /** A start light comes on. */
  beep(A, t) {
    const ctx = A.ctx, g = gainN(ctx);
    env(g, t, 0.2, 0.004, 0.2, 0.06);
    const o = osc(ctx, "square", 880, t, 0.35), s = osc(ctx, "sine", 1760, t, 0.35), sg = gainN(ctx, 0.35);
    chain(o, filt(ctx, "lowpass", 2600), g, wet(A, A.buses.fx, 0.25));
    chain(s, sg, g);
  },
  /** Lights out: a low boom and a wash. */
  boom(A, t, peak = 0.9) {
    const ctx = A.ctx, out = wet(A, A.buses.fx, 0.5);
    const o = osc(ctx, "sine", 95, t, 1.8); o.frequency.exponentialRampToValueAtTime(34, t + 0.9);
    const g = gainN(ctx); env(g, t, peak, 0.006, 1.6); chain(o, g, out);
    const n = noiseSrc(A, t, 1.6), ng = gainN(ctx); env(ng, t, peak * 0.35, 0.004, 1.3);
    chain(n, filt(ctx, "lowpass", 1400), ng, out);
  },
  /** Something fast goes by (an overtake). */
  whoosh(A, t, dur = 0.9, peak = 0.28) {
    const ctx = A.ctx, n = noiseSrc(A, t, dur), bp = filt(ctx, "bandpass", 380, 1.3), g = gainN(ctx);
    bp.frequency.setValueAtTime(380, t); bp.frequency.exponentialRampToValueAtTime(3600, t + dur * 0.55); bp.frequency.exponentialRampToValueAtTime(900, t + dur);
    env(g, t, peak, dur * 0.45, dur * 0.55);
    const p = ctx.createStereoPanner(); p.pan.setValueAtTime(-0.8, t); p.pan.linearRampToValueAtTime(0.8, t + dur);
    chain(n, bp, g, p, wet(A, A.buses.fx, 0.2));
  },
  /** Contact: a thud, crunching carbon and a metallic ring. p = how hard (0-1); out = where (placeAt) or the fx bus. */
  crunch(A, t, p = 0.6, out = A.buses.fx) {
    const ctx = A.ctx, k = 0.35 + 0.65 * p;
    const n = noiseSrc(A, t, 0.5), ng = gainN(ctx); env(ng, t, 0.55 * k, 0.003, 0.28);
    chain(n, filt(ctx, "lowpass", 2600 + 2000 * p), ng, out);
    const th = osc(ctx, "sine", 130, t, 0.3); th.frequency.exponentialRampToValueAtTime(48, t + 0.2);
    const tg = gainN(ctx); env(tg, t, 0.75 * k, 0.004, 0.25); chain(th, tg, out);
    for (const [f, d] of [[517, 0.6], [1213, 0.45], [2311, 0.3]]) {
      const o = osc(ctx, "sine", f * (0.97 + Math.random() * 0.06), t, d), g = gainN(ctx);
      env(g, t, 0.07 * k, 0.002, d); chain(o, g, out);
    }
    for (let i = 0; i < 4 + 6 * p; i++) {   // debris skittering away
      const at = t + 0.05 + Math.random() * 0.6, s = noiseSrc(A, at, 0.05), g = gainN(ctx);
      env(g, at, 0.12 * k * Math.random(), 0.002, 0.03); chain(s, filt(ctx, "highpass", 2500), g, out);
    }
  },
  /** A pit stop: four wheel guns, a rattle each, then the jack dropping. */
  wheelGun(A, t, out = A.buses.fx) {
    const ctx = A.ctx;
    [0, 0.17, 0.31, 0.46].forEach((dt, i) => {
      const at = t + dt + Math.random() * 0.04, dur = 0.26 + Math.random() * 0.08;
      const am = osc(ctx, "square", 42 + i * 3, at, dur), amg = gainN(ctx, 0.5), rattle = gainN(ctx, 0.6);
      am.connect(amg); amg.connect(rattle.gain);   // 0.1-1.1: the gun's hammering, after the envelope
      const g = gainN(ctx); env(g, at, 0.32, 0.004, 0.05, dur - 0.05);
      const saw = osc(ctx, "sawtooth", 150 + i * 9, at, dur), n = noiseSrc(A, at, dur), ng = gainN(ctx, 0.6);
      chain(saw, filt(ctx, "lowpass", 1100), g, rattle, out);
      chain(n, filt(ctx, "bandpass", 1800, 1.6), ng, g);
    });
    const at = t + 2.1, th = osc(ctx, "sine", 90, at, 0.25), g = gainN(ctx);
    th.frequency.exponentialRampToValueAtTime(45, at + 0.15); env(g, at, 0.4, 0.003, 0.2); chain(th, g, out);
  },
  /** Battery attack / full deploy: an electric surge up through the gears, with arcing crackle. */
  surge(A, t, peak = 0.22) {
    const ctx = A.ctx, out = wet(A, A.buses.fx, 0.25);
    const saw = osc(ctx, "sawtooth", 90, t, 1); saw.frequency.exponentialRampToValueAtTime(1500, t + 0.75);
    const bp = filt(ctx, "bandpass", 300, 3.5); bp.frequency.exponentialRampToValueAtTime(3200, t + 0.75);
    const g = gainN(ctx); env(g, t, peak, 0.08, 0.6, 0.2); chain(saw, bp, g, out);
    const w = osc(ctx, "sine", 700, t, 1.2); w.frequency.exponentialRampToValueAtTime(2800, t + 0.9);
    const wg = gainN(ctx); env(wg, t, peak * 0.35, 0.2, 0.6, 0.2); chain(w, wg, out);
    for (let i = 0; i < 14; i++) {
      const at = t + Math.random() * 0.8, s = noiseSrc(A, at, 0.02), cg = gainN(ctx);
      env(cg, at, peak * (0.4 + Math.random() * 0.6), 0.001, 0.012); chain(s, filt(ctx, "highpass", 3000), cg, out);
    }
  },
  /** The car you're watching opens up the battery: a short electric swell. */
  boost(A, t) {
    const ctx = A.ctx, o = osc(ctx, "triangle", 500, t, 0.6), g = gainN(ctx);
    o.frequency.exponentialRampToValueAtTime(1900, t + 0.45); env(g, t, 0.07, 0.12, 0.35);
    chain(o, filt(ctx, "bandpass", 1400, 1.2), g, wet(A, A.buses.fx, 0.2));
  },
  /** ...and its battery is nearly flat: two low beeps. */
  lowBattery(A, t) {
    const ctx = A.ctx;
    for (const dt of [0, 0.16]) {
      const o = osc(ctx, "square", 392, t + dt, 0.12), g = gainN(ctx); env(g, t + dt, 0.07, 0.004, 0.08, 0.03);
      chain(o, filt(ctx, "lowpass", 1500), g, A.buses.fx);
    }
  },
  /** ...or it's full again: a rising two-note blip. */
  charged(A, t) {
    const ctx = A.ctx;
    [[880, 0], [1318.5, 0.09]].forEach(([f, dt]) => {
      const o = osc(ctx, "sine", f, t + dt, 0.2), g = gainN(ctx); env(g, t + dt, 0.07, 0.005, 0.16);
      chain(o, g, wet(A, A.buses.fx, 0.3));
    });
  },
  /** DRS flap opens: a click and a rush of air. */
  drs(A, t) {
    const ctx = A.ctx, c = noiseSrc(A, t, 0.03), cg = gainN(ctx); env(cg, t, 0.2, 0.001, 0.012);
    chain(c, filt(ctx, "highpass", 1800), cg, A.buses.fx);
    const th = osc(ctx, "sine", 260, t, 0.1), tg = gainN(ctx); th.frequency.exponentialRampToValueAtTime(130, t + 0.06);
    env(tg, t, 0.1, 0.002, 0.07); chain(th, tg, A.buses.fx);
    const a = noiseSrc(A, t, 0.5), bp = filt(ctx, "bandpass", 600, 0.8), ag = gainN(ctx);
    bp.frequency.exponentialRampToValueAtTime(2400, t + 0.4); env(ag, t, 0.06, 0.06, 0.35); chain(a, bp, ag, A.buses.fx);
  },
  /** A bell: "purple" (fastest lap) or "soft" (results, a new track). */
  chime(A, t, kind = "soft") {
    const ctx = A.ctx, out = wet(A, A.buses.fx, 0.45);
    const notes = kind === "purple" ? [1046.5, 1568] : [784, 1174.7];
    notes.forEach((f, i) => {
      const at = t + i * 0.13;
      [[1, 0.1, 1.5], [2, 0.035, 0.9], [2.76, 0.03, 0.7], [5.4, 0.012, 0.3]].forEach(([m, a, d]) => {
        const o = osc(ctx, "sine", f * m, at, d), g = gainN(ctx); env(g, at, a * (kind === "purple" ? 1.2 : 0.8), 0.003, d); chain(o, g, out);
      });
    });
  },
  /** A penalty: a flat double buzz. */
  buzz(A, t) {
    const ctx = A.ctx;
    for (const dt of [0, 0.3]) {
      const o = osc(ctx, "square", 110, t + dt, 0.25), g = gainN(ctx); env(g, t + dt, 0.11, 0.005, 0.05, 0.18);
      chain(o, filt(ctx, "lowpass", 900), g, A.buses.fx);
    }
  },
  /** Safety car: a two-tone alert. */
  alert(A, t) {
    const ctx = A.ctx;
    [784, 622, 784, 622].forEach((f, i) => {
      const at = t + i * 0.2, o = osc(ctx, "triangle", f, at, 0.2), g = gainN(ctx); env(g, at, 0.08, 0.01, 0.06, 0.1);
      chain(o, g, wet(A, A.buses.fx, 0.2));
    });
  },
  /** Rain arrives: distant thunder. */
  thunder(A, t) {
    const ctx = A.ctx, n = noiseSrc(A, t, 4.5), g = gainN(ctx), p = g.gain;
    p.setValueAtTime(0.0001, t); p.exponentialRampToValueAtTime(0.5, t + 0.08);
    let at = t + 0.3;
    for (let i = 0; i < 6; i++) { p.exponentialRampToValueAtTime(0.12 + Math.random() * 0.35, at); at += 0.25 + Math.random() * 0.45; }
    p.exponentialRampToValueAtTime(0.0001, t + 4.4);
    chain(n, filt(ctx, "lowpass", 170, 0.8), g, wet(A, A.buses.fx, 0.4));
  },
  /** A car retires: everything winds down. */
  powerDown(A, t) {
    const ctx = A.ctx, o = osc(ctx, "sawtooth", 900, t, 1.4), g = gainN(ctx);
    o.frequency.exponentialRampToValueAtTime(40, t + 1.3); env(g, t, 0.08, 0.01, 1.2);
    chain(o, filt(ctx, "lowpass", 1400), g, wet(A, A.buses.fx, 0.3));
  },
  /** The crowd roars (amt 0-1.5). */
  crowd(A, t, amt = 1) {
    const ctx = A.ctx, out = wet(A, A.buses.fx, 0.3), dur = 3.2;
    const trem = osc(ctx, "sine", 5.3, t, dur), tg = gainN(ctx, 0.3), wave = gainN(ctx, 1);
    trem.connect(tg); tg.connect(wave.gain); wave.connect(out);   // 0.7-1.3 swell, after the envelope
    [[520, 0.8, 1], [1350, 1.2, 0.6]].forEach(([f, q, k]) => {
      const n = noiseSrc(A, t, dur), g = gainN(ctx); env(g, t, 0.2 * amt * k, 0.35, dur - 0.5, 0.15);
      chain(n, filt(ctx, "bandpass", f, q), g, wave);
    });
  },
  /** Chequered flag: brass stabs into a held D major chord over timpani. */
  fanfare(A, t) {
    const ctx = A.ctx, out = wet(A, A.buses.fx, 0.5);
    const chord = [146.83, 220, 293.66, 369.99, 440, 587.33];
    [[0, 0.22], [0.32, 0.22], [0.64, 2.4]].forEach(([dt, len]) => {
      const at = t + dt;
      for (const f of chord) for (const det of [-9, 0, 9]) {
        const o = osc(ctx, "sawtooth", f, at, len + 0.4); o.detune.value = det;
        const lp = filt(ctx, "lowpass", 400, 1.2); lp.frequency.setValueAtTime(400, at); lp.frequency.exponentialRampToValueAtTime(3000, at + 0.06); lp.frequency.exponentialRampToValueAtTime(1300, at + 0.4);
        const g = gainN(ctx); env(g, at, 0.016, 0.03, 0.35, Math.max(0, len - 0.2)); chain(o, lp, g, out);
      }
      SFX.boom(A, at, dt < 0.6 ? 0.35 : 0.6);
    });
  },
};
