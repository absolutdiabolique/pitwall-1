// The whole field's engines, synthesized sample by sample on the audio thread (an AudioWorklet).
//
// Every car on track gets a voice (up to 32). Each voice is a small physical model of a 1.6 l turbo V6 hybrid:
//
//   crankshaft ─┬─ 6 cylinders, firing every 120° (1-4-2-5-3-6, alternating banks). Each firing is an exhaust
//               │  blowdown pulse looked up by crank angle, sharper and bigger with load, with cycle-to-cycle
//               │  combustion variation (rougher at part throttle), ignition cuts on upshifts and the pit limiter,
//               │  fuel cut on the overrun, and afterfire pops in the tailpipe after a lift or a downshift blip.
//               ├─ two bank manifolds (feedback waveguides, closed-valve end) → turbine (smooths pulses more as
//               │  it spools) with a wastegate bypass → tailpipe (open-end waveguide) → radiation (d/dt) → a soft,
//               │  asymmetric clip for the nonlinear crackle of a very loud exhaust. The speed of sound in the pipes
//               │  follows exhaust temperature, so the resonances slide as the engine heats under load.
//               └─ induction: suction pulses into an airbox Helmholtz resonance plus turbulent intake roar.
//   turbo       shaft with inertia (MGU-H keeps it spinning off throttle): compressor whine, surge flutter on lifts.
//   MGU-K       electric motor geared to the crank: pole-pass whine and the inverter's PWM sidebands; harvesting
//               growls with more torque ripple than deploying.
//   gearbox     straight-cut gear mesh whine per gear (different tooth counts) and the crown wheel at wheel speed.
//   tyres       rolling roar, stick-slip squeal (three resonant modes with drifting pitch), kerb rumble at the
//               ridge-passing rate, grass swish, gravel clicks; wind noise rising with speed squared.
//
// Then each voice is propagated through air to the listener: a 2 s delay line read at distance / 343 m/s, so
// Doppler is real (not faked by retuning), a ground-reflection tap (the comb "phasing" of a fly-by), interaural
// time and level differences, head shadow, distance roll-off and air absorption. Distant cars get more reverb.
//
// The main thread (fleet.js) posts every car's state ~30 times a second; between posts the worklet integrates the
// distance with the radial velocity so the pitch bend is smooth. Voices far away are skipped; voices beyond the
// nearest few run a "lite" model (exhaust only), crossfaded so nothing pops when a car changes detail level.
//
// Self-contained on purpose (no imports): every browser can load it with audioWorklet.addModule().
// Field layout must match FIELDS in fleet.js.

const SR = sampleRate, ISR = 1 / SR;
const STRIDE = 19;
const RPM = 0, THR = 1, GEAR = 2, V = 3, ERS = 4, SLIDE = 5, SURF = 6, LIM = 7, BRK = 8,
  DIST = 9, HH = 10, PAN = 11, FRONT = 12, VR = 13, DETAIL = 14, PRIO = 15, SEED = 16, SLOT = 17, STILL = 18;
const MAX_SLOTS = 32;
const C_AIR = 343, MAX_D = 640;                 // metres: further than this is silent anyway
const DLEN = 1 << Math.ceil(Math.log2(SR * (MAX_D / C_AIR) + 256)), DMASK = DLEN - 1;
const WG = 1024, WMASK = WG - 1;                // pipe waveguides
const ITD = 0.00066 * SR;                       // max interaural delay, samples
const REF = 12;                                 // metres at which a car plays at unit gain

// ------------------------------------------------------------------ tables
const SIN_N = 4096, SIN = new Float32Array(SIN_N + 1);
for (let i = 0; i <= SIN_N; i++) SIN[i] = Math.sin((i / SIN_N) * Math.PI * 2);
const sinC = (ph) => { const x = ph * SIN_N, i = x | 0; return SIN[i] + (SIN[i + 1] - SIN[i]) * (x - i); };   // ph in [0,1)

