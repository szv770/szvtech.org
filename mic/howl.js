/* /mic — squeal (acoustic feedback) detector. Pure logic, no Web Audio, so it
   can be unit-tested in Node (mic/howl.test.mjs).

   Feedback "howl" looks like one narrow, loud, steady peak in the spectrum
   that keeps the same pitch. Speech moves around and has many harmonics, so
   we ask for all of these at once before we act:
     - loud enough (peak above an absolute floor)
     - far above the average of the band (peak-to-average ratio)
     - narrow (drops off fast a few bins to each side)
     - holds the same frequency (within a couple of bins) for HOLD_MS          */

export const DEFAULTS = {
  minHz: 250, maxHz: 9000, // where squeal lives on phones + small speakers
  floorDb: -42,            // ignore quiet peaks (dBFS)
  ratioDb: 32,             // peak must be this far above the band average
  narrowDb: 14,            // ...and this far above bins 4 away on both sides
  holdMs: 380,             // must stay put this long
  tolBins: 2,              // "same frequency" tolerance
};

/** Look at one spectrum frame (dB per bin, as AnalyserNode.getFloatFrequencyData gives).
 *  Returns { bin, hz, db } for a squeal-shaped peak, or null. */
export function findPeak(db, sampleRate, fftSize, o = DEFAULTS) {
  const binHz = sampleRate / fftSize;
  const lo = Math.max(5, Math.floor(o.minHz / binHz));
  const hi = Math.min(db.length - 5, Math.ceil(o.maxHz / binHz));
  if (hi <= lo) return null;
  let best = -Infinity, at = -1, sum = 0, n = 0;
  for (let i = lo; i <= hi; i++) {
    const v = db[i];
    if (!Number.isFinite(v)) continue;
    sum += v; n++;
    if (v > best) { best = v; at = i; }
  }
  if (at < 0 || !n) return null;
  const avg = sum / n;
  if (best < o.floorDb || best - avg < o.ratioDb) return null;
  const l = db[at - 4], r = db[at + 4];
  if (!(best - l >= o.narrowDb && best - r >= o.narrowDb)) return null;
  // refine with a parabola through the top 3 bins for a better notch frequency
  const a = db[at - 1], b = db[at], c = db[at + 1];
  const den = a - 2 * b + c;
  const off = den ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
  return { bin: at, hz: (at + off) * binHz, db: best };
}

/** Feeds frames over time; fires once per confirmed squeal. */
export class HowlTracker {
  constructor(o = {}) { this.o = { ...DEFAULTS, ...o }; this.reset(); }
  reset() { this.cand = null; this.since = 0; }
  /** @returns {null | {hz:number, db:number}} a confirmed squeal (then re-arms) */
  push(db, sampleRate, fftSize, nowMs) {
    const p = findPeak(db, sampleRate, fftSize, this.o);
    if (!p) { this.reset(); return null; }
    if (!this.cand || Math.abs(p.bin - this.cand.bin) > this.o.tolBins) {
      this.cand = p; this.since = nowMs; return null;
    }
    this.cand = p;
    if (nowMs - this.since >= this.o.holdMs) {
      const hit = { hz: p.hz, db: p.db };
      this.reset();
      return hit;
    }
    return null;
  }
}

/** Is frequency `hz` already covered by one of `notches` (Hz list)? (a third of an octave) */
export const covered = (hz, notches) => notches.some((f) => Math.abs(Math.log2(hz / f)) < 1 / 6);

/* ---------- delay test (round trip: speaker -> air -> mic) ---------- */
/** Exported for tests: onset-to-onset delay between reference clicks and what the mic heard. */
export function detectDelays(mic, ref, sr, n) {
  const onsets = (x, thr, minGap) => {
    const out = [];
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > thr) { out.push(i); i += minGap; }
    return out;
  };
  const refOn = onsets(ref, 0.2, Math.round(sr * 0.3)).slice(0, n);
  if (!refOn.length) return { ok: false, reason: 'no-reference' };
  // noise floor from before the first click
  const pre = mic.subarray(0, Math.max(1, refOn[0] - Math.round(sr * 0.02)));
  let nf = 0; for (let i = 0; i < pre.length; i++) nf = Math.max(nf, Math.abs(pre[i]));
  const thr = Math.max(nf * 2.5, 0.01);
  const delays = [];
  for (const r of refOn) {
    const lim = Math.min(mic.length, r + Math.round(sr * 0.5));
    for (let i = r; i < lim; i++) if (Math.abs(mic[i]) > thr) { delays.push((i - r) / sr * 1000); break; }
  }
  if (delays.length < Math.ceil(n / 2)) return { ok: false, reason: 'not-heard', heard: delays.length };
  delays.sort((a, b) => a - b);
  const med = delays[delays.length >> 1];
  const spread = delays[delays.length - 1] - delays[0];
  return { ok: true, ms: Math.round(med), spread: Math.round(spread), heard: delays.length };
}
