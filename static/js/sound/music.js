// A generative score that follows the race (model.js musicLevel):
//   0 break: slow pads and a sparse celesta · 1 qualifying: a gentle pulse · 2 the build (grid, countdown, safety car):
//   timpani heartbeat and rolls · 3 racing: a driving string ostinato, bass and drums · 4 last laps: an octave up,
//   hats, snare and brass · 5 the flag: a brass resolve into D major, then calm.
// D minor, i-VI-III-VII (Dm Bb F C), one chord per bar. Notes are scheduled ~0.2 s ahead on the audio clock.
import { gainN, filt, osc, noiseSrc, env, chain } from "./synth.js";

const hz = (n) => 440 * Math.pow(2, (n - 69) / 12);
const PROG = [
  { root: 38, pad: [50, 53, 57, 62], arp: [62, 65, 69, 74] },   // Dm
  { root: 34, pad: [50, 53, 58, 62], arp: [58, 62, 65, 70] },   // Bb
  { root: 41, pad: [48, 53, 57, 60], arp: [60, 65, 69, 72] },   // F
  { root: 36, pad: [48, 52, 55, 60], arp: [60, 64, 67, 72] },   // C
];
const FINALE = [
  { root: 34, pad: [50, 53, 58, 62], arp: [58, 62, 65, 70] },   // Bb
  { root: 36, pad: [52, 55, 60, 64], arp: [60, 64, 67, 72] },   // C
  { root: 38, pad: [50, 54, 57, 62], arp: [62, 66, 69, 74] },   // D major
  { root: 38, pad: [50, 54, 57, 62], arp: [62, 66, 69, 74] },
];
const BPM = [76, 100, 112, 124, 130, 92];
const OST = [0, 1, 2, 3, 2, 1, 0, 1, 0, 1, 2, 3, 2, 1, 2, 3];   // ostinato: which chord tone on each 16th

export class Score {
  constructor(A) {
    this.A = A;
    this.out = gainN(A.ctx, 1); this.out.connect(A.buses.music);
    this.send = gainN(A.ctx, 0.35); this.send.connect(A.verb);
    this.level = 0; this.want = 0; this.step = 0; this.bar = 0; this.next = 0; this.fin = 0;
    this.iv = setInterval(() => this.tick(), 30);
  }
  setLevel(l) { this.want = l; }
  dispose() { clearInterval(this.iv); }

  tick() {
    const ctx = this.A.ctx;
    if (ctx.state !== "running") return;
    const ahead = ctx.currentTime + 0.2;
    if (this.next < ctx.currentTime) this.next = ctx.currentTime + 0.05;
    while (this.next < ahead) {
      if (this.step === 0) this.onBar();
      this.play(this.step, this.next);
      this.next += 60 / BPM[this.level] / 4;
      this.step = (this.step + 1) % 16;
    }
  }
  onBar() {
    this.bar++;
    if (this.want !== this.level) {
      if (this.want === 5) this.fin = 0;
      if (this.want === 3 && this.level === 2) this.impact(this.next);   // lights out into the race
      this.level = this.want;
    }
    if (this.level === 5) this.fin++;
  }
  chord() { return this.level === 5 ? FINALE[Math.min(this.fin, 4) - 1] || FINALE[3] : PROG[this.bar % 4]; }

  play(step, t) {
    const L = this.level, ch = this.chord(), spb = 60 / BPM[L] / 4, bar = spb * 16;
    if (step === 0) this.pad(ch.pad, t, bar * 1.04, L);
    if (L === 0 && step % 4 === 2 && Math.random() < 0.4) this.pluck(ch.arp[Math.floor(Math.random() * 4)] + 12, t);
    if (L === 1 && step % 2 === 0) this.pulse(ch.arp[OST[step]], t, spb * 1.6, 0.04);
    if (L === 2) {
      if (step % 4 === 0) this.timp(ch.root + 12, t, 0.22 + 0.04 * (this.bar % 4));
      if ((this.bar % 4 === 3) && step >= 8) this.timp(ch.root + 12, t, 0.06 + 0.03 * (step - 8));   // a roll into the next phrase
      if (step % 2 === 0) this.pulse(ch.arp[OST[step]], t, spb * 1.2, 0.04);
    }
    if (L === 3 || L === 4) {
      const up = L === 4 ? 12 : 0;
      this.pulse(ch.arp[OST[step]] + up, t, spb * 0.9, L === 4 ? 0.055 : 0.045);
      if (step % 2 === 0) this.bass(ch.root + (step % 8 === 6 ? 12 : 0), t, spb * 1.7);
      if (step === 0 || step === 8 || step === 11) this.kick(t, step === 11 ? 0.32 : 0.5);
      if (step === 4 || step === 12) (L === 4 ? this.snare(t) : this.timp(ch.root + 12, t, 0.18));
      if (L === 4 && step % 2 === 1) this.hat(t);
      if (L === 4 && step === 0) this.brass(ch.pad, t, bar * 0.45);
    }
    if (L === 5 && this.fin <= 4) {
      if (step === 0) this.brass(ch.pad, t, bar * (this.fin >= 3 ? 1.6 : 0.85));
      if (step % 4 === 0) this.timp(ch.root + 12, t, this.fin >= 3 ? 0.4 : 0.25);
    }
    if (L === 5 && this.fin > 4 && step === 0 && this.bar % 2 === 0) this.pluck(ch.arp[Math.floor(Math.random() * 4)] + 12, t);
  }