// Exhaust blowdown pulse vs crank degrees after the exhaust valve opens, at 0.25°: a sharp one (full load) and a
// soft one (light load). A small negative dip at overlap is the scavenging pull from the other cylinders.
const PW = 240, PN = PW * 4 + 2;
function pulse(rise, tau) {
  const t = new Float32Array(PN);
  for (let i = 0; i < PN; i++) {
    const a = i / 4;
    let s = a < rise ? 0.5 - 0.5 * Math.cos((Math.PI * a) / rise) : Math.exp(-(a - rise) / tau);
    s -= 0.12 * Math.exp(-((a - 205) ** 2) / 300);
    const taper = a > PW - 50 ? 0.5 + 0.5 * Math.cos((Math.PI * Math.min(50, a - (PW - 50))) / 50) : 1;
    t[i] = s * taper;
  }
  return t;
}
const EX_HARD = pulse(9, 34), EX_SOFT = pulse(30, 62);
// Intake: suction while the intake valve is open (200°), with a little ripple from valve bounce.
const IW = 200, IN_T = new Float32Array(IW * 4 + 2);
for (let i = 0; i < IN_T.length; i++) { const a = Math.min(IW, i / 4); IN_T[i] = -Math.sin((Math.PI * a) / IW) * (1 + 0.15 * Math.sin(a * 0.31)); }

// Stem levels (tools_web/engine_render.mjs can override them to listen to one part alone).
const MIX = Object.assign({ ex: 1, in: 1, mech: 1, turbo: 1, ers: 1, gear: 1, tyre: 1 }, globalThis.__engineMix || {});

const TEETH = [13, 15, 17, 19, 21, 23, 25, 27];   // input pinion per gear: each gear whines at its own pitch

// ------------------------------------------------------------------ small DSP pieces
/** TPT state-variable filter; set() per block, bp()/lp() per sample. */
class SVF {
  constructor() { this.ic1 = 0; this.ic2 = 0; this.a1 = 0; this.a2 = 0; this.a3 = 0; this.k = 1; this.lpOut = 0; }
  set(fc, q) {
    const g = Math.tan(Math.PI * Math.min(0.45 * SR, Math.max(10, fc)) * ISR), k = (this.k = 1 / q);
    this.a1 = 1 / (1 + g * (g + k)); this.a2 = g * this.a1; this.a3 = g * this.a2;
  }
  bp(x) {
    const v3 = x - this.ic2, v1 = this.a1 * this.ic1 + this.a2 * v3, v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1; this.ic2 = 2 * v2 - this.ic2; this.lpOut = v2;
    return v1;
  }
  /** Band-pass with unit gain at the centre (bp() peaks at Q). */
  bpn(x) { return this.bp(x) * this.k; }
}
const onePole = (fc) => 1 - Math.exp(-2 * Math.PI * Math.min(fc, 0.45 * SR) * ISR);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// ------------------------------------------------------------------ one car
class Voice {
  constructor() {
    this.used = false; this.vg = 0; this.buf = null;
    this.p = new Float32Array(STRIDE); this.pt = 0;   // last posted params and when they arrived
    this.b0 = new Float32Array(WG); this.b1 = new Float32Array(WG); this.tl = new Float32Array(WG);
    this.svIn = new SVF(); this.svInd = new SVF(); this.svRoll = new SVF(); this.svWind = new SVF(); this.svSurge = new SVF();
    this.sq = [new SVF(), new SVF(), new SVF()]; this.svGrav = new SVF();
    this.off = new Float32Array(6); this.aPrev = new Float32Array(6); this.amp = new Float32Array(6);
  }

