// node mic/echo-worklet.test.mjs — spectral echo suppressor, with synthetic speech and a
// simulated room: phone mic -> worklet -> Bluetooth speaker (delay + reflections) -> mic.
import assert from 'node:assert/strict';
import { EchoCore } from './echo-worklet.js';

const FS = 48000, Q = 128, LAT = 512;   // the suppressor's added delay (one frame)
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

/** speech-like: syllables with their own pitch + vowel formants, uneven lengths and gaps */
function speech(seconds, seed = 1, level = 0.25) {
  let s = seed; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const out = new Float32Array(Math.round(seconds * FS));
  const VOWELS = [[730, 1090], [270, 2290], [300, 870], [530, 1840], [640, 1190], [490, 1350], [400, 2000]];
  let i = 0;
  while (i < out.length) {
    const len = Math.round((0.12 + rnd() * 0.2) * FS), gap = Math.round((0.05 + rnd() * 0.16) * FS);
    const f0 = 100 + rnd() * 120, [f1, f2] = VOWELS[(rnd() * VOWELS.length) | 0], amp = level * (0.5 + rnd() * 0.6);
    const H = Math.floor(5000 / f0), w = [];
    for (let h = 1; h <= H; h++) { const f = h * f0; w.push(1 / (1 + ((f - f1) / 90) ** 2) + 0.7 / (1 + ((f - f2) / 120) ** 2) + 0.02); }
    const ph = rnd() * 6;
    for (let k = 0; k < len && i < out.length; k++, i++) {
      const env = Math.sin(Math.PI * k / len) ** 0.6;
      let v = 0; for (let h = 1; h <= H; h++) v += w[h - 1] * Math.sin(2 * Math.PI * f0 * h * k / FS + h * ph);
      out[i] = amp * env * v / 6;
    }
    i += gap;
  }
  return out;
}
const rms = (a, from = 0, to = a.length) => { let e = 0; for (let i = from; i < to; i++) e += a[i] * a[i]; return Math.sqrt(e / Math.max(1, to - from)); };
const db = (x) => 20 * Math.log10(x + 1e-12);

/** room: Bluetooth delay + a few reflections + gentle low-pass, scaled by coupling */
function roomTaps(delay, coupling) { return [[delay, coupling], [delay + Math.round(0.007 * FS), coupling * 0.45], [delay + Math.round(0.019 * FS), coupling * 0.22], [delay + Math.round(0.041 * FS), coupling * 0.1]]; }

/** closed loop. voice -> mic; mic -> core (or bypass) -> speaker x loopGain; speaker -> room -> mic */
function loop({ mode, voice, delayS = 0.3, coupling = 0.6, loopGain = 1.2, measured = false }) {
  const core = new EchoCore(FS); core.setMode(mode);
  const D = Math.round(delayS * FS);
  if (measured) core.setDelayMs((D - Q) / FS * 1000);   // what Measure delay would hand over (minus the ref DelayNode)
  const taps = roomTaps(D, coupling), len = voice.length;
  const spk = new Float32Array(len), mic = new Float32Array(len), out = new Float32Array(len);
  let lp = 0;
  for (let b = 0; b < len; b += Q) {
    const m = new Float32Array(Q), r = new Float32Array(Q), o = new Float32Array(Q);
    for (let i = 0; i < Q && b + i < len; i++) {
      const idx = b + i;
      let e = 0; for (const [d, g] of taps) if (idx - d >= 0) e += g * spk[idx - d];
      lp += 0.6 * (e - lp);                                 // speaker/room dulls the highs
      mic[idx] = m[i] = voice[idx] + lp;
      r[i] = idx - Q >= 0 ? spk[idx - Q] : 0;               // reference arrives one render quantum late (DelayNode)
    }
    if (mode === 'off') o.set(m); else core.process(m, r, o);
    for (let i = 0; i < Q && b + i < len; i++) { out[b + i] = o[i]; spk[b + i] = Math.max(-1, Math.min(1, o[i] * loopGain)); }
  }
  return { core, spk, mic, out };
}

const talk = 5, quiet = 2.5;
const V = new Float32Array(Math.round((talk + quiet) * FS)); V.set(speech(talk, 7));
const tailFrom = Math.round((talk + 0.6) * FS);

