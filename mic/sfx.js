// /mic/ sound buttons. Everything is synthesized live (oscillators, noise,
// envelopes); no audio files. Works with AudioContext and OfflineAudioContext.
//
//   const h = playSound(ctx, masterOut, 'airhorn');  // -> { duration, stop() }
//
// Each sound is levelled to peak around -3 dBFS. Overlapping plays are fine.

export const TEST_ID = 'test';

export const SOUNDS = [
  { id: 'chime',    name: 'Ding-dong',    label: 'DONG' },
  { id: 'airhorn',  name: 'Air horn',     label: 'HORN' },
  { id: 'applause', name: 'Applause',     label: 'CLAP' },
  { id: 'drumroll', name: 'Drum roll',    label: 'ROLL' },
  { id: 'rimshot',  name: 'Ba-dum-tss',   label: 'TSS' },
  { id: 'tada',     name: 'Ta-da!',       label: 'TADA' },
  { id: 'buzzer',   name: 'Wrong answer', label: 'BZZT' },
  { id: 'ding',     name: 'Right answer', label: 'DING' },
  { id: 'test',     name: 'Speaker test', label: 'TEST' },
  { id: 'dubsiren', name: 'Dub siren',    label: 'SIREN' },
  { id: 'rewind',   name: 'Rewind',       label: 'REWIND' },
  { id: 'bighorn',  name: 'Big tune',     label: 'BIGTUNE' },
];

// ---- cached buffers ---------------------------------------------------------
const cache = new WeakMap();
function cached(ctx, key, make) {
  let m = cache.get(ctx);
  if (!m) { m = new Map(); cache.set(ctx, m); }
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}
function noiseBuf(ctx) {
  return cached(ctx, 'noise', () => {
    const len = Math.round(2 * ctx.sampleRate);
    const b = ctx.createBuffer(1, len, ctx.sampleRate);
    const p = b.getChannelData(0);
    for (let i = 0; i < len; i++) p[i] = Math.random() * 2 - 1;
    return b;
  });
}
function curve(ctx, k) {
  return cached(ctx, 'tanh' + k, () => {
    const n = 2048, c = new Float32Array(n), norm = Math.tanh(k);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(k * x) / norm; }
    return c;
  });
}
// one snare-roll cycle: two strokes (alternating hands, second slightly softer)
function rollEnvBuf(ctx, period) {
  return cached(ctx, 'roll' + period, () => {
    const sr = ctx.sampleRate, half = Math.round(period * sr), len = half * 2;
    const b = ctx.createBuffer(1, len, sr);
    const p = b.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const j = i % half, amp = i < half ? 1 : 0.82;
      const att = Math.min(1, j / (0.0008 * sr));
      p[i] = amp * att * Math.exp(-j / (0.011 * sr));
    }
    return b;
  });
}

// ---- per-playback voice: tracks nodes, gives a fade bus for stop() ----------
function voice(ctx, dest, level) {
  const t0 = ctx.currentTime + 0.015;
  const fade = ctx.createGain(); fade.gain.value = 1; fade.connect(dest);
  const out = ctx.createGain(); out.gain.value = level; out.connect(fade);
  const nodes = [fade, out], sources = [];
  const v = {
    ctx, t0, out, fade, nodes, sources,
    keep(n) { nodes.push(n); return n; },
    gain(val = 0) { const g = ctx.createGain(); g.gain.value = val; return v.keep(g); },
    filter(type, f, q = 0.707, db = 0) {
      const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = q; n.gain.value = db; return v.keep(n);
    },
    osc(type, f, start, stop) {
      const o = ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, start);
      o.start(start); o.stop(stop); sources.push(o); return v.keep(o);
    },
    noise(start, stop, offset) {
      const s = ctx.createBufferSource(); s.buffer = noiseBuf(ctx); s.loop = true;
      s.start(start, offset == null ? Math.random() * 1.5 : offset); s.stop(stop);
      sources.push(s); return v.keep(s);
    },
    buffer(buf, start, stop, loop = false) {
      const s = ctx.createBufferSource(); s.buffer = buf; s.loop = loop;
      s.start(start); if (stop != null) s.stop(stop); sources.push(s); return v.keep(s);
    },
    delay(sec, max = 1) { const d = ctx.createDelay(max); d.delayTime.value = sec; return v.keep(d); },
    shaper(k) { const w = ctx.createWaveShaper(); w.curve = curve(ctx, k); w.oversample = '2x'; return v.keep(w); },
    panner(pan) {
      if (!ctx.createStereoPanner) return v.gain(1);
      const p = ctx.createStereoPanner(); p.pan.value = pan; return v.keep(p);
    },
  };
  return v;
}