  reset(seed) {
    let s = (seed * 2654435761) >>> 0 || 1;
    const r = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
    this.rng = (s ^ 0x9e3779b9) >>> 0 || 7;
    // this car's build: cylinder timing scatter, pipe lengths, firing roughness, tyre and gearbox tolerances
    for (let k = 0; k < 6; k++) { this.off[k] = (k * 120 + (r() - 0.5) * 3 + 720) % 720; this.aPrev[k] = 720; this.amp[k] = 0.5; }
    this.lb0 = 0.52 + r() * 0.12; this.lb1 = 0.52 + r() * 0.12; this.lt = 0.85 + r() * 0.25;
    this.rough = 0.06 + r() * 0.05; this.sqBase = 0.92 + r() * 0.16; this.teeth = 0.95 + r() * 0.1; this.cyl = r() * 0.06;
    if (!this.buf) this.buf = new Float32Array(DLEN);
    this.buf.fill(0); this.b0.fill(0); this.b1.fill(0); this.tl.fill(0); this.w = 0; this.fastRpm = 0;
    this.th = r() * 720; this.rpm = this.rpm1 = this.p[RPM] || 4200; this.load = 0.3; this.heat = 0.4; this.spool = 0.4;
    this.lp0 = this.lp1 = this.lpt = this.t1 = this.t2 = this.yPrev = 0;
    this.cut = 0; this.popP = 0; this.popE = 0; this.popLp = 0; this.mechE = 0; this.surge = 0; this.prevThr = 0; this.limPh = 0;
    this.phT = 0; this.phE = 0; this.phC = 0; this.phG = 0; this.phF = 0; this.phK = 0; this.kerbLp = 0; this.ssPh = 0;
    this.sqDrift = 0; this.slide = 0; this.fd = 0; this.wgf = 0; this.kerb = 0; this.grass = 0; this.grav = 0;
    this.d = this.p[DIST]; this.dg = Math.sqrt(this.d * this.d + 4 * this.p[HH]); this.pan = this.p[PAN]; this.front = this.p[FRONT];
    this.eL = this.eR = 0; this.vg = 0; this.snapping = false; this.stale = false; this.used = true;
  }

  rand() { let s = this.rng; s ^= s << 13; s ^= s >>> 17; s ^= s << 5; this.rng = s; return (s >>> 0) / 4294967296; }

