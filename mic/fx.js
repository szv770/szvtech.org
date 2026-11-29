// /mic/ live voice effects. Native Web Audio nodes only (no AudioWorklet), so it
// runs in Chrome, Firefox and Safari (iOS too) and in OfflineAudioContext.
//
//   const fx = createEffect(ctx, 'deep');
//   micChain.connect(fx.input); fx.output.connect(restOfChain);
//   ...later: micChain.disconnect(fx.input); fx.dispose();
//
// Every effect is loudness-matched to 'none' at speaking level and stays below
// clipping. fx.latencyMs is the average delay the effect adds to the voice.

export const EFFECTS = [
  { id: 'none',      name: 'Natural',   hint: 'Your real voice' },
  { id: 'deep',      name: 'Deep',      hint: 'Low, giant voice' },
  { id: 'chipmunk',  name: 'Chipmunk',  hint: 'High and squeaky' },
  { id: 'radio',     name: 'Radio',     hint: 'Walkie-talkie crackle' },
  { id: 'stadium',   name: 'Stadium',   hint: 'Big-room echo' },
  { id: 'robot',     name: 'Robot',     hint: 'Machine voice' },
  { id: 'announcer', name: 'Announcer', hint: 'Radio-host voice' },
];

// Per-context cache of generated buffers (saw/fade shapes, noise, impulses).
const bufCache = new WeakMap();
function cached(ctx, key, make) {
  let m = bufCache.get(ctx);
  if (!m) { m = new Map(); bufCache.set(ctx, m); }
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}

// ---- tiny builder that remembers every node so dispose() can undo it all ----
function builder(ctx) {
  const nodes = [];
  const sources = [];
  const b = {
    ctx,
    keep(n) { nodes.push(n); return n; },
    gain(v = 1) { const g = ctx.createGain(); g.gain.value = v; return b.keep(g); },
    biquad(type, freq, q = 0.707, gainDb = 0) {
      const f = ctx.createBiquadFilter();
      f.type = type; f.frequency.value = freq; f.Q.value = q; f.gain.value = gainDb;
      return b.keep(f);
    },
    delay(sec, max = 1) { const d = ctx.createDelay(max); d.delayTime.value = sec; return b.keep(d); },
    source(buffer, loop = true) {
      const s = ctx.createBufferSource(); s.buffer = buffer; s.loop = loop;
      sources.push(s); return b.keep(s);
    },
    osc(type, freq) {
      const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq;
      sources.push(o); return b.keep(o);
    },
    chain(...list) { for (let i = 0; i < list.length - 1; i++) list[i].connect(list[i + 1]); return list[list.length - 1]; },
    dispose() {
      for (const s of sources) { try { s.stop(); } catch (_) { /* never started / already stopped */ } }
      for (const n of nodes) { try { n.disconnect(); } catch (_) { /* fine */ } }
      nodes.length = 0; sources.length = 0;
    },
  };
  return b;
}

// ---- pitch shifter: the classic "Jungle" modulated-delay technique ----------
// Two delay lines whose delay time follows a sawtooth (ramp up = pitch down,
// ramp down = pitch up). Each line is faded in/out with an equal-power window,
// offset by half a window, so the jump at the end of each ramp is never heard.
const PITCH_WIN = 0.1; // seconds per sawtooth cycle

function sawBuffer(ctx, up) {
  return cached(ctx, 'saw' + (up ? 'U' : 'D'), () => {
    const len = Math.round(PITCH_WIN * ctx.sampleRate);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const p = buf.getChannelData(0);
    for (let i = 0; i < len; i++) p[i] = up ? 1 - i / len : i / len;
    return buf;
  });
}
function fadeBuffer(ctx) {
  return cached(ctx, 'fade', () => {
    const len = Math.round(PITCH_WIN * ctx.sampleRate);
    const half = len / 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const p = buf.getChannelData(0);
    for (let i = 0; i < len; i++) p[i] = i < half ? Math.sqrt(i / half) : Math.sqrt(Math.max(0, 1 - (i - half) / half));
    return buf;
  });
}

