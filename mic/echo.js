/* /mic — Echo killer. Pure logic (no Web Audio) so it's unit-tested in Node
   (mic/echo.test.mjs).

   The problem: the phone mic hears the Bluetooth speaker, sends that back
   out, hears it again… a trailing "tunnel" echo. Phone echo cancellation
   would fix it, but on Android it switches audio into call mode (pulls sound
   off Bluetooth, phone-call quality), so we do it ourselves, the way PA
   systems and speakerphones do:

   1. Every 10 ms we get two levels: what the mic hears, and what we send to
      the speaker.
   2. We learn the round-trip DELAY (speaker → air → mic, Bluetooth included)
      by cross-correlating those two level histories, and the COUPLING (how
      loud the speaker is at the mic, relative to what we sent).
   3. Predicted echo right now = what we sent DELAY ago × COUPLING. If the mic
      isn't clearly louder than that, it's only hearing the speaker: we turn
      the mic down until you talk again. That breaks the loop.          */

export const MODES = {
  off:    null,
  normal: { marginDb: 6,  attenDb: -26, floorDb: -56, holdMs: 170, assumeDb: -20, overNoise: 9 },
  strong: { marginDb: 12, attenDb: -40, floorDb: -50, holdMs: 110, assumeDb: -8, overNoise: 12 },
};

const FRAME_MS = 10;
const HIST = 320;                        // 3.2 s of 10 ms frames
const MIN_LAG = 4, MAX_LAG = 70;         // 40..700 ms round trip
const CORR_N = 220;                      // frames used per correlation pass
const dbOf = (x) => (x > 1e-9 ? 20 * Math.log10(x) : -180);
const lin = (db) => Math.pow(10, db / 20);

export class EchoGuard {
  constructor(mode = 'normal') {
    this.mic = new Float32Array(HIST); this.out = new Float32Array(HIST);
    this.i = 0; this.n = 0;
    this.delay = 0;          // frames, 0 = unknown
    this.coupling = 0;       // linear, 0 = unknown
    this.cand = 0; this.candHits = 0;
    this.holdUntil = -1e9; this.lastEst = -1e9;
    this.noiseDb = -70;      // room noise at the mic (tracks the quiet moments)
    this.setMode(mode);
  }
  setMode(m) { this.mode = MODES[m] ? m : 'off'; this.p = MODES[this.mode]; }
  /** Use a delay measured by the click test (ms). */
  setDelayMs(ms) { if (ms > 0) { this.delay = Math.max(MIN_LAG, Math.min(MAX_LAG, Math.round(ms / FRAME_MS))); this.candHits = 3; } }
  get delayMs() { return this.delay * FRAME_MS; }
  get couplingDb() { return this.coupling ? dbOf(this.coupling) : null; }

  at(buf, back) { return buf[(this.i - 1 - back + HIST * 4) % HIST]; }

  /** Feed one 10 ms frame (linear RMS levels). Returns { gain, cut, echo }. */
  push(micRms, outRms, nowMs) {
    this.mic[this.i] = micRms; this.out[this.i] = outRms;
    this.i = (this.i + 1) % HIST; this.n++;
    if (nowMs - this.lastEst >= 250 && this.n > CORR_N + MAX_LAG) { this.lastEst = nowMs; this.estimate(); }
    if (!this.p) return { gain: 1, cut: false, echo: 0 };

    // predicted echo level at the mic right now
    let pred = 0;
    if (this.delay) {
      for (let k = -2; k <= 2; k++) pred = Math.max(pred, this.at(this.out, this.delay + k));
      pred *= this.coupling || lin(this.p.assumeDb);
    } else {
      for (let k = MIN_LAG; k <= 45; k++) pred = Math.max(pred, this.at(this.out, k));
      pred *= lin(this.p.assumeDb);
    }
    const micDb = dbOf(micRms), excess = micDb - dbOf(pred);   // how far above the expected echo
    // room noise: falls fast to quiet moments, creeps up slowly (~3 dB/s)
    this.noiseDb = micDb < this.noiseDb ? this.noiseDb + (micDb - this.noiseDb) * 0.3 : this.noiseDb + 0.03;
    const loud = micDb > Math.max(this.p.floorDb, this.noiseDb + this.p.overNoise);
    const talking = loud && excess > this.p.marginDb;
    // hold a little after words, but never as long as the echo takes to come back
    const hold = this.delay ? Math.min(this.p.holdMs, this.delay * FRAME_MS * 0.6) : this.p.holdMs;
    if (talking) this.holdUntil = nowMs + hold;
    let gain;
    if (talking || nowMs < this.holdUntil) gain = 1;
    else if (loud && excess > 2) {
      // in between (voice over echo): turn down gradually instead of chopping words.
      // Echo alone sits within ~2 dB of the prediction, so it still gets the full cut.
      const f = (excess - 2) / (this.p.marginDb - 2);
      gain = lin(this.p.attenDb * (1 - f) * (1 - f));
    } else gain = lin(this.p.attenDb);
    return { gain, cut: gain < 0.5 && pred > lin(this.p.floorDb), echo: pred };
  }

  /** Cross-correlate the level histories to find delay + coupling. */
  estimate() {
    const N = CORR_N;
    // output must be doing something (talking), else there's nothing to learn from
    let om = 0, ov = 0;
    for (let t = 0; t < N + MAX_LAG; t++) om += this.at(this.out, t);
    om /= N + MAX_LAG;
    for (let t = 0; t < N + MAX_LAG; t++) { const d = this.at(this.out, t) - om; ov += d * d; }
    if (om < lin(-52) || ov / (N + MAX_LAG) < (om * 0.25) ** 2) return;

    let mm = 0; for (let t = 0; t < N; t++) mm += this.at(this.mic, t); mm /= N;
    let best = 0, bestLag = 0;
    for (let L = MIN_LAG; L <= MAX_LAG; L++) {
      let oMean = 0; for (let t = 0; t < N; t++) oMean += this.at(this.out, t + L); oMean /= N;
      let sxy = 0, sxx = 0, syy = 0;
      for (let t = 0; t < N; t++) {
        const x = this.at(this.out, t + L) - oMean, y = this.at(this.mic, t) - mm;
        sxy += x * y; sxx += x * x; syy += y * y;
      }
      const r = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
      if (r > best) { best = r; bestLag = L; }
    }
    if (best < 0.45) return;
    // the same lag twice in a row before we trust it (or once if close to the known one)
    if (this.delay && Math.abs(bestLag - this.delay) <= 2) this.delay = Math.round((this.delay * 3 + bestLag) / 4);
    else if (this.cand && Math.abs(bestLag - this.cand) <= 2) { if (++this.candHits >= 2) this.delay = bestLag; }
    else { this.cand = bestLag; this.candHits = 1; }
    if (!this.delay) return;

    // coupling: low percentile of mic / out(delayed) where the speaker was loud
    const ratios = [];
    for (let t = 0; t < N; t++) {
      const o = this.at(this.out, t + this.delay);
      if (o > lin(-46)) ratios.push(this.at(this.mic, t) / o);
    }
    if (ratios.length < 20) return;
    ratios.sort((a, b) => a - b);
    const c = ratios[Math.floor(ratios.length * 0.1)];   // echo-only moments give the lowest ratios
    this.coupling = this.coupling ? this.coupling * 0.7 + c * 0.3 : c;
  }
}
