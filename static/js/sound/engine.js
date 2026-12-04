// One car's sound, heard from the camera: the turbo V6 (gears, throttle, upshift cuts, overrun pops, the pit-lane
// limiter), the turbo whistle, the hybrid battery's motor (a whine that climbs with speed while it deploys, a lower
// drone while it harvests), tyre squeal and surface rumble. A few of these voices are shared out to the cars nearest
// the camera (index.js); each is placed in 3D, so cars pan, fade with distance and Doppler as they pass.
import { gearbox, doppler, RPM_IDLE } from "./model.js";
import { gainN, filt } from "./synth.js";

const clamp01 = (x) => Math.max(0, Math.min(1, x));

export class EngineVoice {
  constructor(A, hrtf) {
    const ctx = A.ctx, sh = A.sh, t = ctx.currentTime;
    this.A = A; this.id = null; this.freeAt = 0; this.seed = Math.random() * 10;
    const mk = (type, f) => {
      const o = ctx.createOscillator();
      if (type === "engine") o.setPeriodicWave(sh.engineWave); else o.type = type;
      o.frequency.value = f; o.start(t); return o;
    };
    // the engine: two slightly detuned copies of one V6 cycle, driven into soft clipping, then the exhaust filter
    this.o1 = mk("engine", 40); this.o2 = mk("engine", 40); this.o2.detune.value = 8;
    this.pre = gainN(ctx, 0.8);
    this.shaper = ctx.createWaveShaper(); this.shaper.curve = sh.drive; this.shaper.oversample = "2x";
    this.hp = filt(ctx, "highpass", 40, 0.7);
    this.lp = filt(ctx, "lowpass", 2000, 0.9);
    this.body = gainN(ctx, 0.5);
    this.lim = gainN(ctx, 1);                                   // pit-lane limiter: a 13 Hz stutter
    this.limLfo = mk("square", 13); this.limDepth = gainN(ctx, 0);
    this.limLfo.connect(this.limDepth); this.limDepth.connect(this.lim.gain);
    // turbo whistle, battery motor (deploy whine / harvest drone)
    this.turbo = mk("sine", 2500); this.turboG = gainN(ctx, 0);
    this.ers = mk("triangle", 800); this.ersG = gainN(ctx, 0);
    this.regen = mk("sawtooth", 300); this.regenF = filt(ctx, "bandpass", 900, 3); this.regenG = gainN(ctx, 0);
    // tyres, surfaces and intake hiss, all from one looped noise source
    this.noise = ctx.createBufferSource(); this.noise.buffer = sh.noise; this.noise.loop = true; this.noise.start(t, Math.random() * 2.5);
    this.sqF = filt(ctx, "bandpass", 1900, 7); this.sqG = gainN(ctx, 0);
    this.ruF = filt(ctx, "lowpass", 160, 0.9); this.ruG = gainN(ctx, 0);
    this.hiF = filt(ctx, "bandpass", 3800, 0.9); this.hiG = gainN(ctx, 0);
    this.pops = gainN(ctx, 1);
    this.vol = gainN(ctx, 0);
    const p = this.pan = ctx.createPanner();
    p.panningModel = hrtf ? "HRTF" : "equalpower"; p.distanceModel = "inverse";
    p.refDistance = 15; p.rolloffFactor = 0.5; p.maxDistance = 4000;   // onboard only 2-4x louder than a TV shot

    this.o1.connect(this.pre); this.o2.connect(this.pre);
    this.pre.connect(this.shaper); this.shaper.connect(this.hp); this.hp.connect(this.lp); this.lp.connect(this.body);
    this.body.connect(this.lim); this.lim.connect(this.vol);
    this.turbo.connect(this.turboG); this.turboG.connect(this.vol);
    this.ers.connect(this.ersG); this.ersG.connect(this.vol);
    this.regen.connect(this.regenF); this.regenF.connect(this.regenG); this.regenG.connect(this.vol);
    this.noise.connect(this.sqF); this.sqF.connect(this.sqG); this.sqG.connect(this.vol);
    this.noise.connect(this.ruF); this.ruF.connect(this.ruG); this.ruG.connect(this.vol);
    this.noise.connect(this.hiF); this.hiF.connect(this.hiG); this.hiG.connect(this.vol);
    this.pops.connect(this.vol);
    this.vol.connect(p); p.connect(A.buses.engines);
  }