function pitchShifter(b, semitones) {
  const { ctx } = b;
  const ratio = Math.pow(2, semitones / 12);
  const up = ratio > 1;
  const depth = Math.abs(ratio - 1) * PITCH_WIN; // max delay of the ramp (s)
  const input = b.gain(1);
  const output = b.gain(1);
  const t = ctx.currentTime + 0.02;
  for (let k = 0; k < 2; k++) {
    const mod = b.source(sawBuffer(ctx, up));
    const modDepth = b.gain(depth);
    const dl = b.delay(0, 0.5);
    mod.connect(modDepth); modDepth.connect(dl.delayTime);
    const fade = b.source(fadeBuffer(ctx));
    const mix = b.gain(0);
    fade.connect(mix.gain);
    input.connect(dl); dl.connect(mix); mix.connect(output);
    const start = t + k * PITCH_WIN / 2;
    mod.start(start); fade.start(start);
  }
  return { input, output, latencyMs: Math.round(depth / 2 * 1000) };
}

// ---- helpers ----------------------------------------------------------------
function noiseBuffer(ctx) {
  return cached(ctx, 'noise', () => {
    const len = Math.round(2 * ctx.sampleRate);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const p = buf.getChannelData(0);
    for (let i = 0; i < len; i++) p[i] = Math.random() * 2 - 1;
    return buf;
  });
}
function softClipCurve(ctx, k, ceiling = 1) {
  return cached(ctx, 'clip' + k + ':' + ceiling, () => {
    const n = 2048, c = new Float32Array(n), norm = Math.tanh(k) / ceiling;
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(k * x) / norm; }
    return c;
  });
}
function hallImpulse(ctx, seconds) {
  return cached(ctx, 'hall' + seconds, () => {
    const sr = ctx.sampleRate, len = Math.round(seconds * sr), pre = Math.round(0.022 * sr);
    const buf = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const p = buf.getChannelData(ch);
      let y = 0;
      for (let i = pre; i < len; i++) {
        const t = (i - pre) / sr, f = (i - pre) / (len - pre);
        const env = Math.pow(10, -3 * t / seconds);        // -60 dB over `seconds`
        const c = 0.75 - 0.6 * f;                          // tail gets darker
        y += c * ((Math.random() * 2 - 1) - y);
        const fadeIn = Math.min(1, t / 0.012), fadeOut = Math.min(1, (len - i) / (0.06 * sr));
        p[i] = y * env * fadeIn * fadeOut;
      }
      // a few early reflections, slightly different per side
      const taps = ch ? [0.031, 0.047, 0.066, 0.083] : [0.027, 0.041, 0.059, 0.078];
      taps.forEach((s, j) => { const i = Math.round(s * sr); if (i < len) p[i] += (ch ? -1 : 1) * 0.5 / (j + 1); });
    }
    return buf;
  });
}