  /** Render n samples, adding into L, R (dry) and W (reverb send). t = audio clock at the block start. */
  render(L, R, W, n, t) {
    const p = this.p;
    // -------- block-rate state
    const want = p[DETAIL] > 0 ? p[PRIO] : 0;
    const vgTarget = this.snapping ? 0 : want;
    if (this.vg < 1e-4 && vgTarget === 0 && !this.snapping) {   // silent: just keep up with where the car is
      this.vg = 0; this.rpm = this.rpm1 = p[RPM]; this.d = Math.max(0.5, Math.min(MAX_D, p[DIST]));
      this.dg = Math.sqrt(this.d * this.d + 4 * p[HH]); this.pan = p[PAN]; this.stale = true;
      return;
    }
    if (this.stale) { this.buf.fill(0); this.stale = false; }   // don't replay what it sounded like minutes ago
    const kVg = this.snapping ? 1 - Math.exp(-1 / (0.004 * SR)) : 1 - Math.exp(-1 / (0.05 * SR));

    const thr = clamp01(p[THR]), v = p[V], gear = p[GEAR] | 0, lim = p[LIM] > 0, still = p[STILL] > 0;
    const dt = n * ISR;
    this.fd += ((p[DETAIL] >= 2 ? 1 : 0) - this.fd) * Math.min(1, dt / 0.3);
    const fd = this.fd;
    const lifted = this.prevThr - thr > 0.35;
    if (lifted && this.rpm > 7500) { this.popP = Math.min(0.55, this.popP + 0.45); if (this.spool > 0.55) this.surge = 1; }
    this.prevThr += (thr - this.prevThr) * Math.min(1, dt / 0.04);
    this.popP *= Math.exp(-dt / 1.1);
    const L0 = this.load;
    this.heat += (0.35 + 0.65 * L0 - this.heat) * Math.min(1, dt / 1.6);
    const spT = clamp01(0.42 + 0.58 * thr * clamp01((this.rpm - 5000) / 6000));
    this.spool += (spT - this.spool) * Math.min(1, dt / (spT > this.spool ? 0.35 : 0.9));
    this.wgf += (clamp01((this.rpm - 10200) / 1800) * thr * 0.55 - this.wgf) * Math.min(1, dt / 0.1);
    this.slide += ((p[SLIDE] > 0 ? 1 : 0) - this.slide) * Math.min(1, dt / (p[SLIDE] > 0 ? 0.03 : 0.12));
    const surf = p[SURF];
    this.kerb += ((surf === 1 ? clamp01(v / 35) : 0) - this.kerb) * Math.min(1, dt / 0.03);
    this.grass += ((surf === 2 ? clamp01(v / 30) : 0) - this.grass) * Math.min(1, dt / 0.05);
    this.grav += ((surf === 3 ? clamp01(v / 25) : 0) - this.grav) * Math.min(1, dt / 0.05);

    // pipes: speed of sound in the exhaust follows its temperature (~350 → ~780 m/s)
    const cEx = 350 + 430 * this.heat;
    const D0 = Math.min(WG - 4, (2 * this.lb0 / cEx) * SR), D1 = Math.min(WG - 4, (2 * this.lb1 / cEx) * SR);
    const Dt = Math.min(WG - 4, (2 * this.lt / cEx) * SR);
    const aWall = 0.42, aTurb = onePole(2200 + 2600 * (1 - this.spool));
    const sharp = clamp01(0.15 + 0.85 * L0);

    // filters set per block
    const rpmNow = this.rpm;
    this.svIn.set(170 + rpmNow * 0.018, 2.8); this.svInd.set(900 + rpmNow * 0.09, 0.9);
    let svRoll = null, svWind = null;
    if (fd > 0.001) {
      this.svRoll.set(520 + v * 7, 0.75); this.svWind.set(320 + v * 9, 0.55); this.svSurge.set(1350 + 400 * this.spool, 3.5);
      const sdr = (this.sqDrift += (this.rand() - 0.5) * 0.06 - this.sqDrift * 0.05);
      const lock = p[BRK] > 0.55 ? 0.72 : 1, f0 = 1080 * this.sqBase * lock * (1 + 0.05 * sdr);
      this.sq[0].set(f0, 22); this.sq[1].set(f0 * 1.58, 26); this.sq[2].set(f0 * 2.41, 30);
      this.svGrav.set(2600, 1.2);
      svRoll = this.svRoll; svWind = this.svWind;
    }

    // levels
    const vv = v / 80;
    const turboA = fd * (0.0035 + 0.022 * this.spool * this.spool * (0.35 + 0.65 * thr));
    const kw = p[ERS], ersA = fd * Math.min(1, Math.abs(kw) / 120) * 0.04, harv = kw < 0 ? 1 : 0;
    const gearA = fd * (0.0025 + 0.009 * L0) * (still ? 0.2 : 1);
    const rollA = fd * 0.05 * vv * vv, windA = fd * 0.03 * vv * vv;
    const sqA = fd * 2.2 * this.slide * clamp01(v / 12);
    const kerbA = fd * 0.045 * this.kerb, grassA = fd * 0.16 * this.grass, gravA = fd * 0.3 * this.grav;
    const fE = (rpmNow / 60) * 3.2 * 4, fC = 6200 + 300 * Math.sin(t * 0.7 + this.cyl * 50);
    const fG = (rpmNow / 60) * TEETH[Math.max(0, Math.min(7, gear))] * this.teeth, fF = (v / (2 * Math.PI * 0.33)) * 40;
    const fT = 900 + 3400 * this.spool, fK = v / 0.55;

    // -------- propagation targets: integrate radial velocity, pulled toward the posted distance
    const age = Math.max(0, Math.min(0.15, t - this.pt));
    // The delay is the distance when the sound left the car, not where it is now: a source closing at v is heard
    // c / (c - v) higher (the real moving-source Doppler), not just 1 + v / c.
    const vr = Math.max(-200, Math.min(200, p[VR]));
    const dTarget = Math.max(0.5, (p[DIST] + vr * age) * C_AIR / (C_AIR + vr));
    let dVel = vr * C_AIR / (C_AIR + vr) + (dTarget - this.d) * 6;
    if (dVel > 200) dVel = 200; else if (dVel < -200) dVel = -200;
    const dStart = this.d, dEnd = Math.max(0.5, Math.min(MAX_D, this.d + dVel * dt));
    const dgStart = this.dg, dgEnd = Math.sqrt(dEnd * dEnd + 4 * p[HH]);
    const panStart = this.pan, panEnd = this.pan + (p[PAN] - this.pan) * Math.min(1, dt / 0.03);
    this.front += (p[FRONT] - this.front) * Math.min(1, dt / 0.05);
    const dm = 0.5 * (dStart + dEnd), pm = 0.5 * (panStart + panEnd);
    const gDist = Math.min(2.6, REF / (REF + 0.8 * (Math.max(1, dm) - REF)));
    const back = this.front < 0 ? -this.front : 0;
    const fAir = (600 + 18000 / (1 + dm / 90)) * (1 - 0.35 * back);
    const aL = onePole(fAir * (pm > 0 ? 1 - 0.6 * pm : 1)), aR = onePole(fAir * (pm < 0 ? 1 + 0.6 * pm : 1));
    const gGround = 0.5 * dm / Math.max(dm, 0.5 * (dgStart + dgEnd));
    const onb = clamp01((7 - dm) / 5);   // how "onboard" the listener is: intake and gearbox up, exhaust behind you
    const exW = 1 - 0.45 * onb, inW = 0.22 + 0.78 * onb, mechW = fd * (0.1 + 0.9 * onb) * 0.03;
    const gearW = 0.25 + 0.75 * onb, windW = 0.15 + 0.85 * onb;
    const pa = (0.78 * pm + 1) * 0.125, gPL = sinC(pa + 0.25), gPR = sinC(pa);   // equal-power pan: cos/sin of 0..π/2
    const wetA = 0.35 * Math.sqrt(gDist) * (0.4 + 0.6 * clamp01(dm / 300));

    // -------- per-sample loop (locals for speed)
    const buf = this.buf, b0 = this.b0, b1 = this.b1, tl = this.tl, off = this.off, aPrev = this.aPrev, amp = this.amp;
    let th = this.th, rpm = this.rpm, rpm1 = this.rpm1, load = this.load, w = this.w;
    let lp0 = this.lp0, lp1 = this.lp1, lpt = this.lpt, t1 = this.t1, t2 = this.t2, yPrev = this.yPrev;
    let cut = this.cut, popE = this.popE, popLp = this.popLp, mechE = this.mechE, surge = this.surge, vg = this.vg, eL = this.eL, eR = this.eR;
    let phT = this.phT, phE = this.phE, phC = this.phC, phG = this.phG, phF = this.phF, phK = this.phK, kerbLp = this.kerbLp, ssPh = this.ssPh;
    let limPh = this.limPh;
    const rpmT = p[RPM], kR = this.fastRpm > 0 ? 0.004 : 0.0009 * (48000 / SR), kLoad = 1 - Math.exp(-1 / (0.03 * SR));
    if (this.fastRpm > 0) this.fastRpm -= n;
    const loadT = still ? thr * 0.5 : thr;
    const fuelCut = thr < 0.08 && rpm > 5600 && !still;
    const ampI = 0.25 + 0.75 * thr, inducA = 0.12 * thr * (rpm / 12000) * (rpm / 12000);
    const radG = 0.9 * (SR / 48000), drive = 1.2 + 1.6 * L0;
    const invN = 1 / n;
    let s = this.rng;

    for (let i = 0; i < n; i++) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      const nz = s * 4.656612873077393e-10;   // white noise, -1..1

      rpm1 += (rpmT - rpm1) * kR; rpm += (rpm1 - rpm) * kR;
      load += (loadT - load) * kLoad;
      th += rpm * 6 * ISR; if (th >= 720) th -= 720;
      if (lim) { limPh += 13 * ISR; if (limPh >= 1) limPh -= 1; }

      // ---- cylinders
      let x0 = 0, x1 = 0, xi = 0;
      for (let k = 0; k < 6; k++) {
        let a = th - off[k]; if (a < 0) a += 720;
        if (a < aPrev[k]) {   // exhaust valve opens: this cycle's combustion
          s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
          const u1 = (s >>> 0) / 4294967296;
          s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
          const u2 = (s >>> 0) / 4294967296;
          const g = (u1 + u2 - 1) * 2.45;   // ~unit variance
          let A;
          if (cut > 0 || (lim && limPh < 0.45)) A = 0.04;
          else if (fuelCut) {
            A = 0.07;
            if (u2 < this.popP * 0.05) popE += 0.25 + u1 * 0.6;   // unburnt fuel lights in the hot tailpipe
          } else A = (0.2 + 0.8 * load) * (1 + (this.rough + 0.25 * (1 - load)) * g) * (1 + (k === 3 ? this.cyl : 0));
          amp[k] = A; mechE = 1;
        }
        aPrev[k] = a;
        if (a < PW) {
          const xx = a * 4, j = xx | 0, f = xx - j;
          const h = EX_HARD[j] + (EX_HARD[j + 1] - EX_HARD[j]) * f, sft = EX_SOFT[j] + (EX_SOFT[j + 1] - EX_SOFT[j]) * f;
          const pv = (h * sharp + sft * (1 - sharp)) * amp[k];
          if (k & 1) x1 += pv; else x0 += pv;
        }
        let ai = a - 220; if (ai < 0) ai += 720;
        if (ai < IW) xi += IN_T[(ai * 4) | 0];
      }
      if (cut > 0) cut--;

      // ---- exhaust: banks → turbine (+ wastegate) → tailpipe → radiation
      let r = w - D0, ri = Math.floor(r), rf = r - ri;
      let y = b0[ri & WMASK] + (b0[(ri + 1) & WMASK] - b0[ri & WMASK]) * rf;
      lp0 += aWall * (y - lp0); const y0 = x0 + 0.45 * lp0; b0[w & WMASK] = y0;
      r = w - D1; ri = Math.floor(r); rf = r - ri;
      y = b1[ri & WMASK] + (b1[(ri + 1) & WMASK] - b1[ri & WMASK]) * rf;
      lp1 += aWall * (y - lp1); const y1 = x1 + 0.45 * lp1; b1[w & WMASK] = y1;
      const man = y0 + y1;
      t1 += aTurb * (man - t1); t2 += aTurb * (t1 - t2);
      let pop = 0;
      if (popE > 1e-4) { popLp += 0.35 * (popE * nz - popLp); pop = popLp; popE *= 0.9965; }
      const tin = t2 * (1 - this.wgf) + man * this.wgf * 0.6 + pop;
      r = w - Dt; ri = Math.floor(r); rf = r - ri;
      y = tl[ri & WMASK] + (tl[(ri + 1) & WMASK] - tl[ri & WMASK]) * rf;
      lpt += 0.5 * (y - lpt); const yt = tin - 0.62 * lpt; tl[w & WMASK] = yt;
      let ex = (yt - yPrev) * radG * drive; yPrev = yt;
      ex = ex > 0 ? ex / (1 + ex) : ex / (1 - 0.75 * ex);
      ex *= 2.6 / (drive * 0.55);

      // ---- induction
      let inl = this.svIn.bp(xi * ampI) * 0.9 + this.svInd.bp(nz * inducA);

      let src = ex * exW * MIX.ex + inl * inW * 0.35 * MIX.in;

      // ---- the detailed layer (nearest cars)
      if (fd > 0.001) {
        // valvetrain / injector ticks at each firing
        mechE *= 0.993; const mech = nz * mechE * mechW;
        // turbo: compressor whine + surge flutter after a lift
        phT += fT * ISR; if (phT >= 1) phT -= 1;
        let tb = turboA * (sinC(phT) + 0.35 * sinC((phT * 2.07) % 1));
        if (surge > 1e-3) { surge *= 0.99985; ssPh += 21 * ISR; if (ssPh >= 1) ssPh -= 1; tb += this.svSurge.bpn(nz) * surge * 0.12 * (0.5 + 0.5 * sinC(ssPh)); }
        // MGU-K: pole-pass whine, torque ripple, inverter PWM sidebands
        let er = 0;
        if (ersA > 1e-5) {
          phE += fE * ISR; phE -= phE | 0; phC += fC * ISR; phC -= phC | 0;
          const e1 = sinC(phE);
          er = ersA * (0.55 * e1 + 0.22 * sinC((phE * 2) % 1) + (0.08 + 0.3 * harv) * sinC((phE * 6) % 1) + 0.35 * sinC(phC) * e1
            + harv * 0.25 * sinC((phE * 0.5) % 1));
        }
        // gearbox: straight-cut gear mesh and the crown wheel
        phG += fG * ISR; phG -= phG | 0; phF += fF * ISR; phF -= phF | 0;
        const gw = gearA * gearW * (sinC(phG) + 0.5 * sinC(phF) + 0.3 * sinC((phG * 2) % 1));
        // tyres and air
        let ty = svRoll.bp(nz) * rollA + svWind.bp(nz * 0.7) * windA * windW;
        if (sqA > 1e-4) {
          const ss = 0.55 + 0.45 * sinC(phK % 1);   // stick-slip chatter
          ty += (this.sq[0].bpn(nz) + 0.6 * this.sq[1].bpn(nz) + 0.3 * this.sq[2].bpn(nz)) * sqA * ss;
        }
        if (kerbA > 1e-4 || sqA > 1e-4) { phK += (kerbA > 1e-4 ? fK : 38) * ISR; if (phK >= 1) phK -= 1; }
        if (kerbA > 1e-4) { kerbLp += 0.08 * ((phK < 0.5 ? 1 : -1) - kerbLp); ty += kerbLp * kerbA; }
        if (grassA > 1e-4) ty += svWind.lpOut * grassA * 3;
        if (gravA > 1e-4 && nz > 1 - 0.05 * this.grav) ty += this.svGrav.bp(nz * 8) * gravA;
        src += fd * (tb * MIX.turbo + er * MIX.ers + gw * MIX.gear + ty * MIX.tyre) + mech * MIX.mech;
      }

      // ---- through the air to the listener
      buf[w & DMASK] = src;
      const u = i * invN, d = dStart + (dEnd - dStart) * u, dg = dgStart + (dgEnd - dgStart) * u, pan = panStart + (panEnd - panStart) * u;
      const base = d * (SR / C_AIR), bg = dg * (SR / C_AIR);
      const dl = base + (pan > 0 ? pan * ITD : 0), dr = base + (pan < 0 ? -pan * ITD : 0);
      r = w - dl; ri = Math.floor(r); rf = r - ri;
      let sl = buf[ri & DMASK] + (buf[(ri + 1) & DMASK] - buf[ri & DMASK]) * rf;
      r = w - dr; ri = Math.floor(r); rf = r - ri;
      let sr = buf[ri & DMASK] + (buf[(ri + 1) & DMASK] - buf[ri & DMASK]) * rf;
      r = w - bg; ri = Math.floor(r); rf = r - ri;
      const gr = (buf[ri & DMASK] + (buf[(ri + 1) & DMASK] - buf[ri & DMASK]) * rf) * gGround;
      sl += gr; sr += gr;
      eL += aL * (sl - eL); eR += aR * (sr - eR);
      vg += (vgTarget - vg) * kVg;
      const ga = vg * gDist, gl = gPL * ga, grr = gPR * ga;
      L[i] += eL * gl; R[i] += eR * grr; W[i] += (eL * gl + eR * grr) * wetA;
      w++;
    }