// percussive envelope: 0 -> peak in `a`, exponential-ish decay to silence at t+dur
function perc(param, t, a, peak, dur) {
  param.setValueAtTime(0, t);
  param.linearRampToValueAtTime(peak, t + a);
  param.exponentialRampToValueAtTime(Math.max(peak * 0.0005, 1e-5), t + dur);
  param.linearRampToValueAtTime(0, t + dur + 0.01);
}
// flat envelope with smooth ends
function hold(param, t, a, peak, end, r) {
  param.setValueAtTime(0, t);
  param.linearRampToValueAtTime(peak, t + a);
  param.setValueAtTime(peak, end - r);
  param.linearRampToValueAtTime(0, end);
}

// bell/chime note: sum of sine partials [ratio, amp, decaySeconds]
function bell(v, dest, f, t, amp, partials) {
  let end = t;
  for (const [ratio, a, d] of partials) {
    const o = v.osc('sine', f * ratio, t, t + d + 0.05);
    const g = v.gain(0);
    perc(g.gain, t, 0.004, amp * a, d);
    o.connect(g); g.connect(dest);
    end = Math.max(end, t + d + 0.05);
  }
  return end;
}
const TUBULAR = [[1, 1, 1.7], [2, 0.32, 1.0], [3, 0.16, 0.6], [4.16, 0.09, 0.4], [5.43, 0.05, 0.28], [0.5, 0.1, 1.9]];
const GLASS = [[1, 1, 1.1], [2, 0.25, 0.6], [3, 0.1, 0.35], [4.07, 0.06, 0.2]];
const SOFT = [[1, 1, 0.8], [2, 0.12, 0.4], [3, 0.04, 0.25]];

// drums
function snare(v, dest, t, amp) {
  const n = v.noise(t, t + 0.3);
  const hp = v.filter('highpass', 1300), bp = v.filter('peaking', 3500, 0.8, 4);
  const g = v.gain(0); perc(g.gain, t, 0.001, amp, 0.22);
  n.connect(hp); hp.connect(bp); bp.connect(g); g.connect(dest);
  const o = v.osc('triangle', 240, t, t + 0.2);
  o.frequency.exponentialRampToValueAtTime(175, t + 0.08);
  const og = v.gain(0); perc(og.gain, t, 0.001, amp * 0.8, 0.14);
  o.connect(og); og.connect(dest);
}
function tom(v, dest, t, f0, f1, amp) {
  const o = v.osc('sine', f0, t, t + 0.5);
  o.frequency.exponentialRampToValueAtTime(f1, t + 0.25);
  const g = v.gain(0); perc(g.gain, t, 0.002, amp, 0.42);
  o.connect(g); g.connect(dest);
  const n = v.noise(t, t + 0.06);
  const lp = v.filter('lowpass', 2500);
  const ng = v.gain(0); perc(ng.gain, t, 0.001, amp * 0.25, 0.04);
  n.connect(lp); lp.connect(ng); ng.connect(dest);
}
function kick(v, dest, t, amp) {
  const o = v.osc('sine', 130, t, t + 0.45);
  o.frequency.exponentialRampToValueAtTime(48, t + 0.12);
  const g = v.gain(0); perc(g.gain, t, 0.002, amp, 0.4);
  o.connect(g); g.connect(dest);
}
// cymbal: noise + 808-style inharmonic squares, high-passed
function cymbal(v, dest, t, amp, dur) {
  const bus = v.gain(0); perc(bus.gain, t, 0.002, amp, dur);
  const hp = v.filter('highpass', 5200, 0.6);
  const shelf = v.filter('highshelf', 9000, 0.707, -4);
  bus.connect(hp); hp.connect(shelf); shelf.connect(dest);
  const n = v.noise(t, t + dur + 0.05);
  const ng = v.gain(0.7); n.connect(ng); ng.connect(bus);
  const metal = v.gain(0.09);
  metal.connect(bus);
  for (const f of [205.3, 304.4, 369.6, 522.7, 540, 800]) {
    const o = v.osc('square', f * 1.6, t, t + dur + 0.05); o.connect(metal);
  }
  // quick bright splash on top so the hit has bite
  const sp = v.gain(0); perc(sp.gain, t, 0.001, amp * 0.6, 0.18);
  ng.connect(sp); sp.connect(hp);
}