// ---- the effects ------------------------------------------------------------
const BUILD = {
  deep(b) {
    const ps = pitchShifter(b, -5);
    const warm = b.biquad('lowshelf', 180, 0.707, 2);
    const out = b.gain(0.95);
    b.chain(ps.output, warm, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs };
  },
  chipmunk(b) {
    const ps = pitchShifter(b, 6);
    const tame = b.biquad('highshelf', 6000, 0.707, -3);
    const out = b.gain(1.02);
    b.chain(ps.output, tame, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs };
  },
  radio(b) {
    const { ctx } = b;
    const input = b.gain(1);
    const hp1 = b.biquad('highpass', 400, 0.707), hp2 = b.biquad('highpass', 400, 0.707);
    const honk = b.biquad('peaking', 1700, 1.1, 4);
    const lp1 = b.biquad('lowpass', 3000, 0.707), lp2 = b.biquad('lowpass', 3000, 0.707);
    const drive = b.gain(2.6);
    const shaper = b.keep(ctx.createWaveShaper());
    shaper.curve = softClipCurve(ctx, 2); shaper.oversample = '2x';
    const output = b.gain(0.44);
    b.chain(input, hp1, hp2, honk, lp1, lp2, drive, shaper, output);
    // barely-there hiss (about -56 dBFS)
    const hiss = b.source(noiseBuffer(ctx));
    const hissBand = b.biquad('bandpass', 4000, 0.6);
    const hissGain = b.gain(0.0016);
    b.chain(hiss, hissBand, hissGain, output);
    hiss.start(ctx.currentTime);
    return { input, output, latencyMs: 0 };
  },
  stadium(b) {
    const { ctx } = b;
    const input = b.gain(1);
    const output = b.gain(1);
    const dry = b.gain(0.9);
    const preHp = b.biquad('highpass', 180, 0.707);
    const conv = b.keep(ctx.createConvolver());
    conv.normalize = true;
    conv.buffer = hallImpulse(ctx, 2.2);
    const wet = b.gain(0.35);
    b.chain(input, dry, output);
    b.chain(input, preHp, conv, wet, output);
    return { input, output, latencyMs: 0 };
  },
  robot(b) {
    const { ctx } = b;
    const input = b.gain(1);
    const ring = b.gain(0);                       // gain driven by the carrier = ring mod
    const carrier = b.osc('sine', 60);
    carrier.connect(ring.gain);
    input.connect(ring);
    const dryBit = b.gain(0.18);                  // a touch of dry keeps words clear
    input.connect(dryBit);
    const sum = b.gain(1);
    ring.connect(sum); dryBit.connect(sum);
    const comb = b.delay(0.008, 0.05);
    const fb = b.gain(0.45);
    const combWet = b.gain(0.6);
    sum.connect(comb); comb.connect(fb); fb.connect(comb); comb.connect(combWet);
    // soft limiter: comb resonances can spike, so round them off below 0.92
    const pre = b.gain(1.2);
    const clip = b.keep(ctx.createWaveShaper());
    clip.curve = softClipCurve(ctx, 1.5, 0.92); clip.oversample = '2x';
    const output = b.gain(1);
    sum.connect(pre); combWet.connect(pre); pre.connect(clip); clip.connect(output);
    carrier.start(ctx.currentTime);
    return { input, output, latencyMs: 0 };
  },
  announcer(b) {
    const { ctx } = b;
    const input = b.gain(1);
    const shelf = b.biquad('lowshelf', 150, 0.707, 4);
    const presence = b.biquad('peaking', 3000, 0.9, 3);
    const comp = b.keep(ctx.createDynamicsCompressor());
    comp.threshold.value = -22; comp.knee.value = 10; comp.ratio.value = 3;
    comp.attack.value = 0.005; comp.release.value = 0.2;
    const makeup = b.gain(0.78);
    const output = b.gain(1);
    b.chain(input, shelf, presence, comp, makeup, output);
    const slap = b.delay(0.09, 0.2);
    const slapTone = b.biquad('lowpass', 4500, 0.707);
    const slapGain = b.gain(0.2);                 // about -14 dB
    b.chain(makeup, slap, slapTone, slapGain, output);
    // DynamicsCompressor has ~6 ms look-ahead in Chromium.
    return { input, output, latencyMs: 6 };
  },
};

export function createEffect(ctx, id) {
  const b = builder(ctx);
  let fx;
  if (BUILD[id]) fx = BUILD[id](b);
  else { const g = b.gain(1); fx = { input: g, output: g, latencyMs: 0 }; }
  let disposed = false;
  return {
    input: fx.input,
    output: fx.output,
    latencyMs: fx.latencyMs,
    dispose() { if (disposed) return; disposed = true; b.dispose(); },
  };
}
