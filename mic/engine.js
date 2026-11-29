/* /mic — the live audio engine.

   phone mic ─► low-cut ─► 5-band EQ ─► squeal notches ─► voice effect ─► volume
            ─► leveler (gentle compressor) ─┬─► talk gate ─► soft clipper ─► master ─► speaker
                                            └─► meter / recorder taps
   sound buttons + test tones ────────────────────────────► soft clipper (never gated)

   Everything is native Web Audio nodes (no worklets) so it runs in Chrome,
   Firefox and Safari, on phones too. The context asks for the lowest latency
   the device offers ("interactive"); the browser + Bluetooth add the rest.  */

import { HowlTracker, covered, detectDelays } from '/mic/howl.js?v=571eaa1d3e';
import { createEffect, createPitch } from '/mic/fx.js?v=05e8e54169';
import { EchoGuard } from '/mic/echo.js?v=07107f0b7c';
import { playSound } from '/mic/sfx.js?v=eb62d9ca90';

const AC = window.AudioContext || window.webkitAudioContext;
const dbToGain = (db) => Math.pow(10, db / 20);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const EQ_BANDS = [
  { id: 'bass',     name: 'Bass',     type: 'lowshelf',  hz: 120 },
  { id: 'low',      name: 'Warmth',   type: 'peaking',   hz: 400,  q: 1.0 },
  { id: 'mid',      name: 'Body',     type: 'peaking',   hz: 1200, q: 1.0 },
  { id: 'presence', name: 'Clarity',  type: 'peaking',   hz: 3200, q: 1.1 },
  { id: 'air',      name: 'Air',      type: 'highshelf', hz: 8000 },
];
export const EQ_PRESETS = [
  { id: 'flat',      name: 'Flat',       g: [0, 0, 0, 0, 0] },
  { id: 'clear',     name: 'Clear voice', g: [-3, -2, 0, 4, 2] },
  { id: 'warm',      name: 'Warm',       g: [3, 2, 0, -1, -2] },
  { id: 'boom',      name: 'Small speaker', g: [-6, -1, 2, 3, 0] },
  { id: 'big',       name: 'Big room',   g: [-4, -3, 1, 2, -2] },
];