    this.rng = s; this.th = th; this.rpm = rpm; this.rpm1 = rpm1; this.load = load; this.w = w & DMASK;
    this.lp0 = lp0; this.lp1 = lp1; this.lpt = lpt; this.t1 = t1; this.t2 = t2; this.yPrev = yPrev;
    this.cut = cut; this.popE = popE; this.popLp = popLp; this.mechE = mechE; this.surge = surge; this.vg = vg; this.eL = eL; this.eR = eR;
    this.phT = phT; this.phE = phE; this.phC = phC; this.phG = phG; this.phF = phF; this.phK = phK; this.kerbLp = kerbLp; this.ssPh = ssPh;
    this.limPh = limPh;
    this.d = dEnd; this.dg = dgEnd; this.pan = panEnd;
    if (this.snapping && vg < 1e-3) {   // faded out for a camera cut: jump to the new place, fade back in
      this.d = Math.max(0.5, Math.min(MAX_D, p[DIST])); this.dg = Math.sqrt(this.d * this.d + 4 * p[HH]); this.pan = p[PAN];
      this.snapping = false;
    }
  }

  shift(dir) {
    if (dir > 0) { this.cut = Math.round(0.028 * SR); this.fastRpm = Math.round(0.06 * SR); this.mechE = 1.5; }
    else { this.fastRpm = Math.round(0.05 * SR); this.popP = Math.min(0.6, this.popP + 0.35); }
  }
}

