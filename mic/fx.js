// /mic/ live voice effects. Native Web Audio nodes only (no AudioWorklet), so it
// runs in Chrome, Firefox and Safari (iOS too) and in OfflineAudioContext.
//
//   const fx = createEffect(ctx, 'deep');
//   micChain.connect(fx.input); fx.output.connect(restOfChain);
//   ...later: micChain.disconnect(fx.input); fx.dispose();
//
// Every effect is loudness-matched to 'none' at speaking level and stays below
// clipping. fx.latencyMs is the average delay the effect adds to the voice.
// Echo safety (phone mic -> Bluetooth speaker): no effect has a long delay or
// a long feedback loop; the only tails are short reverbs (<= 1.5 s, <= 30% wet),
// tiny comb filters (< 10 ms) and one light, band-limited dub echo (Sound
// System: 375 ms, feedback 0.2, 17% wet, gone in about 1.5 s).

export const EFFECTS = [
  { id: 'none',       name: 'Natural',     group: 'Classic',   hint: 'Your real voice' },
  { id: 'deep',       name: 'Deep',        group: 'Classic',   hint: 'Low, giant voice' },
  { id: 'chipmunk',   name: 'Chipmunk',    group: 'Classic',   hint: 'High and squeaky' },
  { id: 'radio',      name: 'Radio',       group: 'Classic',   hint: 'Walkie-talkie crackle' },
  { id: 'stadium',    name: 'Stadium',     group: 'Classic',   hint: 'Big-room echo' },
  { id: 'robot',      name: 'Robot',       group: 'Classic',   hint: 'Big, deep machine' },
  { id: 'announcer',  name: 'Announcer',   group: 'Classic',   hint: 'Radio-host voice' },
  { id: 'monster',    name: 'Monster',     group: 'Creatures', hint: 'Huge and growly' },
  { id: 'alien',      name: 'Alien',       group: 'Creatures', hint: 'Wobbly sci-fi' },
  { id: 'ghost',      name: 'Ghost',       group: 'Creatures', hint: 'Airy and haunted' },
  { id: 'darklord',   name: 'Dark Lord',   group: 'Sci-fi',    hint: 'Deep villain' },
  { id: 'cyborg',     name: 'Cyborg',      group: 'Sci-fi',    hint: 'Metal and deep' },
  { id: 'spaceradio', name: 'Space radio', group: 'Sci-fi',    hint: 'Mission control' },
  { id: 'helium',     name: 'Helium',      group: 'Silly',     hint: 'Balloon voice' },
  { id: 'kid',        name: 'Little kid',  group: 'Silly',     hint: 'Small and bright' },
  { id: 'oldman',     name: 'Old man',     group: 'Silly',     hint: 'Shaky and thin' },
  { id: 'duck',       name: 'Duck',        group: 'Silly',     hint: 'Quack quack' },
  { id: 'selecta',    name: 'Selecta',     group: 'Vibes',     hint: 'Run the dance' },
  { id: 'soundsystem', name: 'Sound System', group: 'Vibes',    hint: 'Dancehall MC' },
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

function sawBuffer(ctx, up, win = PITCH_WIN) {
  return cached(ctx, 'saw' + (up ? 'U' : 'D') + win, () => {
    const len = Math.round(win * ctx.sampleRate);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const p = buf.getChannelData(0);
    for (let i = 0; i < len; i++) p[i] = up ? 1 - i / len : i / len;
    return buf;
  });
}
function fadeBuffer(ctx, win = PITCH_WIN) {
  return cached(ctx, 'fade' + win, () => {
    const len = Math.round(win * ctx.sampleRate);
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

// Transparent up to `knee`, then rounds peaks off smoothly so they never pass
// `ceiling`. Unlike softClipCurve it adds no gain at normal levels.
function limitCurve(ctx, knee = 0.7, ceiling = 0.97) {
  return cached(ctx, 'lim' + knee + ':' + ceiling, () => {
    const n = 4096, c = new Float32Array(n), room = ceiling - knee;
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1, a = Math.abs(x);
      c[i] = Math.sign(x) * (a <= knee ? a : knee + room * Math.tanh((a - knee) / room));
    }
    return c;
  });
}
function shaper(b, curve, oversample = '2x') {
  const w = b.keep(b.ctx.createWaveShaper());
  w.curve = curve; w.oversample = oversample;
  return w;
}
// Safety limiter at the end of hotter chains.
function limiter(b, knee, ceiling) { return shaper(b, limitCurve(b.ctx, knee, ceiling), 'none'); }

// Delay-line vibrato: delay time wobbles around `base` by +-`depth` seconds.
function vibrato(b, rate, depth, base = 0.006) {
  const d = b.delay(base, 0.05);
  const lfo = b.osc('sine', rate), amt = b.gain(depth);
  b.chain(lfo, amt, d.delayTime);
  lfo.start(b.ctx.currentTime);
  return { input: d, output: d, latencyMs: Math.round(base * 1000) };
}
// Amplitude wobble: gain swings between 1 - 2*depth and 1.
function tremolo(b, rate, depth) {
  const g = b.gain(1 - depth);
  const lfo = b.osc('sine', rate), amt = b.gain(depth);
  b.chain(lfo, amt, g.gain);
  lfo.start(b.ctx.currentTime);
  return g;
}
// Short feedback comb (metallic ring). `sec` stays < 10 ms, so it is a tone,
// never an audible echo.
function comb(b, sec, feedback, wet) {
  const input = b.gain(1), output = b.gain(1);
  const d = b.delay(sec, 0.05), fb = b.gain(feedback), w = b.gain(wet);
  input.connect(output);
  input.connect(d); d.connect(fb); fb.connect(d); d.connect(w); w.connect(output);
  return { input, output };
}
// Pitch shift -> tone chain -> loudness trim -> safety limiter.
function pitched(b, semis, chain, trim) {
  const ps = pitchShifter(b, semis);
  const out = b.gain(1);
  b.chain(ps.output, ...chain, b.gain(trim), limiter(b), out);
  return { input: ps.input, output: out, latencyMs: ps.latencyMs };
}

// Asymmetric "vocal fry" grit for Selecta. Three parts:
//  - a soft dead zone (x^3 / (x^2 + t^2)) keeps low-level mic noise out of the
//    rasp, so it gates itself in silence and adds crossover-style crackle;
//  - a bias before tanh makes the two halves clip at different levels, which
//    adds even harmonics (tube-like) on top of the odd ones;
//  - minus f(0), so digital silence stays exactly silent.
function raspCurve(ctx) {
  return cached(ctx, 'rasp', () => {
    const n = 4097, c = new Float32Array(n), t = RASP.gate, k = 2.6, bias = 0.3;
    const f = (x) => Math.tanh(k * (x * x * x / (x * x + t * t) + bias)) - Math.tanh(k * bias);
    const norm = Math.max(Math.abs(f(1)), Math.abs(f(-1)));
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = f(x) / norm; }
    return c;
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
  // Radio, Space radio, Robot and Cyborg shift pitch too, so they sound like
  // someone else and not just like you through a filter.
  radio(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, 3);                // lighter walkie-talkie voice
    const hp1 = b.biquad('highpass', 400, 0.707), hp2 = b.biquad('highpass', 400, 0.707);
    const honk = b.biquad('peaking', 1700, 1.1, 4);
    const lp1 = b.biquad('lowpass', 3000, 0.707), lp2 = b.biquad('lowpass', 3000, 0.707);
    const drive = b.gain(2.6);
    const shaper = b.keep(ctx.createWaveShaper());
    shaper.curve = softClipCurve(ctx, 2); shaper.oversample = '2x';
    const output = b.gain(TRIM.radio);
    b.chain(ps.output, hp1, hp2, honk, lp1, lp2, drive, shaper, output);
    // barely-there hiss (about -56 dBFS)
    const hiss = b.source(noiseBuffer(ctx));
    const hissBand = b.biquad('bandpass', 4000, 0.6);
    const hissGain = b.gain(0.0016);
    b.chain(hiss, hissBand, hissGain, output);
    hiss.start(ctx.currentTime);
    return { input: ps.input, output, latencyMs: ps.latencyMs };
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
    const ps = pitchShifter(b, -5);               // deeper, bigger machine
    const input = ps.output;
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
    const pre = b.gain(1.2 * TRIM.robot);
    const clip = b.keep(ctx.createWaveShaper());
    clip.curve = softClipCurve(ctx, 1.5, 0.92); clip.oversample = '2x';
    const output = b.gain(1);
    sum.connect(pre); combWet.connect(pre); pre.connect(clip); clip.connect(output);
    carrier.start(ctx.currentTime);
    return { input: ps.input, output, latencyMs: ps.latencyMs };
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
  // ---- Creatures ----
  monster(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, -9);
    const body = b.biquad('lowshelf', 200, 0.707, 4);
    const mud = b.biquad('peaking', 350, 1, -2);
    // grit: a parallel soft-clipped copy, darkened, under the clean voice
    const drive = b.gain(3), grit = shaper(b, softClipCurve(ctx, 2.5, 0.5)), gritTone = b.biquad('lowpass', 2500, 0.707), gritMix = b.gain(0.35);
    const sum = b.gain(1);
    b.chain(ps.output, body, mud, sum);
    b.chain(mud, drive, grit, gritTone, gritMix, sum);
    const trim = b.gain(TRIM.monster), lim = limiter(b), out = b.gain(1);
    b.chain(sum, trim, lim, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs };
  },
  alien(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, 4);
    const vib = vibrato(b, 3.2, 0.0018);            // slow wobble, about +-0.6 semitone
    const input = ps.input;
    ps.output.connect(vib.input);
    const sum = b.gain(1), dry = b.gain(0.85);
    vib.output.connect(dry); dry.connect(sum);
    const ring = b.gain(0), carrier = b.osc('sine', 440), ringMix = b.gain(0.3);
    carrier.connect(ring.gain); vib.output.connect(ring); ring.connect(ringMix); ringMix.connect(sum);
    carrier.start(ctx.currentTime);
    const air = b.biquad('highshelf', 4000, 0.707, 2);
    const trim = b.gain(TRIM.alien), lim = limiter(b), out = b.gain(1);
    b.chain(sum, air, trim, lim, out);
    return { input, output: out, latencyMs: ps.latencyMs + vib.latencyMs };
  },
  ghost(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, 2);
    const hp = b.biquad('highpass', 220, 0.707);
    const airy = b.biquad('highshelf', 3500, 0.707, 3);
    const trem = tremolo(b, 3, 0.12);
    const sum = b.gain(1);
    b.chain(ps.output, hp, airy, trem);
    const dry = b.gain(0.9);
    b.chain(trem, dry, sum);
    // short, diffuse room: 1.2 s, about 28% wet, no pre-delay echo
    const conv = b.keep(ctx.createConvolver());
    conv.normalize = true; conv.buffer = hallImpulse(ctx, 1.2);
    const wetTone = b.biquad('lowpass', 5000, 0.707), wet = b.gain(0.28);
    b.chain(trem, conv, wetTone, wet, sum);
    const trim = b.gain(TRIM.ghost), lim = limiter(b), out = b.gain(1);
    b.chain(sum, trim, lim, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs };
  },
  // ---- Sci-fi ----
  darklord(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, -6);
    const hp = b.biquad('highpass', 80, 0.707);
    const mask1 = b.biquad('peaking', 450, 2, 5), mask2 = b.biquad('peaking', 2000, 2.2, 4);
    const lp = b.biquad('lowpass', 4500, 0.707);
    const drive = b.gain(1.6), dist = shaper(b, softClipCurve(ctx, 1.4, 0.8));
    const metal = comb(b, 0.0035, 0.3, 0.3);
    const trim = b.gain(TRIM.darklord), lim = limiter(b), out = b.gain(1);
    b.chain(ps.output, hp, mask1, mask2, lp, drive, dist, metal.input);
    b.chain(metal.output, trim, lim, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs };
  },
  cyborg(b) {
    const ps = pitchShifter(b, -6);
    const metal = comb(b, 0.006, 0.5, 0.45);
    const clarity = b.biquad('peaking', 2500, 1, 2);
    const trim = b.gain(TRIM.cyborg), lim = limiter(b), out = b.gain(1);
    b.chain(ps.output, metal.input);
    b.chain(metal.output, clarity, trim, lim, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs };
  },
  spaceradio(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, 2);
    const hp1 = b.biquad('highpass', 500, 0.707), hp2 = b.biquad('highpass', 500, 0.707);
    const lp1 = b.biquad('lowpass', 2800, 0.707), lp2 = b.biquad('lowpass', 2800, 0.707);
    const mid = b.biquad('peaking', 1400, 1, 3);
    const drive = b.gain(3), sat = shaper(b, softClipCurve(ctx, 2.2));
    const output = b.gain(TRIM.spaceradio);
    b.chain(ps.output, hp1, hp2, mid, lp1, lp2, drive, sat, output);
    // quiet static bed (about -46 dBFS), band-limited like the voice
    const hiss = b.source(noiseBuffer(ctx));
    const band = b.biquad('bandpass', 1800, 0.8), hissGain = b.gain(0.006);
    b.chain(hiss, band, hissGain, output);
    hiss.start(ctx.currentTime);
    return { input: ps.input, output, latencyMs: ps.latencyMs };
  },
  // ---- Silly ----
  helium(b) {
    return pitched(b, 9, [b.biquad('highshelf', 6000, 0.707, -4)], TRIM.helium);
  },
  kid(b) {
    return pitched(b, 5, [b.biquad('highshelf', 2800, 0.707, 3), b.biquad('lowshelf', 200, 0.707, -3)], TRIM.kid);
  },
  oldman(b) {
    const ps = pitchShifter(b, -2);
    const vib = vibrato(b, 6, 0.00025, 0.003);     // fast, subtle shake
    const trem = tremolo(b, 6, 0.1);
    const thin = b.biquad('highpass', 160, 0.707), dull = b.biquad('lowpass', 6500, 0.707);
    const trim = b.gain(TRIM.oldman), lim = limiter(b), out = b.gain(1);
    b.chain(ps.output, vib.input); b.chain(vib.output, thin, dull, trem, trim, lim, out);
    return { input: ps.input, output: out, latencyMs: ps.latencyMs + vib.latencyMs };
  },
  duck(b) {
    return pitched(b, 7, [
      b.biquad('highpass', 450, 0.9), b.biquad('lowpass', 3800, 0.9),
      b.biquad('peaking', 1500, 3, 7), b.biquad('peaking', 900, 1, -3),
    ], TRIM.duck);
  },
  // ---- Vibes ----
  // Selecta: a dancehall deejay on a big sound-system mic. Deep (-4 semitones,
  // still natural), chesty, forward and very raspy, but completely dry: no
  // echo or reverb, so the words (and the accent) stay clear.
  selecta(b) {
    const { ctx } = b;
    const ps = pitchShifter(b, -4);
    const rumble = b.biquad('highpass', 75, 0.707);
    const body = b.biquad('lowshelf', 140, 0.707, 5);
    const chest = b.biquad('peaking', 240, 1.2, 3);
    const mud = b.biquad('peaking', 520, 1.1, -3);
    const bite = b.biquad('peaking', 2600, 0.9, 4);
    const top = b.biquad('lowpass', 9000, 0.707);
    const sum = b.gain(1);
    b.chain(ps.output, rumble, body, chest, mud, bite, top, sum);
    // rasp: band-passed copy driven hard through the asymmetric shaper, under
    // the clean voice. No noise source, so it is silent when you are.
    const rHp = b.biquad('highpass', 600, 0.707), rLp = b.biquad('lowpass', 4000, 0.707);
    const rDrive = b.gain(RASP.drive), rClip = shaper(b, raspCurve(ctx), '4x');
    const rDc = b.biquad('highpass', 350, 0.707), rFizz = b.biquad('lowpass', 5000, 0.707);
    const rMix = b.gain(RASP.mix);
    b.chain(mud, rHp, rLp, rDrive, rClip, rDc, rFizz, rMix, sum);
    // hot mic channel: fast, punchy compression
    const comp = b.keep(ctx.createDynamicsCompressor());
    comp.threshold.value = -20; comp.knee.value = 6; comp.ratio.value = 4;
    comp.attack.value = 0.003; comp.release.value = 0.12;
    const trim = b.gain(TRIM.selecta), lim = limiter(b), out = b.gain(1);
    b.chain(sum, comp, trim, lim, out);
    // pitch shifter + DynamicsCompressor look-ahead (~6 ms in Chromium)
    return { input: ps.input, output: out, latencyMs: ps.latencyMs + 6 };
  },
  // An MC on a big reggae sound system: warm deep low end, a little presence,
  // punchy compression, gentle tube-ish warmth and a light dub echo.
  soundsystem(b) {
    const { ctx } = b;
    const input = b.gain(1);
    const rumble = b.biquad('highpass', 70, 0.707);
    const bass = b.biquad('lowshelf', 110, 0.707, 6);
    const presence = b.biquad('peaking', 2800, 0.9, 2.5);
    const harsh = b.biquad('peaking', 7000, 1, -3);
    const comp = b.keep(ctx.createDynamicsCompressor());
    comp.threshold.value = -20; comp.knee.value = 8; comp.ratio.value = 3.5;
    comp.attack.value = 0.004; comp.release.value = 0.15;
    const drive = b.gain(1), warmth = shaper(b, softClipCurve(ctx, 1.2, 0.9));
    const sum = b.gain(1);
    b.chain(input, rumble, bass, presence, harsh, comp, drive, warmth, sum);
    // dub echo: band-limited (250 Hz..2.5 kHz) feedback, never self-oscillating
    const send = b.biquad('highpass', 250, 0.707);
    const dl = b.delay(0.375, 1);
    const fbLp = b.biquad('lowpass', 2500, 0.707), fbHp = b.biquad('highpass', 250, 0.707);
    const fb = b.gain(0.2), wet = b.gain(0.17);
    b.chain(warmth, send, dl, fbLp, fbHp, fb, dl);
    b.chain(fbHp, wet, sum);
    const trim = b.gain(TRIM.soundsystem), lim = limiter(b), out = b.gain(1);
    b.chain(sum, trim, lim, out);
    // DynamicsCompressor look-ahead (~6 ms in Chromium); the echo is not counted.
    return { input, output: out, latencyMs: 6 };
  },
};