export const supported = () => !!(AC && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
/** How this browser can choose a speaker:
 *  'context' = Chrome/Edge (AudioContext.setSinkId, instant, no extra delay)
 *  'element' = Firefox (route through an <audio> element with setSinkId)
 *  'none'    = the phone/OS decides (iPhone, most phones) */
export const outputMode = () => {
  if (AC && 'setSinkId' in AC.prototype) return 'context';
  if (typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype) return 'element';
  return 'none';
};
export const canPickOutput = () => outputMode() !== 'none';
/** Firefox has its own speaker chooser dialog. */
export const hasOutputChooser = () => !!(navigator.mediaDevices && navigator.mediaDevices.selectAudioOutput);
export const isSecure = () => window.isSecureContext !== false;

export const isAndroid = () => /Android/i.test(navigator.userAgent || '');

export class MicEngine extends EventTarget {
  constructor(s) {
    super();
    this.s = { ...s };        // settings snapshot (owned by the UI; we read what we need)
    this.ctx = null; this.stream = null; this.src = null;
    this.notchHz = []; this.notchAt = 0; this.howlTimes = [];
    this.effect = null; this.timer = 0; this.talking = false;
    this.tracker = new HowlTracker();
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  get live() { return !!(this.ctx && this.stream); }

  /* ---------- build the graph (once per context) ---------- */
  ensureContext() {
    if (this.ctx) return this.ctx;
    let ctx;
    try { ctx = new AC({ latencyHint: 'interactive' }); } catch { ctx = new AC(); }
    this.ctx = ctx;
    const g = (v = 1) => { const n = ctx.createGain(); n.gain.value = v; return n; };

    this.trim = g(1);
    this.echoGate = g(1);       // Echo killer turns the mic down when it only hears the speaker
    this.lowCut = ctx.createBiquadFilter(); this.lowCut.type = 'highpass'; this.lowCut.Q.value = 0.7;
    this.eq = EQ_BANDS.map((b) => {
      const f = ctx.createBiquadFilter(); f.type = b.type; f.frequency.value = b.hz;
      if (b.q) f.Q.value = b.q; f.gain.value = 0; return f;
    });
    this.notches = [0, 1, 2, 3, 4, 5].map(() => {
      const f = ctx.createBiquadFilter(); f.type = 'peaking'; f.frequency.value = 1000; f.Q.value = 14; f.gain.value = 0; return f;
    });
    this.fxIn = g(1); this.fxOut = g(1);
    this.boost = g(1);
    this.leveler = ctx.createDynamicsCompressor();
    this.talk = g(0);
    this.duck = g(1);           // squeal emergency duck
    this.clip = ctx.createWaveShaper();
    this.clip.curve = softClipCurve(); this.clip.oversample = 'none';
    this.master = g(1);
    this.sfxBus = g(1);
    this.meter = ctx.createAnalyser(); this.meter.fftSize = 1024; this.meter.smoothingTimeConstant = 0;
    this.spec = ctx.createAnalyser(); this.spec.fftSize = 4096; this.spec.smoothingTimeConstant = 0;
    this.spec.minDecibels = -120; this.spec.maxDecibels = 0;
    this.micAn = ctx.createAnalyser(); this.micAn.fftSize = 512; this.micAn.smoothingTimeConstant = 0;
    this.outAn = ctx.createAnalyser(); this.outAn.fftSize = 512; this.outAn.smoothingTimeConstant = 0;

    // chain
    this.trim.connect(this.micAn);                 // what the mic hears (before the echo killer)
    this.trim.connect(this.echoGate);
    let prev = this.echoGate;
    for (const n of [this.lowCut, ...this.eq, ...this.notches]) { prev.connect(n); prev = n; }
    prev.connect(this.fxIn);
    prev.connect(this.spec);                       // squeal watch: before the effect
    this.fxIn.connect(this.fxOut);                 // "Natural" until an effect is set
    // user Pitch slider, on top of whatever voice is chosen
    try { this.pitch = createPitch(ctx); this.fxOut.connect(this.pitch.input); this.pitch.output.connect(this.boost); }
    catch (e) { this.pitch = null; this.fxOut.connect(this.boost); }
    this.boost.connect(this.leveler);
    this.leveler.connect(this.meter);
    this.leveler.connect(this.talk);
    this.talk.connect(this.duck);
    this.duck.connect(this.clip);
    this.sfxBus.connect(this.clip);
    this.clip.connect(this.master);
    this.master.connect(ctx.destination);
    this.master.connect(this.outAn);               // what goes to the speaker

    this.ebufM = new Float32Array(this.micAn.fftSize); this.ebufO = new Float32Array(this.outAn.fftSize);
    this.buf = new Float32Array(this.meter.fftSize);
    this.fbuf = new Float32Array(this.spec.frequencyBinCount);

    ctx.addEventListener?.('statechange', () => this.emit('state', ctx.state));
    this.loadEchoWorklet(ctx);
    this.apply();
    if (this.s.output && outputMode() !== 'none') this.setOutput(this.s.output).catch(() => { this.s.output = ''; });
    return ctx;
  }

  /* ---------- settings ---------- */
  set(patch) { Object.assign(this.s, patch); if (this.ctx) this.apply(patch); }
  apply(p = null) {
    const s = this.s, t = this.ctx.currentTime, k = (key) => !p || key in p;
    const ramp = (param, v) => { param.cancelScheduledValues(t); param.setTargetAtTime(v, t, 0.03); };
    if (k('boost')) ramp(this.boost.gain, dbToGain(clamp(+s.boost || 0, -12, 24)));
    if (k('eq')) this.eq.forEach((f, i) => ramp(f.gain, clamp(+(s.eq?.[i]) || 0, -12, 12)));
    if (k('lowCut')) ramp(this.lowCut.frequency, s.lowCut ? 100 : 20);
    if (k('leveler')) {
      const L = this.leveler, on = s.leveler !== false;
      L.threshold.value = on ? -26 : 0; L.knee.value = on ? 12 : 0; L.ratio.value = on ? 3.5 : 1;
      L.attack.value = 0.004; L.release.value = 0.18;
    }
    if (k('guard') && !s.guard) this.clearNotches();
    if (k('effect')) this.setEffect(s.effect || 'none');
    if (k('echo')) this.echoMode(s.echo || 'off');
    if (k('pitch') && this.pitch) this.pitch.setSemitones(Math.max(-12, Math.min(12, +s.pitch || 0)));
  }

  setEffect(id) {
    if (!this.ctx) return;
    if (this.effect && this.effect.id === id) return;
    const old = this.effect;
    let next = null;
    if (id && id !== 'none') {
      try { next = createEffect(this.ctx, id); next.id = id; } catch (e) { console.warn('effect', e); next = null; }
    }
    // swap with a tiny crossfade so there's no click
    const t = this.ctx.currentTime;
    this.fxOut.gain.cancelScheduledValues(t);
    this.fxOut.gain.setTargetAtTime(0, t, 0.012);
    setTimeout(() => {
      try { this.fxIn.disconnect(); } catch {}
      if (old) { try { old.output.disconnect(); } catch {} try { old.dispose(); } catch {} }
      if (next) { this.fxIn.connect(next.input); next.output.connect(this.fxOut); }
      else this.fxIn.connect(this.fxOut);
      this.effect = next;
      const t2 = this.ctx.currentTime;
      this.fxOut.gain.cancelScheduledValues(t2);
      this.fxOut.gain.setTargetAtTime(1, t2, 0.02);
      this.emit('effect', { id: next ? id : 'none', latencyMs: next ? next.latencyMs || 0 : 0 });
    }, 60);
  }

  /* ---------- mic ---------- */
  constraints() {
    const s = this.s;
    const c = {
      echoCancellation: !!s.aec, noiseSuppression: !!s.ns, autoGainControl: !!s.agc,
      channelCount: { ideal: 1 }, latency: { ideal: 0.01 },
    };
    if (s.input) c.deviceId = { exact: s.input };
    return { audio: c, video: false };
  }

  /** Call from a tap/click (browsers only allow audio to start from a gesture). */
  async start() {
    if (!supported()) throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
    const ctx = this.ensureContext();
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch {}
    const resumed = ctx.state !== 'running' ? ctx.resume().catch(() => {}) : null;
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia(this.constraints()); }
    catch (e) {
      // a remembered mic that's gone: fall back to the default one
      if (this.s.input && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
        this.s.input = ''; this.emit('input-reset');
        stream = await navigator.mediaDevices.getUserMedia(this.constraints());
      } else throw e;
    }
    await resumed;
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    this.attach(stream);
    if (this.s.output) this.setOutput(this.s.output).catch(() => {});
    if (!this.echo) this.echoMode(this.s.echo || 'off');
    if (this.s.lastDelay) this.echo.setDelayMs(this.s.lastDelay);   // known speaker: no learning wait
    this.loop();
    return this.info();
  }

  attach(stream) {
    if (this.src) { try { this.src.disconnect(); } catch {} }
    if (this.stream && this.stream !== stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = stream;
    this.src = this.ctx.createMediaStreamSource(stream);
    this.src.connect(this.trim);
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.addEventListener('ended', () => { if (this.stream === stream) this.emit('ended'); });
      track.addEventListener('mute', () => this.emit('muted', true));
      track.addEventListener('unmute', () => this.emit('muted', false));
    }
  }

  /** Re-open the mic with new cleanup settings or a different mic, without stopping. */
  async reopen(patch = {}) {
    Object.assign(this.s, patch);
    if (!this.live) return;
    const old = this.stream;
    let stream;
    try {
      // some phones only allow one capture at a time: release first
      old.getTracks().forEach((t) => t.stop());
      stream = await navigator.mediaDevices.getUserMedia(this.constraints());
    } catch (e) {
      if (this.s.input) { this.s.input = ''; this.emit('input-reset'); stream = await navigator.mediaDevices.getUserMedia(this.constraints()); }
      else throw e;
    }
    this.attach(stream);
    return this.info();
  }

  info() {
    const track = this.stream && this.stream.getAudioTracks()[0];
    const st = (track && track.getSettings && track.getSettings()) || {};
    return {
      label: (track && track.label) || '', deviceId: st.deviceId || '',
      sampleRate: this.ctx ? this.ctx.sampleRate : 0,
      aec: st.echoCancellation, ns: st.noiseSuppression, agc: st.autoGainControl,
    };
  }

  stop() {
    clearInterval(this.timer); this.timer = 0; clearInterval(this.etimer); this.etimer = 0;
    this.setTalk(false);
    if (this.src) { try { this.src.disconnect(); } catch {} this.src = null; }
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
    // keep the context (sound buttons + tests still work); just let it idle
  }

  setTalk(on) {
    this.talking = !!on;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.talk.gain.cancelScheduledValues(t);
    this.talk.gain.setTargetAtTime(on ? 1 : 0, t, on ? 0.008 : 0.02);
  }

  async resume() { if (this.ctx && this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch {} } return this.ctx && this.ctx.state; }

  /* ---------- speaker picker ---------- */
  async setOutput(id) {
    id = id || '';
    const mode = outputMode();
    if (mode === 'none') { this.s.output = ''; return false; }
    const ctx = this.ensureContext();
    if (mode === 'context') {
      await ctx.setSinkId(id);
    } else {
      // Firefox: master -> MediaStream -> <audio sinkId>. Only used for a non-default speaker.
      if (id) {
        if (!this.sinkEl) {
          this.sinkDest = ctx.createMediaStreamDestination();
          this.sinkEl = new Audio(); this.sinkEl.autoplay = true;
          this.sinkEl.srcObject = this.sinkDest.stream;
        }
        await this.sinkEl.setSinkId(id);
        if (!this.viaEl) {
          try { this.master.disconnect(ctx.destination); } catch {}
          this.master.connect(this.sinkDest); this.viaEl = true;
        }
        try { await this.sinkEl.play(); } catch {}
      } else if (this.viaEl) {
        try { this.master.disconnect(this.sinkDest); } catch {}
        this.master.connect(ctx.destination); this.viaEl = false;
        try { this.sinkEl.pause(); } catch {}
      }
    }
    this.s.output = id;
    return true;
  }
  /** Firefox: open the browser's own speaker chooser. Resolves {deviceId,label} or null. */
  async chooseOutput() {
    if (!hasOutputChooser()) return null;
    const d = await navigator.mediaDevices.selectAudioOutput();
    if (!d) return null;
    await this.setOutput(d.deviceId);
    return { deviceId: d.deviceId, label: d.label };
  }
  /** Speakers the browser will name. Labels need mic permission in most browsers. */
  async outputs() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return { list: [], def: '' };
    let devs = [];
    try { devs = await navigator.mediaDevices.enumerateDevices(); } catch { return { list: [], def: '' }; }
    const outs = devs.filter((d) => d.kind === 'audiooutput');
    const defDev = outs.find((d) => d.deviceId === 'default');
    const def = defDev ? defDev.label.replace(/^(default|standard|par défaut)\s*[-–:]\s*/i, '') : '';
    const list = outs.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d) => ({ id: d.deviceId, label: d.label }));
    return { list, def };
  }

  /* ---------- meters + squeal guard + echo killer ---------- */
  loop() {
    clearInterval(this.timer); clearInterval(this.etimer);
    this.timer = setInterval(() => this.watch(), 40);
    this.etimer = setInterval(() => this.echoTick(), 10);
  }
  /** Spectral echo suppressor on the audio thread (cuts echo even while you talk).
   *  Falls back to the simpler EchoGuard gate if the browser can't run worklets. */
  async loadEchoWorklet(ctx) {
    this.echoNode = null;
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') return;
    try {
      await ctx.audioWorklet.addModule('/mic/echo-worklet.js?v=548eed11d0');
      if (this.ctx !== ctx) return;                       // rebuilt meanwhile
      const node = new AudioWorkletNode(ctx, 'szv-echo', {
        numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1],
        channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      });
      // the reference (what goes to the speaker) needs a delay to close the loop legally
      const refDelay = ctx.createDelay(0.1); refDelay.delayTime.value = 128 / ctx.sampleRate;
      this.master.connect(refDelay); refDelay.connect(node, 0, 1);
      try { this.trim.disconnect(this.echoGate); } catch {}
      this.trim.connect(node, 0, 0); node.connect(this.echoGate);
      node.port.onmessage = (e) => this.onEchoStats(e.data);
      this.echoNode = node; this.refDelay = refDelay;
      const t = ctx.currentTime; this.echoGate.gain.cancelScheduledValues(t); this.echoGate.gain.setValueAtTime(1, t);
      node.port.postMessage({ mode: this.s.echo || 'off' });
      const known = this.s.lastDelay || (this.echo && this.echo.delayMs);
      if (known) node.port.postMessage({ delayMs: Math.max(1, known - 128 / ctx.sampleRate * 1000) });
    } catch (e) { console.warn('echo worklet unavailable, using the simple echo gate', e); }
  }
  onEchoStats(d) {
    if (!d) return;
    const now = performance.now();
    if (d.cut > 0.15) this.lastCut = now;
    this.emit('echo', { mode: this.s.echo || 'off', delayMs: d.delayMs ? Math.round(d.delayMs + 128 / this.ctx.sampleRate * 1000) : 0, cutting: now - (this.lastCut || 0) < 600, spectral: true });
  }
  echoMode(m) {
    this.s.echo = m;
    if (this.echoNode) this.echoNode.port.postMessage({ mode: m });
    if (!this.echo) this.echo = new EchoGuard(m);
    else this.echo.setMode(m);
    if (m === 'off' && this.ctx) { const t = this.ctx.currentTime; this.echoGate.gain.cancelScheduledValues(t); this.echoGate.gain.setTargetAtTime(1, t, 0.02); }
  }
  echoTick() {
    if (!this.live || !this.echo || this.echoNode) return;   // the worklet does the job when available
    const rms = (an, b) => { an.getFloatTimeDomainData(b); let s = 0; for (let i = 0; i < b.length; i++) s += b[i] * b[i]; return Math.sqrt(s / b.length); };
    const now = performance.now();
    const r = this.echo.push(rms(this.micAn, this.ebufM), rms(this.outAn, this.ebufO), now);
    if (this.echo.mode !== 'off') {
      const g = this.echoGate.gain, t = this.ctx.currentTime;
      if (Math.abs(g.value - r.gain) > 0.01 || this.lastEchoGain !== r.gain) {
        g.cancelScheduledValues(t);
        g.setTargetAtTime(r.gain, t, r.gain > g.value ? 0.003 : 0.025);   // open fast, close smooth
        this.lastEchoGain = r.gain;
      }
    }
    if (r.cut) this.lastCut = now;
    if (!this.lastEchoEmit || now - this.lastEchoEmit > 400) {
      this.lastEchoEmit = now;
      this.emit('echo', { mode: this.echo.mode, delayMs: this.echo.delayMs, couplingDb: this.echo.couplingDb, cutting: now - (this.lastCut || 0) < 600 });
    }
  }
  watch() {
    if (!this.live || !this.s.guard || !this.talking) { this.tracker.reset(); return; }
    this.spec.getFloatFrequencyData(this.fbuf);
    const hit = this.tracker.push(this.fbuf, this.ctx.sampleRate, this.spec.fftSize, performance.now());
    if (hit) this.squeal(hit.hz);
  }
  squeal(hz) {
    const now = performance.now();
    this.howlTimes = this.howlTimes.filter((x) => now - x < 6000).concat(now);
    if (!covered(hz, this.notchHz)) {
      const i = this.notchAt++ % this.notches.length;
      const f = this.notches[i], t = this.ctx.currentTime;
      this.notchHz[i] = hz;
      f.frequency.setValueAtTime(hz, t);
      f.gain.cancelScheduledValues(t); f.gain.setTargetAtTime(-22, t, 0.01);
    } else {
      // same squeal again: deepen the existing notch
      const i = this.notchHz.findIndex((f) => covered(hz, [f]));
      if (i >= 0) { const f = this.notches[i]; f.gain.setTargetAtTime(Math.max(-36, f.gain.value - 6), this.ctx.currentTime, 0.01); }
    }
    // several in a row = the room is ringing: duck for a moment
    let ducked = false;
    if (this.howlTimes.length >= 3) {
      const t = this.ctx.currentTime;
      this.duck.gain.cancelScheduledValues(t);
      this.duck.gain.setTargetAtTime(0.35, t, 0.01);
      this.duck.gain.setTargetAtTime(1, t + 1.6, 0.6);
      ducked = true; this.howlTimes = [];
    }
    this.emit('squeal', { hz, ducked, count: this.notchHz.filter(Boolean).length });
  }
  clearNotches() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.notches.forEach((f) => { f.gain.cancelScheduledValues(t); f.gain.setTargetAtTime(0, t, 0.05); });
    this.notchHz = []; this.notchAt = 0;
    this.emit('squeal', { cleared: true, count: 0 });
  }

  /** Current level of the processed mic (before the talk gate), 0..1 and dBFS. */
  level() {
    if (!this.ctx || !this.src) return { rms: 0, peak: 0, db: -100 };
    this.meter.getFloatTimeDomainData(this.buf);
    let sum = 0, peak = 0;
    for (let i = 0; i < this.buf.length; i++) { const v = this.buf[i]; sum += v * v; const a = v < 0 ? -v : v; if (a > peak) peak = a; }
    const rms = Math.sqrt(sum / this.buf.length);
    return { rms, peak, db: rms > 0 ? 20 * Math.log10(rms) : -100 };
  }

  latency() {
    if (!this.ctx) return null;
    const base = this.ctx.baseLatency || 0, out = this.ctx.outputLatency || 0;
    const fx = this.effect ? (this.effect.latencyMs || 0) / 1000 : 0;
    return { base, out, fx, total: base + out + fx + 0.006 };
  }

  /* ---------- sounds ---------- */
  async sound(id) {
    const ctx = this.ensureContext();
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    return playSound(ctx, this.sfxBus, id);
  }

  /* ---------- file sounds + your own sound buttons ---------- */
  async loadFile(url) {
    this.files = this.files || new Map();
    if (this.files.has(url)) return this.files.get(url);
    const ctx = this.ensureContext();
    const p = fetch(url).then((r) => { if (!r.ok) throw new Error('fetch ' + r.status); return r.arrayBuffer(); })
      .then((ab) => new Promise((res, rej) => { const q = ctx.decodeAudioData(ab, res, rej); if (q && q.then) q.then(res, rej); }));
    this.files.set(url, p);
    p.catch(() => this.files.delete(url));
    return p;
  }
  async playFile(url) {
    const ctx = this.ensureContext();
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    const buf = await this.loadFile(url);
    const stop = this.playBuffer(buf);
    return { duration: buf.duration, stop };
  }
  /** Raw mic (before voices) for `secs`, speaker kept quiet. Resolves Float32Array at ctx.sampleRate. */
  recordRaw(secs, onProgress) {
    if (!this.live) return Promise.reject(new Error('not live'));
    const ctx = this.ctx, want = Math.round(secs * ctx.sampleRate), parts = [];
    let got = 0, done = false;
    const wasTalking = this.talking;
    this.setTalk(false);
    return new Promise((resolve) => {
      const untap = this.tap(this.trim, 1, ([d]) => { if (done) return; parts.push(d); got += d.length; onProgress && onProgress(Math.min(1, got / want), d); if (got >= want) finish(); });
      const finish = () => {
        if (done) return; done = true; untap();
        this.setTalk(wasTalking);
        const out = new Float32Array(Math.min(got, want)); let o = 0;
        for (const p of parts) { const n = Math.min(p.length, out.length - o); if (n <= 0) break; out.set(p.subarray(0, n), o); o += n; }
        resolve(out);
      };
      this.stopRaw = finish;
    });
  }

  /* ---------- tap recorder (ScriptProcessor: old but everywhere) ---------- */
  tap(sourceNode, channels, onFrame) {
    const ctx = this.ctx;
    const sp = ctx.createScriptProcessor(2048, channels, 1);
    const sink = ctx.createGain(); sink.gain.value = 0;
    sourceNode.connect(sp); sp.connect(sink); sink.connect(ctx.destination);
    sp.onaudioprocess = (e) => {
      const ch = [];
      for (let c = 0; c < channels; c++) ch.push(new Float32Array(e.inputBuffer.getChannelData(c)));
      onFrame(ch);
    };
    return () => { sp.onaudioprocess = null; try { sourceNode.disconnect(sp); } catch {} try { sp.disconnect(); sink.disconnect(); } catch {} };
  }

  /** Record `secs` of your processed voice with the speaker silent. Resolves an AudioBuffer. */
  recordTest(secs, onProgress) {
    if (!this.live) return Promise.reject(new Error('not live'));
    const ctx = this.ctx, want = Math.round(secs * ctx.sampleRate), parts = [];
    let got = 0;
    const wasTalking = this.talking;
    this.setTalk(false);
    return new Promise((resolve) => {
      const untap = this.tap(this.leveler, 1, ([d]) => {
        parts.push(d); got += d.length;
        onProgress && onProgress(Math.min(1, got / want), d);
        if (got >= want) finish();
      });
      const finish = () => {
        untap();
        this.setTalk(wasTalking && this.s.mode !== 'hold');
        const buf = ctx.createBuffer(1, Math.min(got, want), ctx.sampleRate);
        const out = buf.getChannelData(0);
        let o = 0;
        for (const p of parts) { const n = Math.min(p.length, out.length - o); if (n <= 0) break; out.set(p.subarray(0, n), o); o += n; }
        resolve(buf);
      };
      this.cancelRec = () => { got = want; finish(); };
    });
  }
  playBuffer(buf, onEnd) {
    const ctx = this.ensureContext();
    const s = ctx.createBufferSource(); s.buffer = buf; s.connect(this.sfxBus);
    s.onended = () => { try { s.disconnect(); } catch {} onEnd && onEnd(); };
    s.start();
    return () => { try { s.stop(); } catch {} };
  }

  /** Plays short clicks through the speaker and listens for them with the mic.
   *  Resolves the round-trip delay in ms (what you hear lagging behind you). */
  async measureDelay() {
    if (!this.live) throw new Error('not live');
    const ctx = this.ctx, track = this.stream.getAudioTracks()[0];
    const wasTalking = this.talking;
    this.setTalk(false);
    // processing would eat the clicks: switch it off for the test if the browser allows
    const restore = { echoCancellation: !!this.s.aec, noiseSuppression: !!this.s.ns, autoGainControl: !!this.s.agc };
    const anyOn = restore.echoCancellation || restore.noiseSuppression || restore.autoGainControl;
    if (anyOn && track.applyConstraints) { try { await track.applyConstraints({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }); } catch {} }

    const merger = ctx.createChannelMerger(2);
    const ref = ctx.createGain();
    this.src.connect(merger, 0, 0);
    ref.connect(merger, 0, 1);
    ref.connect(this.sfxBus);

    const N = 5, gap = 0.55, start = ctx.currentTime + 0.45;
    const click = clickBuffer(ctx);
    for (let i = 0; i < N; i++) { const b = ctx.createBufferSource(); b.buffer = click; b.connect(ref); b.start(start + i * gap); }
    const total = 0.45 + N * gap + 0.9;
    const mic = [], rf = [];
    const untap = this.tap(merger, 2, ([m, r]) => { mic.push(m); rf.push(r); });
    await new Promise((r) => setTimeout(r, total * 1000));
    untap();
    try { this.src.disconnect(merger); } catch {}
    try { ref.disconnect(); merger.disconnect(); } catch {}
    if (anyOn && track.applyConstraints) { try { await track.applyConstraints(restore); } catch {} }
    this.setTalk(wasTalking && this.s.mode !== 'hold');
    const res = detectDelays(join(mic), join(rf), ctx.sampleRate, N);
    if (res.ok && this.echo) this.echo.setDelayMs(res.ms);
    if (res.ok && this.echoNode) this.echoNode.port.postMessage({ delayMs: Math.max(1, res.ms - 128 / ctx.sampleRate * 1000) });
    return res;
  }

  /** Throw away the audio engine and build a fresh one (keeps the mic open). On Android this is
   *  the only reliable way back to the normal media output (Bluetooth) after choosing a call-style
   *  output like "Speakerphone". */
  async rebuild() {
    const old = this.ctx; if (!old) return;
    clearInterval(this.timer); clearInterval(this.etimer);
    const wasTalking = this.talking;
    try { if (this.src) this.src.disconnect(); } catch {}
    if (this.effect) { try { this.effect.output.disconnect(); this.effect.dispose(); } catch {} this.effect = null; }
    if (this.sinkEl) { try { this.sinkEl.pause(); this.sinkEl.srcObject = null; } catch {} }
    this.sinkEl = null; this.sinkDest = null; this.viaEl = false;
    this.ctx = null; this.notchHz = []; this.notchAt = 0; this.echoNode = null; this.refDelay = null;
    try { if (old.setSinkId) await old.setSinkId(''); } catch {}
    try { await old.close(); } catch {}
    this.s.output = '';
    const ctx = this.ensureContext();
    try { await ctx.resume(); } catch {}
    if (this.stream) { this.src = ctx.createMediaStreamSource(this.stream); this.src.connect(this.trim); this.loop(); }
    this.setTalk(wasTalking);
    this.emit('rebuilt');
  }
}