// ------------------------------------------------------------------ the processor
class FieldEngines extends AudioWorkletProcessor {
  constructor() {
    super();
    this.voices = Array.from({ length: MAX_SLOTS }, () => new Voice());
    this.port.onmessage = (e) => this.msg(e.data);
    this.scratch = new Float32Array(128);
    this.blocks = 0;
  }

  msg(m) {
    if (m.t === "mute") { for (const vc of this.voices) vc.p[DETAIL] = 0; return; }
    if (m.t !== "f") return;
    const a = m.a, now = currentTime;
    for (let i = 0; i < m.n; i++) {
      const o = i * STRIDE, slot = a[o + SLOT] | 0;
      if (slot < 0 || slot >= MAX_SLOTS) continue;
      const vc = this.voices[slot];
      const fresh = !vc.used || vc.p[SEED] !== a[o + SEED];
      vc.p.set(a.subarray(o, o + STRIDE)); vc.pt = now;
      if (fresh) vc.reset(a[o + SEED]);
    }
    if (m.free) for (const slot of m.free) { const vc = this.voices[slot]; if (vc) { vc.p[DETAIL] = 0; } }
    if (m.ev) for (const [slot, dir] of m.ev) { const vc = this.voices[slot]; if (vc && vc.used) vc.shift(dir); }
    if (m.snap) for (const vc of this.voices) if (vc.used && vc.vg > 0) vc.snapping = true;
  }

  process(inputs, outputs) {
    const dry = outputs[0], wet = outputs[1];
    const L = dry[0], R = dry[1] || dry[0], n = L.length;
    let W = wet && wet[0];
    if (!W) { if (this.scratch.length < n) this.scratch = new Float32Array(n); W = this.scratch; }
    const t = currentTime;
    for (const vc of this.voices) if (vc.used) vc.render(L, R, W, n, t);
    if (wet && wet[1]) wet[1].set(W);
    return true;
  }
}

registerProcessor("field-engines", FieldEngines);