t('without it, words keep repeating after you stop (loop rings)', () => {
  const r = loop({ mode: 'off', voice: V });
  assert.ok(db(rms(r.spk, tailFrom)) > -40, 'tail ' + db(rms(r.spk, tailFrom)).toFixed(1) + ' dB');
});
t('learns the speaker delay by itself while you talk (300 ms)', () => {
  const r = loop({ mode: 'normal', voice: V });
  const want = (0.3 * FS - Q) / FS * 1000;
  assert.ok(Math.abs(r.core.delayMs - want) <= 12, `delay ${r.core.delayMs} vs ${want.toFixed(0)}`);
});
t('normal: the repeating tail is gone (> 25 dB quieter)', () => {
  const off = loop({ mode: 'off', voice: V }), on = loop({ mode: 'normal', voice: V });
  const a = db(rms(off.spk, tailFrom)), b = db(rms(on.spk, tailFrom));
  if (process.env.V) console.log(`   tail: off ${a.toFixed(1)} dB, on ${b.toFixed(1)} dB`);
  assert.ok(a - b > 25, `tail off ${a.toFixed(1)} dB, on ${b.toFixed(1)} dB`);
});
t('normal: echo during talking is cut (speaker output mostly your voice)', () => {
  // compare how much the speaker output exceeds the clean voice while talking
  const off = loop({ mode: 'off', voice: V }), on = loop({ mode: 'normal', voice: V, measured: true });
  const from = Math.round(1.5 * FS), to = Math.round(talk * FS);
  const excess = (r) => { let e = 0, v = 0; const lat = r === off ? 0 : LAT; for (let i = from; i < to; i++) { const d = r.out[i] - V[i - lat]; e += d * d; v += V[i - lat] ** 2; } return db(Math.sqrt(e / v)); };
  const eo = excess(off), en = excess(on);
  if (process.env.V) console.log(`   echo+error while talking: off ${eo.toFixed(1)} dB, on ${en.toFixed(1)} dB`);
  assert.ok(en < eo - 8, `echo+error vs voice: off ${eo.toFixed(1)} dB, on ${en.toFixed(1)} dB`);
});
t('your voice stays: alone in the room it passes at ~full level', () => {
  const core = new EchoCore(FS); core.setMode('normal'); core.setDelayMs(290);
  const v = speech(3, 3), out = new Float32Array(v.length);
  for (let b = 0; b < v.length; b += Q) core.process(v.subarray(b, b + Q), new Float32Array(Q), out.subarray(b, b + Q));
  const loss = db(rms(out, LAT + FS / 2)) - db(rms(v, FS / 2, v.length - LAT));
  assert.ok(Math.abs(loss) < 0.6, 'level change ' + loss.toFixed(2) + ' dB');
});
t('double talk: new words survive while the echo of old words is removed', () => {
  // open loop: far = earlier words coming back from the speaker, near = what you say now
  const core = new EchoCore(FS); core.setMode('normal');
  const D = Math.round(0.28 * FS); core.setDelayMs((D - Q) / FS * 1000);
  const len = 6 * FS, far = speech(6, 21, 0.3), near = speech(6, 99, 0.22), taps = roomTaps(D, 0.5);
  const echo = new Float32Array(len), mic = new Float32Array(len), out = new Float32Array(len);
  for (let i = 0; i < len; i++) { let e = 0; for (const [d, g] of taps) if (i - d >= 0) e += g * far[i - d]; echo[i] = e; mic[i] = near[i] + e; }
  for (let b = 0; b < len; b += Q) {
    const r = new Float32Array(Q); for (let i = 0; i < Q; i++) r[i] = b + i - Q >= 0 ? far[b + i - Q] : 0;
    core.process(mic.subarray(b, b + Q), r, out.subarray(b, b + Q));
  }
  // least squares: out ≈ a·near + c·echo (both delayed by the suppressor latency)
  let nn = 0, ee = 0, ne = 0, on = 0, oe = 0; const from = 2 * FS;
  for (let i = from; i < len; i++) { const x = near[i - LAT], y = echo[i - LAT], o = out[i]; nn += x * x; ee += y * y; ne += x * y; on += o * x; oe += o * y; }
  const det = nn * ee - ne * ne, a = (on * ee - oe * ne) / det, c = (oe * nn - on * ne) / det;
  if (process.env.V) console.log(`   double talk: voice kept ${a.toFixed(2)}, echo left ${c.toFixed(2)}`);
  assert.ok(a > 0.6, 'voice kept ' + a.toFixed(2));
  assert.ok(Math.abs(c) < 0.45, 'echo left ' + c.toFixed(2) + ' (1 = untouched)');   // Normal is gentle on purpose (no chopping)
});
t('regression: no echo / weak echo never locks onto your own voice or chops it', () => {
  // the reference IS the mic a few ms later, so their loudness matches at tiny lags; that must not count as echo
  const V2 = speech(12, 3);
  for (const coupling of [0, 0.1, 0.25]) {
    const core = new EchoCore(FS); core.setMode('normal');
    const len = V2.length, D = Math.round(0.28 * FS), spk = new Float32Array(len), out = new Float32Array(len);
    for (let b = 0; b < len; b += Q) {
      const m = new Float32Array(Q), r = new Float32Array(Q), o = new Float32Array(Q);
      for (let i = 0; i < Q; i++) { const idx = b + i; m[i] = V2[idx] + (idx - D >= 0 ? coupling * spk[idx - D] : 0); r[i] = idx - Q >= 0 ? spk[idx - Q] : 0; }
      core.process(m, r, o);
      for (let i = 0; i < Q; i++) { out[b + i] = o[i]; spk[b + i] = Math.max(-1, Math.min(1, o[i] * 2.8)); }
    }
    assert.ok(core.delayMs === 0 || Math.abs(core.delayMs - (D - Q) / FS * 1000) < 12, `coupling ${coupling}: locked onto ${core.delayMs} ms`);
    let bad = 0, tot = 0;
    for (let i = 4 * FS; i + 2400 < len - LAT; i += 2400) {
      let ev = 0, eo = 0; for (let k = 0; k < 2400; k++) { ev += V2[i + k] ** 2; eo += out[i + k + LAT] ** 2; }
      if (ev / 2400 > 1e-3) { tot++; if (10 * Math.log10(eo / ev) < -6) bad++; }
    }
    assert.ok(bad / tot < 0.05, `coupling ${coupling}: ${bad}/${tot} choppy 50 ms windows`);
  }
});
t('strong: double talk removes most of the echo', () => {
  const core = new EchoCore(FS); core.setMode('strong');
  const D = Math.round(0.28 * FS); core.setDelayMs((D - Q) / FS * 1000);
  const len = 6 * FS, far = speech(6, 21, 0.3), near = speech(6, 99, 0.22), taps = roomTaps(D, 0.5);
  const echo = new Float32Array(len), mic = new Float32Array(len), out = new Float32Array(len);
  for (let i = 0; i < len; i++) { let e = 0; for (const [d, g] of taps) if (i - d >= 0) e += g * far[i - d]; echo[i] = e; mic[i] = near[i] + e; }
  for (let b = 0; b < len; b += Q) { const r = new Float32Array(Q); for (let i = 0; i < Q; i++) r[i] = b + i - Q >= 0 ? far[b + i - Q] : 0; core.process(mic.subarray(b, b + Q), r, out.subarray(b, b + Q)); }
  let nn = 0, ee = 0, ne = 0, on = 0, oe = 0;
  for (let i = 2 * FS; i < len; i++) { const x = near[i - LAT], y = echo[i - LAT], o = out[i]; nn += x * x; ee += y * y; ne += x * y; on += o * x; oe += o * y; }
  const det = nn * ee - ne * ne, a = (on * ee - oe * ne) / det, c = (oe * nn - on * ne) / det;
  if (process.env.V) console.log(`   strong double talk: voice kept ${a.toFixed(2)}, echo left ${c.toFixed(2)}`);
  assert.ok(a > 0.55 && Math.abs(c) < 0.25, `voice ${a.toFixed(2)} echo ${c.toFixed(2)}`);
});
t('strong cuts the tail at least as much as normal', () => {
  const nrm = loop({ mode: 'normal', voice: V, coupling: 0.9 }), str = loop({ mode: 'strong', voice: V, coupling: 0.9 });
  assert.ok(db(rms(str.spk, tailFrom)) <= db(rms(nrm.spk, tailFrom)) + 1);
});
t('off is a clean pass-through (bypass happens in the worklet wrapper)', () => {
  const core = new EchoCore(FS); core.setMode('off');
  const v = speech(1, 5), out = new Float32Array(v.length);
  for (let b = 0; b < v.length; b += Q) core.process(v.subarray(b, b + Q), new Float32Array(Q), out.subarray(b, b + Q));
  let err = 0; for (let i = LAT; i < v.length; i++) err = Math.max(err, Math.abs(out[i] - v[i - LAT]));
  assert.ok(err < 1e-5, 'reconstruction error ' + err);
});
console.log(`\n${n} passed`);