/* ---------- helpers ---------- */
function softClipCurve() {
  // linear up to ~-6 dBFS, then a smooth tanh shoulder that never exceeds 1
  const n = 2048, c = new Float32Array(n), knee = 0.5;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1, a = Math.abs(x);
    const y = a <= knee ? a : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee));
    c[i] = Math.sign(x) * y * 0.98;
  }
  return c;
}
function clickBuffer(ctx) {
  const len = Math.round(ctx.sampleRate * 0.012), b = ctx.createBuffer(1, len, ctx.sampleRate), d = b.getChannelData(0);
  // a short rising chirp with a smooth window: sharp onset, easy to find, pleasant enough
  for (let i = 0; i < len; i++) {
    const t = i / ctx.sampleRate, w = Math.sin(Math.PI * i / len);
    d[i] = 0.9 * w * Math.sin(2 * Math.PI * (1500 * t + 0.5 * 250000 * t * t));
  }
  return b;
}
function join(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0), out = new Float32Array(n);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Render a recording into a finished sound button: trim silence, voice effect, optional
 *  "angry" punch (drive + hot compression + bite), pitch, then normalise. Runs offline. */
export async function renderPad(pcm, sampleRate, { effect = 'none', angry = false, pitch = 0 } = {}) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  // trim leading/trailing quiet (keep 40 ms of air)
  let peak = 0; for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  const thr = Math.max(0.01, peak * 0.06), pad = Math.round(0.04 * sampleRate);
  let a = 0, b = pcm.length - 1;
  while (a < b && Math.abs(pcm[a]) < thr) a++;
  while (b > a && Math.abs(pcm[b]) < thr) b--;
  a = Math.max(0, a - pad); b = Math.min(pcm.length - 1, b + pad * 3);
  const clip = pcm.slice(a, b + 1);
  const tail = Math.round(sampleRate * (effect === 'stadium' || effect === 'soundsystem' ? 2.2 : 0.4));
  const ctx = new OAC(1, clip.length + tail, sampleRate);
  const buf = ctx.createBuffer(1, clip.length, sampleRate); buf.getChannelData(0).set(clip);
  const src = ctx.createBufferSource(); src.buffer = buf;
  let node = src;
  const fx = effect && effect !== 'none' ? createEffect(ctx, effect) : null;
  if (fx) { node.connect(fx.input); node = fx.output; }
  if (pitch) { const p = createPitch(ctx); p.setSemitones(pitch); node.connect(p.input); node = p.output; }
  if (angry) {
    const pre = ctx.createGain(); pre.gain.value = 2.2;
    const drive = ctx.createWaveShaper(); const n = 1024, c = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(2.6 * x + 0.15) - Math.tanh(0.15); }
    drive.curve = c; drive.oversample = '4x';
    const dry = ctx.createGain(); dry.gain.value = 0.65; const wet = ctx.createGain(); wet.gain.value = 0.5;
    const bite = ctx.createBiquadFilter(); bite.type = 'peaking'; bite.frequency.value = 2700; bite.Q.value = 0.9; bite.gain.value = 5;
    const body = ctx.createBiquadFilter(); body.type = 'lowshelf'; body.frequency.value = 160; body.gain.value = 3;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -26; comp.knee.value = 4; comp.ratio.value = 7; comp.attack.value = 0.002; comp.release.value = 0.12;
    const sum = ctx.createGain();
    node.connect(dry); dry.connect(sum);
    node.connect(pre); pre.connect(drive); drive.connect(wet); wet.connect(sum);
    sum.connect(body); body.connect(bite); bite.connect(comp); node = comp;
  }
  node.connect(ctx.destination);
  src.start();
  const out = await new Promise((res, rej) => { ctx.oncomplete = (e) => res(e.renderedBuffer); const q = ctx.startRendering(); if (q && q.then) q.then(res, rej); });
  const d = out.getChannelData(0);
  // drop the silent end, normalise to -1 dBFS
  let end = d.length - 1; while (end > 0 && Math.abs(d[end]) < 0.002) end--;
  let pk = 0; for (let i = 0; i <= end; i++) pk = Math.max(pk, Math.abs(d[i]));
  const g = pk > 0 ? 0.89 / pk : 1, res = new Float32Array(end + 1);
  for (let i = 0; i <= end; i++) res[i] = d[i] * g;
  if (fx) try { fx.dispose(); } catch {}
  return res;
}
