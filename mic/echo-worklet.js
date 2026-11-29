/* /mic — spectral echo suppressor (runs in an AudioWorklet = the browser's audio thread).

   Why: the phone mic hears the Bluetooth speaker and sends it out again, so every word
   repeats. Phone echo cancellation would fix it, but on Android it switches to call mode
   and moves the sound off Bluetooth. So we do it ourselves, the way modern call software
   suppresses residual echo:

     input 0 = mic, input 1 = what we sent to the speaker (the reference)
     1. Short-time FFT of both (512-sample frames, 50% overlap, ~10 ms added latency).
     2. Learn the round-trip delay (speaker -> air -> mic, Bluetooth included) by
        cross-correlating their loudness over the last few seconds.
     3. Learn, per frequency band, how loud the speaker is at the mic (echo path gain).
     4. Every frame: predicted echo = reference spectrum from DELAY ago x path gain.
        Each frequency is turned down by how much of it is predicted echo. Your new
        words sit at other frequencies than the echo of the last ones, so they stay
        while the echo goes — even while you keep talking.
     5. Frames that are almost all echo get the full cut (kills the tail).

   Self-contained (no imports) so it loads in every browser's worklet scope.
   EchoCore is exported for unit tests (mic/echo-worklet.test.mjs).                     */

const N = 512, HOP = 256, BINS = N / 2 + 1;

const MODES = {
  off:    null,
  normal: { beta: 1.1, floor: 0.16, nlp: 0.75 },
  strong: { beta: 2.4, floor: 0.04, nlp: 0.45 },
};
const BAND_EDGES = [0, 200, 300, 400, 510, 630, 770, 920, 1080, 1270, 1480, 1720, 2000, 2320,
  2700, 3150, 3700, 4400, 5300, 6400, 7700, 9500, 12000, 15500, 1e9];