// Output trims that match each new voice's loudness to Natural (measured).
const TRIM = {
  radio: 0.41, robot: 0.82, monster: 0.75, alien: 1.32, ghost: 1.6, darklord: 0.48, cyborg: 1.05, spaceradio: 0.36,
  helium: 1.22, kid: 1.1, oldman: 1.4, duck: 1.55, soundsystem: 0.58, selecta: 0.92,
};

// Selecta rasp branch: drive into the shaper, and its level under the clean voice.
const RASP = { drive: 10, mix: 0.3, gate: 0.05 };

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

// ---- live pitch control (use on top of any effect) ---------------------------
//   const fx = createEffect(ctx, 'robot');
//   const pitch = createPitch(ctx);
//   mic.connect(fx.input); fx.output.connect(pitch.input); pitch.output.connect(rest);
//   slider.oninput = () => pitch.setSemitones(+slider.value);   // -12..+12, live
//   total delay = fx.latencyMs + pitch.latencyMs
//
// One Jungle shifter whose two delay lines follow a rising sawtooth:
//   delay(t) = base + g * saw(t),  saw: 0 -> 1 every LIVE_WIN seconds
// g > 0 (base 0) bends the pitch down, g < 0 (base = -g) bends it up, and the
// pitch ratio is 1 - g / LIVE_WIN. Both g and base glide over ~50 ms with the
// same time constant, so changes (even from up to down) are smooth and the delay
// never goes negative: no clicks, no node rebuilds. At 0 a zero-latency dry path
// is crossfaded in instead, so an untouched slider adds no delay at all.
const LIVE_WIN = 0.07;   // shorter window than the presets: max ~35 ms delay at +12
const LIVE_TAU = 0.015;  // glide time constant: a change is ~96% done in 50 ms