// ---- the sounds: each returns its total duration ----------------------------
const SYNTH = {
  chime(v) {
    const t = v.t0, end1 = bell(v, v.out, 659.25, t, 0.5, TUBULAR);
    const end2 = bell(v, v.out, 523.25, t + 0.55, 0.5, TUBULAR);
    return Math.max(end1, end2) - t;
  },
  airhorn(v) {
    const { t0 } = v;
    const env = v.gain(0);
    const drive = v.gain(2.2);
    const sh = v.shaper(3);
    const lp = v.filter('lowpass', 3600, 0.9);
    const body = v.filter('peaking', 1100, 1, 3);
    const tame = v.filter('highshelf', 5000, 0.707, -6);
    env.connect(drive); drive.connect(sh); sh.connect(lp); lp.connect(body); body.connect(tame); tame.connect(v.out);
    const blasts = [[0, 0.2], [0.3, 0.2], [0.6, 0.72]];
    const end = t0 + 0.6 + 0.72;
    const voices = [[466.2, 0.35, 0], [466.2, 0.3, 7], [466.2, 0.3, -6], [233.1, 0.28, 3], [699.3, 0.08, 0]];
    for (const [f, a, cents] of voices) {
      const o = v.osc('sawtooth', f, t0, end + 0.05);
      o.detune.setValueAtTime(cents, t0);
      for (const [s] of blasts) {               // little pitch scoop at each blast start
        o.detune.setValueAtTime(cents - 110, t0 + s);
        o.detune.linearRampToValueAtTime(cents, t0 + s + 0.05);
      }
      const g = v.gain(a); o.connect(g); g.connect(env);
    }
    env.gain.setValueAtTime(0, t0);
    for (const [s, d] of blasts) {
      env.gain.setValueAtTime(0, t0 + s);
      env.gain.linearRampToValueAtTime(1, t0 + s + 0.015);
      env.gain.setValueAtTime(1, t0 + s + d - 0.045);
      env.gain.linearRampToValueAtTime(0, t0 + s + d);
    }
    return end - t0 + 0.05;
  },
  applause(v) {
    const { ctx, t0 } = v;
    const D = 3.2;
    const density = (t) => t < 0.7 ? t / 0.7 : t < 1.9 ? 1 : Math.max(0, 1 - (t - 1.9) / (D - 1.9));
    const buses = [-0.75, -0.3, 0.3, 0.75].map((p) => { const pn = v.panner(p); pn.connect(v.out); return pn; });
    // wash underneath so it sounds like a room full of people
    const wash = v.noise(t0, t0 + D + 0.05);
    const wbp = v.filter('bandpass', 1500, 0.5);
    const wg = v.gain(0);
    wg.gain.setValueAtTime(0, t0);
    wg.gain.linearRampToValueAtTime(0.14, t0 + 0.7);
    wg.gain.setValueAtTime(0.14, t0 + 1.9);
    wg.gain.linearRampToValueAtTime(0, t0 + D);
    wash.connect(wbp); wbp.connect(wg); wg.connect(v.out);
    // individual claps
    const buf = noiseBuf(ctx);
    let t = 0.02;
    while (t < D - 0.05) {
      const d = density(t);
      if (d > 0.02 && Math.random() < 0.35 + 0.65 * d) {
        const at = t0 + t;
        const s = ctx.createBufferSource(); s.buffer = buf;
        s.start(at, Math.random() * 1.8); s.stop(at + 0.09);
        v.sources.push(s); v.keep(s);
        const bp = v.filter('bandpass', 900 + Math.random() * 1500, 0.9 + Math.random() * 0.8);
        const g = v.gain(0);
        perc(g.gain, at, 0.0006, (0.45 + Math.random() * 0.55) * (0.3 + 0.7 * d), 0.035 + Math.random() * 0.04);
        s.connect(bp); bp.connect(g); g.connect(buses[(Math.random() * 4) | 0]);
      }
      t += 1 / (8 + 26 * d) * (0.5 + Math.random());
    }
    return D + 0.05;
  },
  drumroll(v) {
    const { ctx, t0 } = v;
    const R = 2.5;
    const cresc = v.gain(0);
    cresc.gain.setValueAtTime(0.1, t0);
    cresc.gain.exponentialRampToValueAtTime(0.75, t0 + R - 0.05);
    cresc.gain.linearRampToValueAtTime(0, t0 + R + 0.02);
    cresc.connect(v.out);
    const env = v.buffer(rollEnvBuf(ctx, 1 / 22), t0, t0 + R + 0.05, true);
    // snare wires
    const n = v.noise(t0, t0 + R + 0.05);
    const hp = v.filter('highpass', 1500), pk = v.filter('peaking', 4000, 0.9, 3);
    const sg = v.gain(0); env.connect(sg.gain);
    n.connect(hp); hp.connect(pk); pk.connect(sg); sg.connect(cresc);
    // drum body
    const o = v.osc('triangle', 195, t0, t0 + R + 0.05);
    const bodyAmt = v.gain(0.45); env.connect(bodyAmt);
    const bg = v.gain(0); bodyAmt.connect(bg.gain);
    o.connect(bg); bg.connect(cresc);
    // final hit + crash
    const hit = t0 + R;
    snare(v, v.out, hit, 0.5);
    kick(v, v.out, hit, 0.6);
    cymbal(v, v.out, hit, 0.55, 1.8);
    return R + 1.9;
  },
  rimshot(v) {
    const { t0 } = v;
    tom(v, v.out, t0, 200, 150, 0.7);
    tom(v, v.out, t0 + 0.17, 150, 105, 0.75);
    const tss = t0 + 0.4;
    snare(v, v.out, tss, 0.45);
    kick(v, v.out, tss, 0.6);
    cymbal(v, v.out, tss, 0.6, 1.1);
    return 0.4 + 1.2;
  },
  tada(v) {
    const { t0 } = v;
    const chord = (t, freqs, len, peak) => {
      const lp = v.filter('lowpass', 600, 1.2);
      lp.frequency.setValueAtTime(600, t);
      lp.frequency.exponentialRampToValueAtTime(4200, t + 0.06);
      lp.frequency.exponentialRampToValueAtTime(2200, t + Math.min(len, 0.6));
      const env = v.gain(0);
      hold(env.gain, t, 0.02, peak, t + len, Math.min(0.35, len * 0.4));
      lp.connect(env); env.connect(v.out);
      for (const f of freqs) {
        for (const c of [-7, 6]) {
          const o = v.osc('sawtooth', f, t, t + len + 0.02);
          o.detune.setValueAtTime(c, t);
          if (len > 0.5) { // vibrato on the long chord
            o.detune.setValueAtTime(c, t + 0.3);
            for (let k = 0; t + 0.3 + k * 0.09 < t + len; k++) o.detune.linearRampToValueAtTime(c + (k % 2 ? -8 : 8), t + 0.3 + k * 0.09 + 0.09);
          }
          const g = v.gain(0.5 / freqs.length); o.connect(g); g.connect(lp);
        }
      }
    };
    chord(t0, [392, 493.88, 587.33], 0.14, 0.8);                      // ta  (G)
    chord(t0 + 0.18, [261.63, 329.63, 392, 523.25, 659.25], 1.25, 1); // DA! (C)
    bell(v, v.out, 1046.5, t0 + 0.18, 0.12, GLASS);
    return 0.18 + 1.3;
  },
  buzzer(v) {
    const { t0 } = v;
    const env = v.gain(0);
    const sh = v.shaper(1.5);
    const lp = v.filter('lowpass', 1500, 0.8);
    env.connect(sh); sh.connect(lp); lp.connect(v.out);
    const end = t0 + 0.95;
    const a = v.osc('sawtooth', 110, t0, end + 0.02);
    const b = v.osc('square', 116.5, t0, end + 0.02);
    const ga = v.gain(0.5), gb = v.gain(0.35);
    a.connect(ga); b.connect(gb); ga.connect(env); gb.connect(env);
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(1, t0 + 0.012);
    env.gain.setValueAtTime(1, t0 + 0.27);
    env.gain.linearRampToValueAtTime(0, t0 + 0.3);
    env.gain.setValueAtTime(0, t0 + 0.37);
    env.gain.linearRampToValueAtTime(1, t0 + 0.382);
    env.gain.setValueAtTime(1, end - 0.06);
    env.gain.linearRampToValueAtTime(0, end);
    return 0.97;
  },
  ding(v) {
    const { t0 } = v;
    bell(v, v.out, 1046.5, t0, 0.35, GLASS);
    const e = bell(v, v.out, 1318.5, t0 + 0.11, 0.5, GLASS);
    return e - t0;
  },
  test(v) {
    const { t0 } = v;
    [523.25, 659.25, 783.99].forEach((f, i) => bell(v, v.out, f, t0 + i * 0.17, 0.45, SOFT));
    const ts = t0 + 0.75, te = ts + 1.2;
    const o = v.osc('sine', 440, ts, te + 0.02);
    const g = v.gain(0);
    g.gain.setValueAtTime(0, ts);
    g.gain.linearRampToValueAtTime(0.42, ts + 0.15);
    g.gain.setValueAtTime(0.42, te - 0.4);
    g.gain.linearRampToValueAtTime(0, te);
    o.connect(g); g.connect(v.out);
    return 0.75 + 1.2 + 0.02;
  },
  // ---- sound-system specials ----
  // Dub siren: a square wave swept up and down by an LFO that changes speed,
  // into a dark ~300 ms feedback echo that fades out.
  dubsiren(v) {
    const { t0 } = v;
    const S = 1.7, D = 2.9;                       // siren length, total with echo
    const o = v.osc('square', 620, t0, t0 + S + 0.05);
    const lfo = v.osc('triangle', 2.2, t0, t0 + S + 0.05);
    lfo.frequency.setValueAtTime(2.2, t0 + 0.6);  // slow "weeoo", then fast warble,
    lfo.frequency.linearRampToValueAtTime(7, t0 + 0.8);
    lfo.frequency.setValueAtTime(7, t0 + 1.2);    // then winds back down
    lfo.frequency.linearRampToValueAtTime(3, t0 + S);
    const depth = v.gain(280); lfo.connect(depth); depth.connect(o.frequency);
    o.frequency.setValueAtTime(620, t0 + 1.2);
    o.frequency.linearRampToValueAtTime(760, t0 + S);
    const lp = v.filter('lowpass', 2200, 0.8), tame = v.filter('highshelf', 3000, 0.707, -6);
    const env = v.gain(0);
    hold(env.gain, t0, 0.02, 1, t0 + S, 0.08);
    o.connect(lp); lp.connect(tame); tame.connect(env); env.connect(v.out);
    // dub echo: dark feedback loop, its return faded to silence by the end
    const dl = v.delay(0.3), fbTone = v.filter('lowpass', 1800, 0.707), fbHp = v.filter('highpass', 300, 0.707);
    const fb = v.gain(0.45), wet = v.gain(0);
    wet.gain.setValueAtTime(0.5, t0);
    wet.gain.setValueAtTime(0.5, t0 + S);
    wet.gain.exponentialRampToValueAtTime(0.004, t0 + D - 0.02);
    wet.gain.linearRampToValueAtTime(0, t0 + D);
    env.connect(dl); dl.connect(fbTone); fbTone.connect(fbHp); fbHp.connect(fb); fb.connect(dl);
    fbHp.connect(wet); wet.connect(v.out);
    return D + 0.02;
  },
  // Rewind / pull up: a short skanking chord and kick, the record brakes, then
  // spins back fast (rising chirp with the hand's chop), ending on two scratches.
  rewind(v) {
    const { t0 } = v;
    const D = 1.3;
    const deck = v.gain(1), lp = v.filter('lowpass', 3200, 0.9), env = v.gain(0);
    deck.connect(lp); lp.connect(env); env.connect(v.out);
    const oscs = [];
    for (const [f, a] of [[220, 0.3], [261.63, 0.25], [329.63, 0.25], [110, 0.35]]) {
      for (const c of [-6, 6]) {
        const o = v.osc('sawtooth', f, t0, t0 + D + 0.05); o.detune.setValueAtTime(c, t0);
        const g = v.gain(a); o.connect(g); g.connect(deck); oscs.push([o, c]);
      }
    }
    // record speed as detune (cents): play, brake, spin back, scratch
    const pts = [[0.26, 0], [0.42, -1500], [0.47, -1700], [0.9, 2200], [1.0, 600], [1.06, 1800], [1.13, 300], [1.2, 1600], [D, -600]];
    for (const [o, c] of oscs) {
      o.detune.setValueAtTime(c, t0 + 0.26);
      for (const [t, cents] of pts.slice(1)) o.detune.linearRampToValueAtTime(c + cents, t0 + t);
    }
    lp.frequency.setValueAtTime(3200, t0);
    lp.frequency.exponentialRampToValueAtTime(700, t0 + 0.45);
    lp.frequency.exponentialRampToValueAtTime(5000, t0 + 0.9);
    lp.frequency.setValueAtTime(3500, t0 + 1.0);
    // amplitude: two offbeat stabs, the brake, the chopped spin, scratch strokes
    const g = env.gain;
    g.setValueAtTime(0, t0);
    g.linearRampToValueAtTime(0.9, t0 + 0.008); g.linearRampToValueAtTime(0.45, t0 + 0.1);
    g.linearRampToValueAtTime(0.9, t0 + 0.135); g.linearRampToValueAtTime(0.55, t0 + 0.26);
    g.linearRampToValueAtTime(0.3, t0 + 0.47);
    for (let t = 0.5, k = 0; t + 0.02 < 0.88; t += 0.075 - k * 0.006, k++) {  // hand chop, speeding up
      g.linearRampToValueAtTime(0.25, t0 + t); g.linearRampToValueAtTime(0.85, t0 + t + 0.02);
    }
    g.linearRampToValueAtTime(0.9, t0 + 0.9); g.linearRampToValueAtTime(0.1, t0 + 0.99);
    for (const [a, b] of [[1.0, 1.06], [1.07, 1.13], [1.14, 1.2], [1.21, D - 0.02]]) {
      g.linearRampToValueAtTime(0.9, t0 + a + 0.01); g.linearRampToValueAtTime(0.05, t0 + b);
    }
    g.linearRampToValueAtTime(0, t0 + D);
    kick(v, v.out, t0, 0.6);
    kick(v, v.out, t0 + 0.24, 0.45);
    // vinyl friction: band-passed noise that follows the spin
    const n = v.noise(t0 + 0.4, t0 + D + 0.02);
    const bp = v.filter('bandpass', 900, 1.4), ng = v.gain(0);
    bp.frequency.setValueAtTime(500, t0 + 0.42);
    bp.frequency.exponentialRampToValueAtTime(4000, t0 + 0.9);
    bp.frequency.setValueAtTime(1500, t0 + 1.0);
    ng.gain.setValueAtTime(0, t0 + 0.42);
    ng.gain.linearRampToValueAtTime(0.35, t0 + 0.85);
    ng.gain.linearRampToValueAtTime(0.1, t0 + 1.0);
    ng.gain.linearRampToValueAtTime(0.25, t0 + 1.12);
    ng.gain.linearRampToValueAtTime(0, t0 + D);
    n.connect(bp); bp.connect(ng); ng.connect(v.out);
    return D + 0.05;
  },
  // Dancehall horn combo: "bap-bap-bap-baaaap", brassy and filter-swelled,
  // the last blast falling away at the end.
  bighorn(v) {
    const { t0 } = v;
    const hits = [[0, 0.1], [0.15, 0.1], [0.3, 0.1], [0.45, 0.1], [0.62, 0.92]];
    const end = t0 + 0.62 + 0.92;
    const env = v.gain(0), drive = v.gain(1.8), sh = v.shaper(2.5);
    const lp = v.filter('lowpass', 1200, 1.1);
    const body = v.filter('peaking', 800, 1, 3), tame = v.filter('highshelf', 4500, 0.707, -6);
    env.connect(drive); drive.connect(sh); sh.connect(lp); lp.connect(body); body.connect(tame); tame.connect(v.out);
    const voices = [['sawtooth', 523.25, 0.32, 0], ['sawtooth', 523.25, 0.28, 9], ['square', 261.63, 0.22, -4], ['sawtooth', 783.99, 0.14, 3]];
    for (const [type, f, a, cents] of voices) {
      const o = v.osc(type, f, t0, end + 0.05);
      o.detune.setValueAtTime(cents, t0);
      for (const [s] of hits) {                    // quick lip "scoop" into each note
        o.detune.setValueAtTime(cents - 80, t0 + s);
        o.detune.linearRampToValueAtTime(cents, t0 + s + 0.035);
      }
      o.detune.setValueAtTime(cents, end - 0.3);   // last blast falls away
      o.detune.linearRampToValueAtTime(cents - 250, end);
      const g = v.gain(a); o.connect(g); g.connect(env);
    }
    env.gain.setValueAtTime(0, t0);
    lp.frequency.setValueAtTime(1200, t0);
    for (const [s, d] of hits) {
      env.gain.setValueAtTime(0, t0 + s);
      env.gain.linearRampToValueAtTime(1, t0 + s + 0.01);
      env.gain.setValueAtTime(1, t0 + s + d - 0.03);
      env.gain.linearRampToValueAtTime(0, t0 + s + d);
      lp.frequency.setValueAtTime(1000, t0 + s);    // brass swell: brightens on attack
      lp.frequency.exponentialRampToValueAtTime(4200, t0 + s + 0.03);
      lp.frequency.exponentialRampToValueAtTime(2400, t0 + s + Math.min(d, 0.25));
    }
    return end - t0 + 0.05;
  },
};