class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); this.rev[i] = r; }
    this.cos = new Float64Array(n / 2); this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { this.cos[i] = Math.cos(-2 * Math.PI * i / n); this.sin[i] = Math.sin(-2 * Math.PI * i / n); }
  }
  /** in-place; inverse=true gives the unscaled inverse */
  run(re, im, inverse) {
    const n = this.n, rev = this.rev;
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let s = 0; s < n; s += size) {
        for (let k = 0; k < half; k++) {
          const c = this.cos[k * step], sn = inverse ? -this.sin[k * step] : this.sin[k * step];
          const a = s + k, b = a + half;
          const tr = re[b] * c - im[b] * sn, ti = re[b] * sn + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

export class EchoCore {
  constructor(fs) {
    this.fs = fs;
    this.fft = new FFT(N);
    this.win = new Float64Array(N);                      // sqrt-Hann: analysis x synthesis = Hann (sums to 1 at 50%)
    for (let i = 0; i < N; i++) this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
    this.micIn = new Float64Array(N); this.refIn = new Float64Array(N); this.fill = 0;
    this.ola = new Float64Array(N);
    this.outQ = new Float32Array(4096); this.qr = 0; this.qw = N - HOP;   // pre-filled silence = the latency
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.mre = new Float64Array(BINS); this.mim = new Float64Array(BINS);
    this.F = Math.ceil(1.3 * fs / HOP);                  // reference history: 1.3 s
    this.W = Math.ceil(2.6 * fs / HOP);                  // correlation window: 2.6 s
    this.px = new Float32Array(this.F * BINS); this.pf = 0;            // ring of reference power spectra
    this.L = this.F + this.W;
    this.eM = new Float32Array(this.L); this.eX = new Float32Array(this.L); this.ef = 0; this.frames = 0;
    this.band = new Uint8Array(BINS); this.nb = BAND_EDGES.length - 1;
    for (let k = 0; k < BINS; k++) { const hz = k * fs / N; let b = 0; while (hz >= BAND_EDGES[b + 1]) b++; this.band[k] = b; }
    this.kLo = Math.round(300 * N / fs); this.kHi = Math.min(BINS - 1, Math.round(4000 * N / fs));
    this.Hb = new Float64Array(this.nb).fill(0.004);    // echo path gain per band (power); low until learned
    this.Sm = new Float64Array(BINS); this.G = new Float64Array(BINS).fill(1); this.Gs = new Float64Array(BINS);
    this.E = new Float64Array(BINS);
    this.delay = 0; this.cand = 0; this.candHits = 0; this.sinceEst = 0; this.locked = false;
    // A real echo can't come back faster than this. Shorter "matches" are just the voice itself:
    // the reference IS the mic, a few ms later, so their loudness lines up at tiny lags.
    this.minLag = Math.ceil(0.06 * fs / HOP);
    this.stat = { frames: 0, cutFrames: 0, gainSum: 0 };
    this.setMode('normal');
  }
  setMode(m) { this.mode = MODES[m] ? m : 'off'; this.p = MODES[this.mode]; }
  /** delay of the echo relative to the reference this core sees, in ms */
  /** A measured delay (click test) is trusted and kept; the auto-search won't move it. */
  setDelayMs(ms) { if (ms > 0) { this.delay = Math.max(this.minLag, Math.min(this.F - 3, Math.round(ms * this.fs / 1000 / HOP))); this.candHits = 3; this.locked = true; this.Hb.fill(0.004); } }
  get delayMs() { return this.delay ? Math.round(this.delay * HOP / this.fs * 1000) : 0; }

  /** Process one block (any length). mic/ref/out are Float32Arrays of equal length. */
  process(mic, ref, out) {
    for (let i = 0; i < mic.length; i++) {
      this.micIn[N - HOP + this.fill] = mic[i]; this.refIn[N - HOP + this.fill] = ref ? ref[i] : 0;
      if (++this.fill === HOP) { this.frame(); this.micIn.copyWithin(0, HOP); this.refIn.copyWithin(0, HOP); this.fill = 0; }
      out[i] = this.outQ[this.qr]; this.qr = (this.qr + 1) & 4095;
    }
  }

  frame() {
    const { re, im, win, fft } = this;
    // reference spectrum -> history
    for (let i = 0; i < N; i++) { re[i] = this.refIn[i] * win[i]; im[i] = 0; }
    fft.run(re, im, false);
    const base = this.pf * BINS;
    let ex = 0;
    for (let k = 0; k < BINS; k++) { const p = re[k] * re[k] + im[k] * im[k]; this.px[base + k] = p; if (k >= this.kLo && k <= this.kHi) ex += p; }
    // mic spectrum
    for (let i = 0; i < N; i++) { re[i] = this.micIn[i] * win[i]; im[i] = 0; }
    fft.run(re, im, false);
    let em = 0;
    for (let k = 0; k < BINS; k++) { this.mre[k] = re[k]; this.mim[k] = im[k]; if (k >= this.kLo && k <= this.kHi) em += re[k] * re[k] + im[k] * im[k]; }
    // loudness histories for the delay search
    this.eX[this.ef] = 10 * Math.log10(ex + 1e-9); this.eM[this.ef] = 10 * Math.log10(em + 1e-9);
    this.ef = (this.ef + 1) % this.L; this.frames++;
    if (++this.sinceEst * HOP >= this.fs * 0.5 && this.frames > this.L) { this.sinceEst = 0; this.estimateDelay(); }

    const p = this.p;
    let gainAvg = 1;
    if (p) {
      // predicted echo per bin: reference power DELAY ago (max over +-1 frame for jitter) x band gain
      const E = this.E;
      let eSum = 0, mSum = 0;
      const d = this.delay;
      for (let k = 0; k < BINS; k++) {
        let x = 0;
        if (d) {
          for (let j = d - 1; j <= d + 1; j++) { const v = this.px[((this.pf - j + this.F * 4) % this.F) * BINS + k]; if (v > x) x = v; }
        }
        E[k] = x * this.Hb[this.band[k]];
        const pm = this.mre[k] * this.mre[k] + this.mim[k] * this.mim[k];
        this.Sm[k] = 0.55 * this.Sm[k] + 0.45 * pm;
        if (k >= this.kLo && k <= this.kHi) { eSum += E[k]; mSum += this.Sm[k]; }
      }
      // learn the echo path gain per band (tracks the low envelope: echo-only moments)
      if (d) this.learnGain(d);
      const echoOnly = mSum > 1e-9 && eSum > p.nlp * mSum;
      let gs = 0;
      for (let k = 0; k < BINS; k++) {
        let g = this.Sm[k] > 1e-12 ? 1 - p.beta * E[k] / this.Sm[k] : 1;
        if (echoOnly) g = Math.min(g, p.floor * 1.5);
        this.G[k] = g < p.floor ? p.floor : g > 1 ? 1 : g;
      }
      for (let k = 0; k < BINS; k++) {
        const g = (this.G[k > 0 ? k - 1 : k] + 2 * this.G[k] + this.G[k < BINS - 1 ? k + 1 : k]) / 4;
        const prev = this.Gs[k] || 1;
        this.Gs[k] = g < prev ? g : prev + 0.45 * (g - prev);      // cut fast, recover a little slower
        gs += this.Gs[k];
      }
      gainAvg = gs / BINS;
      this.stat.frames++; this.stat.gainSum += gainAvg; if (echoOnly || gainAvg < 0.5) this.stat.cutFrames++;
    }
    // apply, inverse FFT, overlap-add
    for (let k = 0; k < BINS; k++) {
      const g = p ? this.Gs[k] : 1;
      re[k] = this.mre[k] * g; im[k] = this.mim[k] * g;
      if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    }
    fft.run(re, im, true);
    for (let i = 0; i < N; i++) this.ola[i] += re[i] / N * win[i];
    for (let i = 0; i < HOP; i++) { this.outQ[this.qw] = this.ola[i]; this.qw = (this.qw + 1) & 4095; }
    this.ola.copyWithin(0, HOP); this.ola.fill(0, N - HOP);
    this.pf = (this.pf + 1) % this.F;
  }

  learnGain(d) {
    const nb = this.nb, xb = new Float64Array(nb), mb = new Float64Array(nb);
    const row = ((this.pf - d + this.F * 4) % this.F) * BINS;
    for (let k = 1; k < BINS; k++) {
      const b = this.band[k];
      xb[b] += this.px[row + k];
      mb[b] += this.mre[k] * this.mre[k] + this.mim[k] * this.mim[k];
    }
    let xTot = 0; for (let b = 0; b < nb; b++) xTot += xb[b];
    if (xTot < 1e-6) return;                                  // speaker silent: nothing to learn
    for (let b = 0; b < nb; b++) {
      if (xb[b] < xTot * 1e-4) continue;
      const r = Math.min(2, mb[b] / xb[b]);
      const h = this.Hb[b];
      this.Hb[b] = r < h ? h + 0.3 * (r - h) : h + 0.004 * (r - h);   // falls fast to echo-only, rises slowly
    }
  }

  estimateDelay() {
    const L = this.L, W = this.W, F = this.F;
    const at = (arr, back) => arr[(this.ef - 1 - back + L * 4) % L];
    let mm = 0; for (let t = 0; t < W; t++) mm += at(this.eM, t); mm /= W;
    let xm = 0, xv = 0; for (let t = 0; t < W + F; t++) xm += at(this.eX, t); xm /= W + F;
    for (let t = 0; t < W + F; t++) { const v = at(this.eX, t) - xm; xv += v * v; }
    if (xv / (W + F) < 9) return;                             // speaker level barely changing: nothing to learn
    if (this.locked) return;
    const r = new Float64Array(F);
    for (let l = 1; l < F - 2; l++) {
      let sxy = 0, sxx = 0, syy = 0, om = 0;
      for (let t = 0; t < W; t++) om += at(this.eX, t + l);
      om /= W;
      for (let t = 0; t < W; t++) { const x = at(this.eX, t + l) - om, y = at(this.eM, t) - mm; sxy += x * y; sxx += x * x; syy += y * y; }
      r[l] = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
    }
    // the echo must be its own bump: clearly above its neighbours on both sides.
    // (the voice matched against itself just fades away smoothly with lag)
    this.lastR = r;   // (for tests/diagnostics)
    const S = 4;
    let best = 0, lag = 0;
    for (let l = Math.max(this.minLag, S + 1); l < F - 2 - S; l++) {
      const v = r[l];
      if (v < 0.42 || v <= best) continue;
      let peak = true; for (let j = 1; j <= S; j++) if (r[l - j] > v || r[l + j] > v) { peak = false; break; }
      // prominence relative to the headroom left: a small bump on a very high, ringing
      // correlation still counts; a random wobble on a weak one doesn't
      const nb = Math.max(r[l - S], r[l + S]);
      if (!peak || v - nb < Math.max(0.03, 0.3 * (1 - nb))) continue;
      best = v; lag = l;
    }
    if (!lag) return;
    if (this.delay && Math.abs(lag - this.delay) <= 2) this.delay = lag;
    else if (this.cand && Math.abs(lag - this.cand) <= 2) { if (++this.candHits >= 2) { this.delay = lag; this.Hb.fill(0.004); } }
    else { this.cand = lag; this.candHits = 1; }
  }

  takeStats() {
    const s = this.stat, out = { delayMs: this.delayMs, cut: s.frames ? s.cutFrames / s.frames : 0, gain: s.frames ? s.gainSum / s.frames : 1 };
    this.stat = { frames: 0, cutFrames: 0, gainSum: 0 };
    return out;
  }
}

/* ---------- the worklet wrapper (only when loaded by audioWorklet.addModule) ---------- */
if (typeof registerProcessor === 'function') {
  class EchoProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new EchoCore(sampleRate);
      this.n = 0;
      this.port.onmessage = (e) => {
        const m = e.data || {};
        if (m.mode) this.core.setMode(m.mode);
        if (m.delayMs) this.core.setDelayMs(m.delayMs);
      };
    }
    process(inputs, outputs) {
      const mic = inputs[0] && inputs[0][0], ref = inputs[1] && inputs[1][0], out = outputs[0][0];
      if (!out) return true;
      if (!mic) { out.fill(0); return true; }
      if (this.core.mode === 'off') out.set(mic);           // bypass: no added delay
      else this.core.process(mic, ref, out);
      if ((this.n += out.length) >= sampleRate / 3) { this.n = 0; this.port.postMessage(this.core.takeStats()); }
      return true;
    }
  }
  registerProcessor('szv-echo', EchoProcessor);
}