// Loudness trim for the wet path. Near 0 semitones the two crossfaded lines are
// almost in phase and partly cancel (about -1.5 dB at +-1); further out they
// average out. Measured over voices from 92 to 233 Hz, interpolated by |n|.
function liveTrim(n) {
  const a = Math.min(12, Math.abs(n));
  const T = [[0, 1.19], [1, 1.19], [2, 1.12], [3, 1.03], [4, 1.03], [12, 1]];
  for (let i = 1; i < T.length; i++) {
    if (a <= T[i][0]) { const [x0, y0] = T[i - 1], [x1, y1] = T[i]; return y0 + (y1 - y0) * (a - x0) / (x1 - x0); }
  }
  return 1;
}

export function createPitch(ctx) {
  const b = builder(ctx);
  const input = b.gain(1), output = b.gain(1);
  const dry = b.gain(1), wet = b.gain(0), trim = b.gain(1);
  input.connect(dry); dry.connect(output);
  const lim = limiter(b);
  wet.connect(trim); trim.connect(lim); lim.connect(output);
  const lines = [];
  const t0 = ctx.currentTime + 0.02;
  for (let k = 0; k < 2; k++) {
    const mod = b.source(sawBuffer(ctx, false, LIVE_WIN));   // rising 0 -> 1
    const depth = b.gain(0);
    const dl = b.delay(0, 0.2);
    mod.connect(depth); depth.connect(dl.delayTime);
    const fade = b.source(fadeBuffer(ctx, LIVE_WIN));
    const mix = b.gain(0);
    fade.connect(mix.gain);
    input.connect(dl); dl.connect(mix); mix.connect(wet);
    const start = t0 + k * LIVE_WIN / 2;
    mod.start(start); fade.start(start);
    lines.push({ depth: depth.gain, base: dl.delayTime });
  }

  let semis = 0, disposed = false;
  const g = (n) => (1 - Math.pow(2, n / 12)) * LIVE_WIN;
  // Every change glides with setTargetAtTime (no cancelScheduledValues: that
  // makes Chrome glitch when it cuts a running ramp). All params share one time
  // constant, so g and base move in lockstep and the delay never goes negative.
  function glide(p, v, t, jump) {
    if (jump) p.setValueAtTime(v, t);
    else p.setTargetAtTime(v, t, LIVE_TAU);
  }
  let zeroSince = -Infinity; // when the dry path last took over

  function setSemitones(n) {
    if (disposed) return;
    n = Number(n);
    if (!Number.isFinite(n)) return;
    n = Math.max(-12, Math.min(12, n));
    if (Math.abs(n) < 0.05) n = 0;
    if (n === semis) return;
    const t = ctx.currentTime, was = semis;
    semis = n;
    if (n === 0) {
      // crossfade back to the dry path; the shifter keeps its last setting
      glide(dry.gain, 1, t); glide(wet.gain, 0, t);
      zeroSince = t;
      return;
    }
    // From 0 the wet path is silent, so the shifter can jump to its setting.
    const jump = was === 0 && t - zeroSince > 0.25;
    const gv = g(n);
    for (const L of lines) { glide(L.depth, gv, t, jump); glide(L.base, Math.max(0, -gv), t, jump); }
    glide(trim.gain, liveTrim(n), t, jump);
    if (was === 0) { glide(dry.gain, 0, t); glide(wet.gain, 1, t); }
  }

  return {
    input, output, setSemitones,
    get semitones() { return semis; },
    // average delay of the shifter (|g| / 2); 0 on the dry path
    get latencyMs() { return semis === 0 ? 0 : Math.round(Math.abs(g(semis)) / 2 * 1000); },
    dispose() { if (disposed) return; disposed = true; b.dispose(); },
  };
}