  /** Start voicing car `id`. */
  assign(id, t) {
    this.id = id; this.fresh = true; this.d = null; this.vr = 0; this.g = 0; this.thr = 0.5; this.spool = 0; this.pv = null; this.popAt = 0;
    this.vol.gain.cancelScheduledValues(t);
    this.vol.gain.setTargetAtTime(1, t + 0.02, 0.08);
  }
  /** Fade out; free again shortly after. */
  release(t) {
    this.id = null; this.freeAt = t + 0.15;
    this.vol.gain.cancelScheduledValues(t);
    this.vol.gain.setTargetAtTime(0, t, 0.04);
  }

  /** Follow car c (interpolated, sim coords) heard from listener L (three coords) at audio time t. */
  update(c, L, dt, t, onScreen) {
    const x = c.x, y = 0.55, z = -c.y;
    const d = Math.hypot(x - L.x, y - L.y, z - L.z);
    if (this.d != null && !L.cut && dt > 0) {   // Doppler from how fast the gap to the camera is changing
      const vr = Math.max(-140, Math.min(140, (d - this.d) / dt));
      this.vr += (vr - this.vr) * Math.min(1, dt * 7);
    } else this.vr = 0;
    this.d = d;
    const dop = doppler(this.vr);

    // throttle: the car's own (sent 5x/s); a bot that doesn't send one gets one from how it's accelerating
    let thr = c.thr;
    if (typeof thr !== "number") {
      const a = this.pv != null && dt > 0 ? (c.v - this.pv) / dt : 0;
      thr = a > 0.4 ? 1 : a < -3 ? 0 : 0.45;
    }
    this.pv = c.v;
    thr = clamp01(thr);
    const lifted = this.thr > 0.55 && thr < 0.2;
    this.thr += (thr - this.thr) * Math.min(1, dt * 14);
    const T = this.thr;

    const boxed = c.st === "boxed", pit = boxed || c.inPit || c.st === "pit_in" || c.st === "pit_out";
    const { gear, rpm: r0 } = gearbox(c.v, this.g);
    const upshift = gear > this.g; this.g = gear;
    const still = !boxed && (c.v || 0) < 2;   // on the grid / stopped: revving in neutral, not pulling
    const rpm = boxed ? RPM_IDLE * (1 + 0.03 * Math.sin(t * 2.7 + this.seed))
      : still ? RPM_IDLE + T * 4300 + 250 * Math.sin(t * 4.3 + this.seed) : r0;
    const fc = (rpm / 120) * dop;   // engine cycle: the six firings sit at 6x this
    const k = this.fresh ? 0.001 : 0.025;
    this.o1.frequency.setTargetAtTime(fc, t, k); this.o2.frequency.setTargetAtTime(fc, t, k);
    this.pre.gain.setTargetAtTime(0.4 + T * 1.4, t, 0.04);
    this.lp.frequency.setTargetAtTime(Math.min(15000, (650 + T * 3900 + rpm * 0.2) * dop), t, 0.04);
    const level = boxed ? 0.2 : still ? 0.16 + T * 0.24 : 0.28 + T * 0.72;
    this.vol.gain.setTargetAtTime(onScreen ? 1 : 0.6, t, 0.25);   // the car on screen leads the mix
    if (upshift && T > 0.4 && !this.fresh) {   // ~35 ms ignition cut on each upshift
      const b = this.body.gain;
      b.cancelScheduledValues(t); b.setValueAtTime(b.value, t);
      b.linearRampToValueAtTime(level * 0.25, t + 0.012); b.linearRampToValueAtTime(level, t + 0.05);
    } else this.body.gain.setTargetAtTime(level, t + 0.001, 0.05);
    this.limDepth.gain.setTargetAtTime(pit && !boxed && c.v > 10 ? 0.45 : 0, t, 0.05);

    // lifting off at high revs: unburnt fuel popping in the exhaust
    if (lifted && rpm > 8000 && t > this.popAt && !pit) this.overrun(t);

    // turbo spools up on the throttle and whistles with the revs
    this.spool += ((T > 0.65 ? 1 : 0) - this.spool) * Math.min(1, dt * (T > 0.65 ? 1.6 : 4));
    this.turbo.frequency.setTargetAtTime((1500 + rpm * 0.22) * dop, t, 0.05);
    this.turboG.gain.setTargetAtTime(0.004 + 0.02 * this.spool, t, 0.08);
    this.hiG.gain.setTargetAtTime(0.006 + 0.03 * this.spool * T, t, 0.08);

    // the battery's motor spins with the wheels: deploying sings, harvesting (braking) drones lower
    const kw = c.ers || 0, dep = c.deploying || kw > 5, harv = c.harvesting || kw < -5, sel = onScreen ? 1.6 : 1;
    this.ers.frequency.setTargetAtTime((240 + c.v * 27) * dop, t, 0.05);
    this.ersG.gain.setTargetAtTime(dep ? (0.012 + 0.06 * clamp01(kw / 120)) * sel : 0, t, 0.08);
    this.regen.frequency.setTargetAtTime((120 + c.v * 10) * dop, t, 0.05);
    this.regenF.frequency.setTargetAtTime((500 + c.v * 24) * dop, t, 0.05);
    this.regenG.gain.setTargetAtTime(harv ? (0.015 + 0.05 * clamp01(-kw / 120)) * sel : 0, t, 0.1);

    // tyres: squeal while sliding; rumble off the asphalt
    const slide = c.slide && c.v > 10 && !pit;
    this.sqF.frequency.setTargetAtTime(1700 + 450 * Math.sin(t * 9.3 + this.seed), t, 0.03);
    this.sqG.gain.setTargetAtTime(slide ? 0.2 : 0, t, slide ? 0.03 : 0.12);
    const surf = c.surf || c.surface;
    const ru = surf === "grass" || surf === "gravel" ? clamp01(c.v / 35) * 0.5 : surf === "kerb" ? clamp01(c.v / 40) * 0.3 : 0;
    this.ruF.frequency.setTargetAtTime(surf === "kerb" ? 80 + c.v * 2 : 220, t, 0.05);
    this.ruG.gain.setTargetAtTime(ru, t, 0.06);

    // where it is
    const P = this.pan;
    if (P.positionX) {
      if (this.fresh) { P.positionX.setValueAtTime(x, t); P.positionY.setValueAtTime(y, t); P.positionZ.setValueAtTime(z, t); }
      else { P.positionX.setTargetAtTime(x, t, 0.02); P.positionY.setTargetAtTime(y, t, 0.02); P.positionZ.setTargetAtTime(z, t, 0.02); }
    } else P.setPosition(x, y, z);
    this.fresh = false;
  }

  overrun(t) {
    const ctx = this.A.ctx, n = 3 + Math.floor(Math.random() * 5);
    for (let i = 0; i < n; i++) {
      const at = t + 0.03 + Math.random() * 0.5;
      const s = ctx.createBufferSource(); s.buffer = this.A.sh.noise;
      const f = filt(ctx, "bandpass", 220 + Math.random() * 700, 1.3), g = gainN(ctx, 0);
      s.connect(f); f.connect(g); g.connect(this.pops);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.4 + Math.random() * 0.7, at + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.04 + Math.random() * 0.06);
      s.start(at, Math.random() * 2.5); s.stop(at + 0.13);
    }
    this.popAt = t + 0.8;
  }
}
