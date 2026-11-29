// node mic/echo.test.mjs — Echo killer: closed-loop simulation of phone mic + Bluetooth speaker
import assert from 'node:assert/strict';
import { EchoGuard } from './echo.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

// voice: syllables (~180 ms on, ~120 ms off) for `talk` frames, then silence
function voice(frames, talk, level = 0.12) {
  const v = new Float32Array(frames);
  let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  // uneven syllables like real speech: 80-250 ms on, 50-200 ms off, varying loudness
  for (let i = 0; i < talk;) {
    const on = 8 + (rnd() * 17) | 0, off = 5 + (rnd() * 15) | 0, lv = level * (0.5 + rnd() * 0.6);
    for (let k = 0; k < on && i < talk; k++, i++) v[i] = lv * (0.8 + 0.2 * Math.sin(k / 2));
    for (let k = 0; k < off && i < talk; k++, i++) v[i] = 0.004;
  }
  for (let i = talk; i < frames; i++) v[i] = 0.002; // room noise
  return v;
}
/** frame-level loop: mic = voice + coupling·out(delay); out = mic·gain·loopGain */
function simulate({ mode, delay = 25, coupling = 0.5, loopGain = 1.7, frames = 900, talk = 600, measured = 0 }) {
  const g = new EchoGuard(mode);
  if (measured) g.setDelayMs(measured);
  const v = voice(frames, talk), out = new Float32Array(frames), mic = new Float32Array(frames), gains = [];
  for (let i = 0; i < frames; i++) {
    const echo = i >= delay ? coupling * out[i - delay] : 0;
    mic[i] = Math.hypot(v[i], echo);
    const r = g.push(mic[i], i ? out[i - 1] : 0, i * 10);
    gains.push(r.gain);
    out[i] = Math.min(1, mic[i] * r.gain * loopGain);
  }
  return { g, v, out, mic, gains };
}
const energy = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return s; };

t('without the killer the echo keeps ringing after you stop', () => {
  const { out } = simulate({ mode: 'off' });
  assert.ok(energy(out, 650, 900) > 0.05, 'loop should sustain: ' + energy(out, 650, 900));
});
t('normal mode kills the tail after you stop talking', () => {
  const off = simulate({ mode: 'off' }), on = simulate({ mode: 'normal' });
  const a = energy(off.out, 650, 900), b = energy(on.out, 650, 900);
  assert.ok(b < a / 50, `tail ${b} vs ${a}`);
});
t('learns the round-trip delay by itself (250 ms)', () => {
  const { g } = simulate({ mode: 'normal', delay: 25 });
  assert.ok(Math.abs(g.delayMs - 250) <= 20, 'delay ' + g.delayMs);
  assert.ok(g.couplingDb !== null && g.couplingDb < 0, 'coupling ' + g.couplingDb);
});
const passRate = (r, min) => { let on = 0, tot = 0; for (let i = 100; i < 600; i++) if (r.v[i] > 0.05) { tot++; if (r.gains[i] >= min) on++; } return on / tot; };
t('your voice passes untouched with ordinary echo (loop at -10 dB)', () => {
  const p = passRate(simulate({ mode: 'normal', coupling: 0.2 }), 0.95);
  assert.ok(p > 0.95, 'pass ' + p);
});
t('...mostly with bad echo (loop at -5 dB)', () => {
  const p = passRate(simulate({ mode: 'normal', coupling: 0.33 }), 0.7);
  assert.ok(p > 0.8, 'pass ' + p);
});
t('...and still mostly with terrible echo (loop at -1.4 dB)', () => {
  const p = passRate(simulate({ mode: 'normal', coupling: 0.5 }), 0.5);
  assert.ok(p > 0.7, 'pass ' + p);
});
t('learns how loud the echo is (coupling) within ~2 dB', () => {
  for (const c of [0.2, 0.33, 0.5]) {
    const { g } = simulate({ mode: 'normal', coupling: c });
    assert.ok(Math.abs(g.couplingDb - 20 * Math.log10(c)) < 2.5, `${c}: ${g.couplingDb}`);
  }
});
t('bad-echo room: tail still killed', () => {
  const off = simulate({ mode: 'off', coupling: 0.33, loopGain: 2.9 }), on = simulate({ mode: 'normal', coupling: 0.33, loopGain: 2.9 });
  assert.ok(energy(on.out, 650, 900) < energy(off.out, 650, 900) / 20);
});
t('strong mode is at least as effective', () => {
  const nrm = simulate({ mode: 'normal', coupling: 0.8 }), str = simulate({ mode: 'strong', coupling: 0.8 });
  assert.ok(energy(str.out, 650, 900) <= energy(nrm.out, 650, 900) + 1e-9);
});
t('a measured delay is used right away', () => {
  const g = new EchoGuard('normal'); g.setDelayMs(300);
  assert.equal(g.delayMs, 300);
});
t('off mode never changes the sound', () => {
  const { gains } = simulate({ mode: 'off' });
  assert.ok(gains.every((x) => x === 1));
});
console.log(`\n${n} passed`);