// Per-sound output level, calibrated so every sound peaks around -3 dBFS.
const LEVEL = {
  chime: 0.887, airhorn: 0.395, applause: 1.4, drumroll: 0.43, rimshot: 0.455, tada: 1.106, buzzer: 0.59, ding: 0.878, test: 1.22,
  dubsiren: 0.2496, rewind: 0.41, bighorn: 0.384,
};

export function playSound(ctx, dest, id) {
  if (!SYNTH[id]) return { duration: 0, stop() {} };
  const v = voice(ctx, dest, LEVEL[id] ?? 1);
  const duration = SYNTH[id](v);
  let done = false, sentinel = null;
  const cleanup = () => {
    if (done) return; done = true;
    if (sentinel) { try { sentinel.onended = null; sentinel.stop(); sentinel.disconnect(); } catch (_) {} }
    for (const s of v.sources) { try { s.stop(); } catch (_) { /* already stopped */ } }
    for (const n of v.nodes) { try { n.disconnect(); } catch (_) { /* fine */ } }
  };
  // silent sentinel that ends after the sound, to free every node
  try {
    const s = ctx.createBufferSource();
    s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    s.connect(v.fade);
    s.onended = () => { try { s.disconnect(); } catch (_) {} cleanup(); };
    s.start(v.t0 + duration + 0.1);
    sentinel = s;
  } catch (_) { /* cleanup happens on stop() instead */ }
  return {
    duration,
    stop() {
      if (done) return;
      const now = ctx.currentTime, g = v.fade.gain;
      try {
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0, now + 0.06);
        for (const s of v.sources) { try { s.stop(now + 0.07); } catch (_) {} }
      } catch (_) { cleanup(); return; }
      setTimeout(cleanup, 120);
    },
  };
}
