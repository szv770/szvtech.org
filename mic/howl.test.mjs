// node mic/howl.test.mjs — squeal detector tests
import assert from 'node:assert/strict';
import { findPeak, HowlTracker, covered } from './howl.js';

const SR = 48000, N = 4096, BINS = N / 2, binHz = SR / N;
const frame = (fill = -90) => new Float32Array(BINS).fill(fill);
const tone = (hz, db = -20, base = -85) => {
  const f = frame(base), b = Math.round(hz / binHz);
  f[b] = db; f[b - 1] = db - 6; f[b + 1] = db - 6; f[b - 2] = db - 20; f[b + 2] = db - 20;
  return f;
};
// speech-ish: many harmonics of 140 Hz, broad, not much above the average
const speech = () => {
  const f = frame(-60);
  for (let h = 1; h < 40; h++) { const b = Math.round(140 * h / binHz); for (let k = -3; k <= 3; k++) f[b + k] = -32 - h * 0.4 - Math.abs(k) * 2; }
  return f;
};

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

t('finds a narrow loud tone near its frequency', () => {
  const p = findPeak(tone(2000), SR, N);
  assert.ok(p, 'peak expected');
  assert.ok(Math.abs(p.hz - 2000) < binHz, `hz ${p.hz}`);
});
t('ignores silence', () => assert.equal(findPeak(frame(), SR, N), null));
t('ignores quiet tones below the floor', () => assert.equal(findPeak(tone(2000, -60, -120), SR, N), null));
t('ignores speech-like spectra', () => assert.equal(findPeak(speech(), SR, N), null));
t('ignores out-of-band tones (rumble)', () => assert.equal(findPeak(tone(90), SR, N), null));
t('tracker needs the peak to hold', () => {
  const tr = new HowlTracker();
  assert.equal(tr.push(tone(3100), SR, N, 0), null);
  assert.equal(tr.push(tone(3100), SR, N, 200), null);
  const hit = tr.push(tone(3100), SR, N, 400);
  assert.ok(hit && Math.abs(hit.hz - 3100) < binHz);
  // re-armed after firing
  assert.equal(tr.push(tone(3100), SR, N, 420), null);
});
t('tracker resets when pitch moves (singing / speech)', () => {
  const tr = new HowlTracker();
  let hit = null;
  for (let i = 0; i < 12; i++) hit = hit || tr.push(tone(1000 + i * 60), SR, N, i * 50);
  assert.equal(hit, null);
});
t('tracker resets on gaps', () => {
  const tr = new HowlTracker();
  tr.push(tone(2500), SR, N, 0);
  tr.push(frame(), SR, N, 200);
  assert.equal(tr.push(tone(2500), SR, N, 400), null);
});
t('covered() uses a third-octave window', () => {
  assert.equal(covered(2000, [2100]), true);
  assert.equal(covered(2000, [2600]), false);
  assert.equal(covered(2000, []), false);
});


// ---- delay detection ----
import { detectDelays } from './howl.js';
const sr = 48000;
const mk = (len) => new Float32Array(len);
const sim = (delayMs, noise = 0.003, n = 5, gap = 0.55, gainMic = 0.2) => {
  const len = Math.round(sr * (0.45 + n * gap + 0.9)), ref = mk(len), mic = mk(len);
  for (let i = 0; i < len; i++) mic[i] = (Math.random() * 2 - 1) * noise;
  for (let k = 0; k < n; k++) {
    const s = Math.round(sr * (0.45 + k * gap)), d = s + Math.round(sr * delayMs / 1000);
    for (let j = 0; j < 500; j++) { const v = Math.sin(j / 3) * Math.sin(Math.PI * j / 500); ref[s + j] = 0.9 * v; if (d + j < len) mic[d + j] += gainMic * v; }
  }
  return { mic, ref };
};
t('delay: finds ~240 ms Bluetooth round trip', () => {
  const { mic, ref } = sim(240);
  const r = detectDelays(mic, ref, sr, 5);
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(Math.abs(r.ms - 240) <= 3, `ms ${r.ms}`);
});
t('delay: wired speaker ~35 ms', () => {
  const r = detectDelays(...Object.values(sim(35)), sr, 5);
  assert.ok(r.ok && Math.abs(r.ms - 35) <= 3, JSON.stringify(r));
});
t('delay: reports not-heard when the speaker is off', () => {
  const { ref } = sim(200);
  const mic = new Float32Array(ref.length).map(() => (Math.random() * 2 - 1) * 0.003);
  const r = detectDelays(mic, ref, sr, 5);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-heard');
});
console.log(`${n} passed total`);