  // ---------------------------------------------------------------- instruments
  dest(wet) { if (!wet) return this.out; const g = gainN(this.A.ctx, 1); g.connect(this.out); const s = gainN(this.A.ctx, wet); g.connect(s); s.connect(this.send); return g; }
  pad(notes, t, dur, L) {
    const ctx = this.A.ctx, out = this.dest(0.8), base = 500 + 260 * Math.min(L, 4), lp = filt(ctx, "lowpass", base, 0.6);
    lp.frequency.setValueAtTime(base * 0.7, t); lp.frequency.linearRampToValueAtTime(base * 1.3, t + dur * 0.6);   // the pad breathes
    const g = gainN(ctx), a = Math.min(1.2, dur * 0.3), p = g.gain, pk = L === 0 ? 0.05 : 0.04;
    p.setValueAtTime(0.0001, t); p.linearRampToValueAtTime(pk, t + a); p.setValueAtTime(pk, t + dur - 0.3); p.linearRampToValueAtTime(0.0001, t + dur + 0.8);
    chain(lp, g, out);
    for (const n of notes) for (const det of [-7, 7]) { const o = osc(ctx, "sawtooth", hz(n), t, dur + 0.9); o.detune.value = det; o.connect(lp); }
  }
  pluck(n, t) {
    const ctx = this.A.ctx, out = this.dest(0.9), g = gainN(ctx); env(g, t, 0.05, 0.003, 1.4);
    chain(osc(ctx, "triangle", hz(n), t, 1.5), g, out);
    const g2 = gainN(ctx); env(g2, t, 0.015, 0.002, 0.6); chain(osc(ctx, "sine", hz(n) * 2, t, 0.7), g2, out);
  }
  pulse(n, t, dur, peak) {
    const ctx = this.A.ctx, o = osc(ctx, "sawtooth", hz(n), t, dur), lp = filt(ctx, "lowpass", 2600, 2);
    lp.frequency.setValueAtTime(2600, t); lp.frequency.exponentialRampToValueAtTime(500, t + dur);
    const g = gainN(ctx); env(g, t, peak, 0.004, dur);
    chain(o, lp, g, this.dest(0.25));
  }
  bass(n, t, dur) {
    const ctx = this.A.ctx, lp = filt(ctx, "lowpass", 360, 1), g = gainN(ctx); env(g, t, 0.16, 0.005, dur);
    chain(lp, g, this.out);
    osc(ctx, "sawtooth", hz(n), t, dur).connect(lp); osc(ctx, "sine", hz(n - 12), t, dur).connect(lp);
  }
  kick(t, peak = 0.5) {
    const ctx = this.A.ctx, o = osc(ctx, "sine", 140, t, 0.4), g = gainN(ctx);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.11); env(g, t, peak, 0.003, 0.32); chain(o, g, this.out);
  }
  snare(t) {
    const ctx = this.A.ctx, g = gainN(ctx); env(g, t, 0.13, 0.002, 0.15);
    chain(noiseSrc(this.A, t, 0.2), filt(ctx, "highpass", 1300), g, this.dest(0.3));
    const tg = gainN(ctx); env(tg, t, 0.09, 0.002, 0.08); chain(osc(ctx, "triangle", 190, t, 0.12), tg, this.out);
  }
  hat(t) {
    const ctx = this.A.ctx, g = gainN(ctx); env(g, t, 0.035, 0.001, 0.035);
    chain(noiseSrc(this.A, t, 0.06), filt(ctx, "highpass", 7500), g, this.out);
  }
  timp(n, t, peak) {
    const ctx = this.A.ctx, out = this.dest(0.5), o = osc(ctx, "sine", hz(n) * 1.03, t, 1.4), g = gainN(ctx);
    o.frequency.exponentialRampToValueAtTime(hz(n), t + 0.08); env(g, t, peak, 0.004, 1.2); chain(o, g, out);
    const ng = gainN(ctx); env(ng, t, peak * 0.4, 0.002, 0.12); chain(noiseSrc(this.A, t, 0.2), filt(ctx, "lowpass", 500), ng, out);
  }
  brass(notes, t, dur) {
    const ctx = this.A.ctx, out = this.dest(0.6);
    for (const n of notes) for (const det of [-10, 0, 10]) {
      const o = osc(ctx, "sawtooth", hz(n), t, dur + 0.5); o.detune.value = det;
      const lp = filt(ctx, "lowpass", 300, 1.1);
      lp.frequency.setValueAtTime(300, t); lp.frequency.exponentialRampToValueAtTime(2400, t + 0.07); lp.frequency.exponentialRampToValueAtTime(1100, t + 0.5);
      const g = gainN(ctx); env(g, t, 0.012, 0.04, 0.35, Math.max(0, dur - 0.3));
      chain(o, lp, g, out);
    }
  }
  /** A cinematic hit: deep boom and a wash (lights out). */
  impact(t) {
    const ctx = this.A.ctx, out = this.dest(0.7), o = osc(ctx, "sine", 80, t, 2), g = gainN(ctx);
    o.frequency.exponentialRampToValueAtTime(30, t + 1.2); env(g, t, 0.6, 0.005, 1.8); chain(o, g, out);
    const ng = gainN(ctx); env(ng, t, 0.12, 0.01, 1.6); chain(noiseSrc(this.A, t, 1.8), filt(ctx, "highpass", 2500), ng, out);
  }
}
