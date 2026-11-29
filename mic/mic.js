/* /mic — UI controller. The audio lives in engine.js; effects in fx.js;
   sound buttons in sfx.js; squeal + delay maths in howl.js (unit-tested). */

import { MicEngine, EQ_BANDS, EQ_PRESETS, supported, outputMode, hasOutputChooser, isSecure, isAndroid, renderPad } from '/mic/engine.js?v=be6c4aca7c';
import { EFFECTS } from '/mic/fx.js?v=05e8e54169';
import { SOUNDS, TEST_ID } from '/mic/sfx.js?v=eb62d9ca90';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const RM = (() => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } })();
const KEY = 'szv-mic';

/* ---------- settings ---------- */
const DEF = {
  mode: 'on', boost: 9, eq: [0, 0, 0, 0, 0], eqPreset: 'flat', effect: 'none',
  ns: false, aec: false, agc: false, lowCut: true, leveler: true, guard: true, wake: true,
  input: '', output: '', lastDelay: 0, echo: 'normal', pitch: 0,
};
let S = { ...DEF };
try { const j = JSON.parse(localStorage.getItem(KEY) || 'null'); if (j && typeof j === 'object') S = { ...DEF, ...j }; } catch {}
if (!Array.isArray(S.eq) || S.eq.length !== 5) S.eq = [...DEF.eq];
if (!['off', 'normal', 'strong'].includes(S.echo)) S.echo = 'normal';
// Android: a remembered call-style output ("Speakerphone") kept forcing itself on every visit
// and hid the Bluetooth speaker. Never remember it there.
const ANDROID = isAndroid();
// Same for phone echo cancel: on Android it forces call mode (sound to the phone speaker) on every Go live.
if (ANDROID && (S.output || S.aec)) { S.output = ''; S.aec = false; try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(ANDROID ? { ...S, output: '', aec: false } : S)); } catch {} };

const engine = new MicEngine(S);
const st = { open: false, muted: false, held: false, starting: false };

/* ---------- elements ---------- */
const body = document.body;
const mainBtn = $('#mainBtn'), mainLabel = $('#mainLabel'), statusText = $('#statusText'), hint = $('#hint');
const muteBtn = $('#muteBtn'), muteLabel = $('#muteLabel'), offBtn = $('#offBtn');
const boost = $('#boost'), boostOut = $('#boostOut');
const meter = $('.meter'), meterFill = $('#meterFill'), meterPeak = $('#meterPeak');
const latencyEl = $('#latency'), guardEl = $('#guardState');
const toastEl = $('#toast');

let toastT = 0;
function toast(msg, ms = 2600) {
  toastEl.textContent = msg; toastEl.hidden = false;
  requestAnimationFrame(() => toastEl.classList.add('is-on'));
  clearTimeout(toastT);
  toastT = setTimeout(() => { toastEl.classList.remove('is-on'); setTimeout(() => { if (!toastEl.classList.contains('is-on')) toastEl.hidden = true; }, 400); }, ms);
}
const buzz = (p) => { if (!RM && navigator.vibrate) { try { navigator.vibrate(p); } catch {} } };
const setHint = (html, err = false) => { hint.innerHTML = html; hint.classList.toggle('is-error', err); };
const slider = (el) => { const p = ((el.value - el.min) / (el.max - el.min)) * 100; el.style.setProperty('--p', p + '%'); };

/* ---------- live state ---------- */
const talking = () => st.open && !st.muted && (S.mode === 'on' || st.held);
function sync() {
  const on = talking();
  engine.setTalk(on);
  body.classList.toggle('is-armed', st.open);
  body.classList.toggle('is-live', on);
  body.classList.toggle('is-muted', st.open && st.muted);
  body.classList.toggle('is-hold', S.mode === 'hold');
  mainBtn.setAttribute('aria-pressed', String(on));
  muteBtn.disabled = !st.open; offBtn.disabled = !st.open;
  muteBtn.setAttribute('aria-pressed', String(st.muted));
  muteLabel.textContent = st.muted ? 'Unmute' : 'Mute';

  let label, status;
  if (st.starting) { label = 'Starting…'; status = 'Opening mic'; }
  else if (!st.open) { label = S.mode === 'hold' ? 'Turn on' : 'Go live'; status = 'Ready'; }
  else if (st.muted) { label = 'Muted'; status = 'Muted'; }
  else if (S.mode === 'hold') { label = st.held ? 'Talking' : 'Hold to talk'; status = st.held ? 'Live' : 'Mic ready'; }
  else { label = 'Live'; status = 'Live'; }
  mainLabel.textContent = label; statusText.textContent = status;
  mainBtn.setAttribute('aria-label', !st.open ? `${label}: turn the microphone on` : S.mode === 'hold' ? 'Hold to talk' : 'Live. Tap to stop');
  wake();
}

/* ---------- start / stop ---------- */
async function start() {
  if (st.open || st.starting) return;
  if (!isSecure()) return setHint('The mic only works on a secure (https) page.', true);
  if (!supported()) return setHint('This browser can&rsquo;t use the microphone. Try Chrome, Safari or Firefox.', true);
  st.starting = true; sync();
  try {
    const info = await engine.start();
    st.open = true; st.muted = false;
    buzz(12);
    afterOpen(info);
  } catch (e) {
    console.warn(e);
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') setHint('Microphone is blocked. Allow it for this site (tap <b>How to</b> for your browser), then tap again.', true);
    else if (n === 'NotFoundError' || n === 'OverconstrainedError') setHint('No microphone found on this device.', true);
    else if (n === 'NotReadableError' || n === 'AbortError') setHint('The mic is busy in another app (a call or recorder?). Close it and try again.', true);
    else setHint('Couldn&rsquo;t start the mic. Tap to try again.', true);
  } finally { st.starting = false; sync(); }
}
function afterOpen(info) {
  setHint(S.mode === 'hold'
    ? '<b>Hold the button</b> while you talk. Let go to go quiet.'
    : 'You&rsquo;re live. <b>Point the phone away from the speaker</b> and step back a little.');
  showLatency();
  listDevices();
  if (info && /bluetooth|headset|hands-?free|airpods|buds|\bbt\b/i.test(info.label || '')) $('#inputWarn').hidden = false;
  if (!rafOn) { rafOn = true; requestAnimationFrame(frame); }
}
function stop() {
  engine.stop();
  st.open = false; st.muted = false; st.held = false;
  setHint('Mic is off. Tap to go live again.');
  sync();
}

/* ---------- main button: tap (stay on) or hold (hold to talk) ---------- */
let downId = null;
mainBtn.addEventListener('contextmenu', (e) => e.preventDefault());
mainBtn.addEventListener('pointerdown', (e) => {
  if (S.mode !== 'hold' || !st.open || e.button > 0) return;
  e.preventDefault();
  downId = e.pointerId;
  try { mainBtn.setPointerCapture(e.pointerId); } catch {}
  st.held = true; mainBtn.classList.add('is-pressed'); buzz(8); sync();
});
const release = (e) => {
  if (downId === null || (e && e.pointerId !== downId)) return;
  downId = null; st.held = false; mainBtn.classList.remove('is-pressed'); sync();
};
mainBtn.addEventListener('pointerup', release);
mainBtn.addEventListener('pointercancel', release);
mainBtn.addEventListener('lostpointercapture', release);
mainBtn.addEventListener('click', () => {
  if (st.starting) return;
  if (!st.open) return start();
  if (S.mode === 'on') { st.muted ? (st.muted = false, sync()) : stop(); }
});
window.addEventListener('blur', () => { if (st.held) release({ pointerId: downId }); });

muteBtn.addEventListener('click', () => { st.muted = !st.muted; buzz(10); sync(); });
offBtn.addEventListener('click', stop);

/* keyboard: Space = talk (hold) / toggle (stay on), M = mute */
let spaceDown = false;
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea, [role=dialog]')) return;
  if (e.code === 'Space' && !e.repeat) {
    if (e.target.closest('button') && e.target !== mainBtn) return;
    e.preventDefault();
    if (S.mode === 'hold' && st.open) { spaceDown = true; st.held = true; mainBtn.classList.add('is-pressed'); sync(); }
    else mainBtn.click();
  } else if (e.key === 'm' || e.key === 'M') { if (st.open) muteBtn.click(); }
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && spaceDown) { spaceDown = false; st.held = false; mainBtn.classList.remove('is-pressed'); sync(); }
});

/* ---------- mode switch ---------- */
const modeBox = $('.mode');
function setMode(m) {
  S.mode = m === 'hold' ? 'hold' : 'on'; save();
  modeBox.dataset.v = S.mode;
  modeBox.querySelectorAll('.mode__opt').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === S.mode)));
  st.held = false;
  engine.set({ mode: S.mode });
  if (st.open) afterOpen();
  sync();
}
modeBox.addEventListener('click', (e) => { const b = e.target.closest('.mode__opt'); if (b) setMode(b.dataset.mode); });

/* ---------- volume ---------- */
const fmtDb = (v) => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v) + ' dB';
function setBoost(v) { S.boost = +v; boostOut.textContent = fmtDb(S.boost); slider(boost); engine.set({ boost: S.boost }); }
boost.value = S.boost; setBoost(S.boost);
boost.addEventListener('input', () => setBoost(boost.value));
boost.addEventListener('change', save);

/* ---------- voice effects ---------- */
const fxBox = $('#fxChips'), fxNote = $('#fxNote');
{
  let lastGroup = null, html = '';
  const grouped = EFFECTS.some((f) => f.group);
  for (const f of EFFECTS) {
    if (grouped && f.group !== lastGroup) { lastGroup = f.group; html += `<span class="fxgroup" aria-hidden="true">${esc(f.group || '')}</span>`; }
    html += `<button type="button" role="radio" class="fx" data-id="${esc(f.id)}" aria-checked="false"><b>${esc(f.name)}</b><span>${esc(f.hint || '')}</span></button>`;
  }
  fxBox.innerHTML = html;
}
function setFx(id) {
  if (!EFFECTS.some((f) => f.id === id)) id = 'none';
  S.effect = id; save();
  fxBox.querySelectorAll('.fx').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.id === id)));
  engine.set({ effect: id });
  if (id === 'none') fxNote.textContent = '';
}
fxBox.addEventListener('click', (e) => { const b = e.target.closest('.fx'); if (b) { setFx(b.dataset.id); buzz(6); } });
engine.addEventListener('effect', (e) => {
  const { id, latencyMs } = e.detail;
  const f = EFFECTS.find((x) => x.id === id);
  fxNote.textContent = id === 'none' ? '' : `${f ? f.name : id} on${latencyMs >= 15 ? ` · adds ~${Math.round(latencyMs)} ms` : ''}`;
  showLatency();
});

/* ---------- pitch slider (on top of any voice) ---------- */
const pitchEl = $('#pitch'), pitchOut = $('#pitchOut');
const fmtSemi = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v);
function setPitch(v) { S.pitch = Math.max(-12, Math.min(12, Math.round(+v || 0))); pitchEl.value = S.pitch; pitchOut.textContent = fmtSemi(S.pitch); slider(pitchEl); engine.set({ pitch: S.pitch }); }
pitchEl.addEventListener('input', () => setPitch(pitchEl.value));
pitchEl.addEventListener('change', save);
$('#pitchReset').addEventListener('click', () => { setPitch(0); save(); });

/* ---------- sound buttons ---------- */
const A = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const PAD_ICONS = {
  chime: `<svg ${A}><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/></svg>`,
  airhorn: `<svg ${A}><path d="M3.5 10v4h3l9 5V5l-9 5zM18.5 9a4 4 0 0 1 0 6"/></svg>`,
  applause: `<svg ${A}><path d="M12 3v3M5.5 5.5l2 2M18.5 5.5l-2 2M7 21l-2.5-6.5a1.6 1.6 0 0 1 3-1.1l1 2.1V8.5a1.5 1.5 0 0 1 3 0V13l.5-4a1.5 1.5 0 0 1 3 .3V15c0 3.5-2 6-5 6z"/></svg>`,
  drumroll: `<svg ${A}><ellipse cx="12" cy="11" rx="8" ry="3"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6M4.5 3.5l6 6M19.5 3.5l-6 6"/></svg>`,
  rimshot: `<svg ${A}><ellipse cx="12" cy="8" rx="8.5" ry="2.5"/><path d="M12 10.5V20M8.5 20h7M3 4l3 2"/></svg>`,
  tada: `<svg ${A}><path d="m12 3.5 2.4 5 5.4.7-4 3.8 1 5.4L12 15.8l-4.8 2.6 1-5.4-4-3.8 5.4-.7z"/></svg>`,
  buzzer: `<svg ${A}><circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6M15 9l-6 6"/></svg>`,
  ding: `<svg ${A}><circle cx="12" cy="12" r="8.5"/><path d="m8.2 12.3 2.6 2.6 5-5.6"/></svg>`,
  dubsiren: `<svg ${A}><path d="M6 18v-6a6 6 0 0 1 12 0v6M4 18h16M12 3v2M4.5 6l1.4 1.4M19.5 6l-1.4 1.4"/></svg>`,
  rewind: `<svg ${A}><path d="M11 7 5 12l6 5zM19 7l-6 5 6 5z"/></svg>`,
  bighorn: `<svg ${A}><path d="M3.5 10v4h3l9 5V5l-9 5zM18 8.5l2-1.5M18.5 12h2.5M18 15.5l2 1.5"/></svg>`,
};
const PAD_DEF = `<svg ${A}><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>`;
const pads = $('#pads');
PAD_ICONS.tabelclat = `<svg ${A}><circle cx="12" cy="12" r="8.5"/><path d="M8 9.2l2.4 1.1M16 9.2l-2.4 1.1M8.6 16.2c1.9-1.6 4.9-1.6 6.8 0"/></svg>`;
const PAD_MAKE = `<svg ${A}><path d="M12 5v14M5 12h14"/></svg>`;
/* recorded clips shipped with the site (see mic/sounds/CREDITS.md) */
const FILE_PADS = [{ id: 'tabelclat', name: 'Tabelclat', url: '/mic/sounds/tabelclat.mp3' }];

/* your own buttons live in IndexedDB on this device only */
const DB = (() => {
  let p = null;
  const open = () => p || (p = new Promise((res, rej) => {
    try {
      const r = indexedDB.open('szv-mic', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('pads', { keyPath: 'id' });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction('pads', mode); const st = t.objectStore('pads'); const out = fn(st); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error); }); };
  return {
    all: () => tx('readonly', (st) => st.getAll()).catch(() => []),
    put: (v) => tx('readwrite', (st) => st.put(v)),
    del: (id) => tx('readwrite', (st) => st.delete(id)),
  };
})();
let mine = [];

function padHtml(id, name, icon, kind) {
  return `<button type="button" class="pad${kind === 'mine' ? ' is-mine' : ''}${kind === 'make' ? ' pad--make' : ''}" data-id="${esc(id)}" data-kind="${kind}">${icon}<b>${esc(name)}</b><i></i></button>`;
}
async function renderPads() {
  try { mine = (await DB.all()).sort((a, b) => a.created - b.created); } catch { mine = []; }
  pads.innerHTML = SOUNDS.filter((s) => s.id !== TEST_ID).map((s) => padHtml(s.id, s.name, PAD_ICONS[s.id] || PAD_DEF, 'synth')).join('')
    + FILE_PADS.map((f) => padHtml(f.id, f.name, PAD_ICONS[f.id] || PAD_DEF, 'file')).join('')
    + mine.map((m) => padHtml(m.id, m.name, PAD_DEF, 'mine')).join('')
    + padHtml('make', 'Make your own', PAD_MAKE, 'make');
}
renderPads();

function progress(b, d) {
  const bar = $('i', b);
  b.classList.add('is-on');
  bar.style.transition = 'none'; bar.style.transform = 'scaleX(0)';
  void bar.offsetWidth;
  bar.style.transition = `transform ${d}s linear`; bar.style.transform = 'scaleX(1)';
  clearTimeout(b._t);
  b._t = setTimeout(() => { b.classList.remove('is-on'); bar.style.transition = 'transform .3s'; bar.style.transform = 'scaleX(0)'; }, d * 1000);
}
function bufferFrom(pcm, sr) {
  const ctx = engine.ensureContext(), buf = ctx.createBuffer(1, pcm.length, sr); buf.getChannelData(0).set(pcm); return buf;
}
async function playPad(b) {
  const kind = b.dataset.kind, id = b.dataset.id;
  if (kind === 'make') return openMaker();
  buzz(10);
  try {
    let h;
    if (kind === 'synth') h = await engine.sound(id);
    else if (kind === 'file') { b.classList.add('is-loading'); h = await engine.playFile(FILE_PADS.find((f) => f.id === id).url); b.classList.remove('is-loading'); }
    else {
      const m = mine.find((x) => x.id === id); if (!m) return;
      await engine.resume(); const buf = bufferFrom(m.pcm, m.sr); engine.playBuffer(buf); h = { duration: buf.duration };
    }
    progress(b, (h && h.duration) || 1);
  } catch (err) { console.warn(err); b.classList.remove('is-loading'); toast('Couldn’t play that sound.'); }
}
// tap plays; long-press on one of yours offers delete (finger may wobble ~10px)
let press = null;
// Android/Chrome turn a ~0.5 s hold into their own long-press (contextmenu) and cancel the pointer,
// so treat that as our long-press too
pads.addEventListener('contextmenu', (e) => {
  const b = e.target.closest('.pad'); if (!b) return;
  e.preventDefault();
  if (b.dataset.kind === 'mine') { if (press) { clearTimeout(press.t); press.long = true; } if (!delId) { buzz(20); askDelete(b.dataset.id); } }
});
pads.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.pad'); if (!b || e.button > 0) return;
  press = { b, x: e.clientX, y: e.clientY, long: false, t: 0 };
  if (b.dataset.kind === 'mine') press.t = setTimeout(() => { if (press && press.b === b) { press.long = true; buzz(20); if (!delId) askDelete(b.dataset.id); } }, 450);
});
pads.addEventListener('pointermove', (e) => { if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) { clearTimeout(press.t); press = null; } });
const endPress = (e, fire) => { if (!press) return; if (!fire && press.long) { press = null; return; } clearTimeout(press.t); const p = press; press = null; if (fire && !p.long) playPad(p.b); };
pads.addEventListener('pointerup', (e) => endPress(e, true));
pads.addEventListener('pointercancel', (e) => endPress(e, false));
pads.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('.pad')) { e.preventDefault(); playPad(e.target.closest('.pad')); } });

/* ---------- make a sound button ---------- */
const makeSheet = $('#makeSheet'), mkRec = $('#mkRec'), mkRecLabel = $('#mkRecLabel'), mkWave = $('#mkWave'), mkStep2 = $('#mkStep2');
const mkFx = $('#mkFx'), mkAngry = $('#mkAngry'), mkPitch = $('#mkPitch'), mkPitchOut = $('#mkPitchOut'), mkName = $('#mkName');
const MK = { raw: null, sr: 48000, effect: 'selecta', angry: true, pitch: 0, recording: false, mutedBefore: false };
mkFx.innerHTML = EFFECTS.map((f) => `<button type="button" role="radio" class="fx" data-id="${esc(f.id)}" aria-checked="${f.id === MK.effect}"><b>${esc(f.name)}</b></button>`).join('');
mkFx.addEventListener('click', (e) => { const b = e.target.closest('.fx'); if (!b) return; MK.effect = b.dataset.id; mkFx.querySelectorAll('.fx').forEach((x) => x.setAttribute('aria-checked', String(x === b))); });
mkAngry.addEventListener('click', () => { MK.angry = !MK.angry; mkAngry.setAttribute('aria-checked', String(MK.angry)); });
mkPitch.addEventListener('input', () => { MK.pitch = +mkPitch.value; mkPitchOut.textContent = fmtSemi(MK.pitch); slider(mkPitch); });
slider(mkPitch);
async function openMaker() {
  if (!st.open) { await start(); if (!st.open) return; }
  MK.mutedBefore = st.muted; st.muted = true; MK.active = true; sync();          // speaker quiet while you make it
  MK.raw = null; mkStep2.hidden = true; mkRecLabel.textContent = 'Tap to record'; mkRec.classList.remove('is-on');
  mkName.value = '';
  const g = mkWave.getContext('2d'); g.clearRect(0, 0, mkWave.width, mkWave.height);
  openSheet(makeSheet);
}
function closeMakerCleanup() { if (!MK.active) return; MK.active = false; if (MK.recording && engine.stopRaw) engine.stopRaw(); if (st.open) { st.muted = MK.mutedBefore; sync(); } }
mkRec.addEventListener('click', async () => {
  if (MK.recording) { engine.stopRaw && engine.stopRaw(); return; }
  MK.recording = true; mkRec.classList.add('is-on'); buzz(12);
  const SECS = 4, live = new Float32Array(Math.round(SECS * engine.ctx.sampleRate)); let at = 0;
  try {
    MK.raw = await engine.recordRaw(SECS, (p, chunk) => {
      const n = Math.min(chunk.length, live.length - at); if (n > 0) { live.set(chunk.subarray(0, n), at); at += n; }
      mkRecLabel.textContent = `Recording… ${Math.max(0, Math.ceil(SECS * (1 - p)))}s · tap to stop`;
      drawWaveTo(mkWave, live.subarray(0, Math.max(1, at)));
    });
    MK.sr = engine.ctx.sampleRate;
    drawWaveTo(mkWave, MK.raw);
    mkStep2.hidden = false; mkRecLabel.textContent = 'Record again';
  } catch (e) { console.warn(e); toast('Couldn’t record.'); }
  MK.recording = false; mkRec.classList.remove('is-on');
});
async function renderMine() { return renderPad(MK.raw, MK.sr, { effect: MK.effect, angry: MK.angry, pitch: MK.pitch }); }
$('#mkPreview').addEventListener('click', async () => {
  if (!MK.raw) return;
  try { const pcm = await renderMine(); await engine.resume(); engine.playBuffer(bufferFrom(pcm, MK.sr)); }
  catch (e) { console.warn(e); toast('Couldn’t make the preview.'); }
});
$('#mkSave').addEventListener('click', async () => {
  if (!MK.raw) return;
  const name = (mkName.value.trim() || `My sound ${mine.length + 1}`).slice(0, 16);
  try {
    const pcm = await renderMine();
    await DB.put({ id: 'm' + Date.now().toString(36), name, sr: MK.sr, pcm, created: Date.now() });
    await renderPads();
    closeSheet();
    toast(`“${name}” is on your sound buttons`);
  } catch (e) { console.warn(e); toast('Couldn’t save it (storage blocked?)'); }
});
let delId = null, delSheetClose = null;
function askDelete(id) { const m = mine.find((x) => x.id === id); if (!m) return; delId = id; $('#delName').textContent = m.name; openSheet($('#delSheet')); }
delSheetClose = () => { delId = null; };
$('#delYes').addEventListener('click', async () => { if (!delId) return; try { await DB.del(delId); } catch {} delId = null; await renderPads(); closeSheet(); toast('Deleted'); });

/* ---------- equalizer ---------- */
const eqBox = $('#eq'), eqPresets = $('#eqPresets');
eqPresets.innerHTML = EQ_PRESETS.map((p) => `<button type="button" role="radio" class="fx" data-id="${esc(p.id)}" aria-checked="false"><b>${esc(p.name)}</b></button>`).join('');
const fmtHz = (hz) => hz >= 1000 ? (hz / 1000) + ' kHz' : hz + ' Hz';
eqBox.innerHTML = EQ_BANDS.map((b, i) => `<div class="eqrow"><label for="eq${i}">${esc(b.name)}<small>${esc(fmtHz(b.hz))}</small></label><input class="mid" type="range" id="eq${i}" data-i="${i}" min="-12" max="12" step="1" value="0"><output class="mono" for="eq${i}" id="eqo${i}">0</output></div>`).join('');
const eqInputs = [...eqBox.querySelectorAll('input')];
const fmtG = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v);
function paintEq() {
  eqInputs.forEach((el, i) => { el.value = S.eq[i]; slider(el); $('#eqo' + i).textContent = fmtG(S.eq[i]); });
  eqPresets.querySelectorAll('.fx').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.id === S.eqPreset)));
}
function setPreset(id) {
  const p = EQ_PRESETS.find((x) => x.id === id) || EQ_PRESETS[0];
  S.eq = [...p.g]; S.eqPreset = p.id; save(); paintEq(); engine.set({ eq: S.eq });
}
eqPresets.addEventListener('click', (e) => { const b = e.target.closest('.fx'); if (b) { setPreset(b.dataset.id); buzz(6); } });
eqBox.addEventListener('input', (e) => {
  const el = e.target; if (!el.matches('input')) return;
  S.eq[+el.dataset.i] = +el.value;
  const match = EQ_PRESETS.find((p) => p.g.every((g, i) => g === S.eq[i]));
  S.eqPreset = match ? match.id : '';
  paintEq(); engine.set({ eq: [...S.eq] });
});
eqBox.addEventListener('change', save);
// double-tap a slider's label to zero just that band
eqBox.addEventListener('dblclick', (e) => { const r = e.target.closest('.eqrow label'); if (!r) return; const i = +r.htmlFor.slice(2); S.eq[i] = 0; S.eqPreset = ''; paintEq(); engine.set({ eq: [...S.eq] }); save(); });
$('#eqReset').addEventListener('click', () => setPreset('flat'));

/* ---------- toggles ---------- */
const TOGGLES = [
  { k: 'guard',   name: 'Squeal guard',     tip: 'Hears feedback starting and cuts that pitch' },
  { k: 'ns',      name: 'Noise reduction',  tip: 'Quiets fans, traffic and crowd. Slightly less natural', reopen: true },
  { k: 'aec',     name: 'Phone echo cancel', tip: ANDROID ? 'Call-mode processing. On Android it can pull sound off Bluetooth or sound like a phone call. Use Echo killer instead' : 'The phone’s call-style echo cancelling. Can sound thinner; Echo killer is usually better', reopen: true },
  { k: 'agc',     name: 'Auto volume',      tip: 'The phone evens out your level for you', reopen: true },
  { k: 'leveler', name: 'Leveler',          tip: 'Keeps loud and soft words even, stops blasts' },
  { k: 'lowCut',  name: 'Rumble filter',    tip: 'Removes handling noise, wind and boom' },
  { k: 'wake',    name: 'Keep screen on',   tip: 'Most phones pause the mic when the screen locks' },
];
const togBox = $('#toggles');
togBox.innerHTML = TOGGLES.map((t) => `<button type="button" role="switch" class="tog" data-k="${t.k}" aria-checked="false"><span><b>${esc(t.name)}</b><small>${esc(t.tip)}</small></span><i class="sw" aria-hidden="true"></i></button>`).join('');
const paintToggles = () => togBox.querySelectorAll('.tog').forEach((b) => b.setAttribute('aria-checked', String(!!S[b.dataset.k])));
togBox.addEventListener('click', async (e) => {
  const b = e.target.closest('.tog'); if (!b) return;
  const t = TOGGLES.find((x) => x.k === b.dataset.k);
  // Android + phone echo cancel: warn first (it moves sound off Bluetooth), second tap turns it on
  if (ANDROID && t.k === 'aec' && !S.aec && !b.classList.contains('is-armed')) {
    b.classList.add('is-armed');
    const small = $('small', b), tip = small.textContent;
    small.innerHTML = '<b class="warn-inline">Heads up:</b> on Android this switches to phone-call mode and <b>moves the sound to your phone&rsquo;s speaker</b>. Tap again to turn it on anyway. Turning it off brings Bluetooth back.';
    clearTimeout(b._arm);
    b._arm = setTimeout(() => { b.classList.remove('is-armed'); small.textContent = tip; }, 6000);
    buzz(12);
    return;
  }
  if (b.classList.contains('is-armed')) { clearTimeout(b._arm); b.classList.remove('is-armed'); $('small', b).textContent = t.tip; }
  S[t.k] = !S[t.k]; save(); paintToggles(); buzz(6);
  if (t.k === 'guard') paintGuard();
  if (t.k === 'wake') wake();
  if (t.reopen) {
    if (st.open) {
      try {
        await engine.reopen({ [t.k]: S[t.k] });
        // Android: leaving call mode doesn't always hand the sound back to Bluetooth by itself.
        // Rebuilding the audio engine does (same as "Bluetooth / connected speaker" in Playing on).
        if (ANDROID && !S.aec) { await engine.rebuild(); S.output = ''; }
        toast(ANDROID && t.k === 'aec'
          ? (S.aec ? 'Phone echo cancel on. Sound moved to the phone speaker.' : 'Phone echo cancel off. Back to Bluetooth.')
          : `${t.name} ${S[t.k] ? 'on' : 'off'}`, 3200);
        paintSpeaker();
      } catch { toast('Couldn’t reopen the mic.'); stop(); }
    }
    else engine.set({ [t.k]: S[t.k] });
  } else engine.set({ [t.k]: S[t.k] });
});

/* ---------- echo killer ---------- */
const echoSeg = $('#echoSeg'), echoState = $('#echoState');
function setEcho(m) {
  S.echo = ['off', 'normal', 'strong'].includes(m) ? m : 'normal'; save();
  echoSeg.dataset.v = S.echo;
  echoSeg.querySelectorAll('.mode__opt').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.echo === S.echo)));
  engine.set({ echo: S.echo });
  paintEcho(null);
}
echoSeg.addEventListener('click', (e) => { const b = e.target.closest('.mode__opt'); if (b) { setEcho(b.dataset.echo); buzz(6); } });
function paintEcho(d) {
  echoState.classList.remove('is-cut');
  if (S.echo === 'off') { echoState.textContent = 'Off'; return; }
  if (!st.open || !d) { echoState.textContent = S.echo === 'strong' ? 'Strong · ready' : 'Ready'; return; }
  if (!d.delayMs) { echoState.textContent = 'Learning your speaker…'; return; }
  if (d.cutting) { echoState.textContent = `Cutting echo · ${d.delayMs} ms`; echoState.classList.add('is-cut'); return; }
  echoState.textContent = `Locked on · ${d.delayMs} ms`;
}
engine.addEventListener('echo', (e) => paintEcho(e.detail));

/* ---------- squeal guard readout ---------- */
let guardT = 0;
function paintGuard(text) {
  guardEl.classList.toggle('is-off', !S.guard);
  guardEl.classList.toggle('is-hit', !!text);
  guardEl.textContent = text || (S.guard ? 'Squeal guard on' : 'Squeal guard off');
}
engine.addEventListener('squeal', (e) => {
  const d = e.detail; if (d.cleared) return paintGuard();
  const khz = d.hz >= 1000 ? (d.hz / 1000).toFixed(1) + ' kHz' : Math.round(d.hz) + ' Hz';
  paintGuard(`Squeal caught · ${khz}`);
  if (d.ducked) toast('Feedback! Turned it down for a moment. Step away from the speaker or lower the volume.', 4200);
  clearTimeout(guardT); guardT = setTimeout(() => paintGuard(), 3500);
});

/* ---------- latency ---------- */
function showLatency() {
  const l = engine.latency();
  if (!l) { latencyEl.textContent = S.lastDelay ? `Delay ${S.lastDelay} ms (measured)` : 'Delay —'; return; }
  const phone = Math.round(l.total * 1000);
  latencyEl.textContent = S.lastDelay ? `Delay ${S.lastDelay} ms (measured)` : `Phone delay ~${phone} ms`;
  latencyEl.title = `This page + phone: ~${phone} ms. Bluetooth adds its own (usually 100–300 ms). Use Measure delay for the real total.`;
}

/* ---------- tests ---------- */
const result = $('#testResult');
const testTone = $('#testTone'), testDelay = $('#testDelay'), testRec = $('#testRec');
testTone.addEventListener('click', async () => {
  testTone.classList.add('is-busy');
  try {
    const h = await engine.sound(TEST_ID);
    result.innerHTML = 'Playing a chime and a soft tone. <b>Hear it from the speaker?</b> You&rsquo;re connected. Hear it from the phone? Pair the speaker in Bluetooth settings.';
    setTimeout(() => testTone.classList.remove('is-busy'), ((h && h.duration) || 2) * 1000);
  } catch { testTone.classList.remove('is-busy'); result.textContent = 'Couldn’t play the test sound.'; }
});
testDelay.addEventListener('click', async () => {
  if (!st.open) { await start(); if (!st.open) return; }
  testDelay.disabled = true; testDelay.classList.add('is-busy');
  result.innerHTML = 'Listening&hellip; keep the room quiet for 3 seconds.';
  try {
    const r = await engine.measureDelay();
    if (r.ok) {
      S.lastDelay = r.ms; save(); showLatency();
      const feel = r.ms < 80 ? 'Basically instant.' : r.ms < 160 ? 'Barely noticeable.' : r.ms < 280 ? 'Normal for Bluetooth: a small echo if you stand close.' : 'On the slow side; that&rsquo;s the speaker&rsquo;s Bluetooth. A wired speaker or a newer one helps.';
      result.innerHTML = `<big>${r.ms} ms</big> mic &rarr; speaker &rarr; back. ${feel}`;
    } else {
      result.innerHTML = 'Couldn&rsquo;t hear the clicks. <b>Turn the speaker up</b>, hold the phone near it, and try again.';
    }
  } catch (e) { console.warn(e); result.textContent = 'The delay test didn’t work on this device.'; }
  testDelay.disabled = false; testDelay.classList.remove('is-busy');
});

const recBox = $('#rec'), recWave = $('#recWave'), recText = $('#recText'), recAgain = $('#recAgain');
let lastRec = null;
function drawWave(buf, upto = 1) { drawWaveTo(recWave, buf, upto); }
function drawWaveTo(c, buf, upto = 1) {
  const dpr = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const data = buf.getChannelData ? buf.getChannelData(0) : buf;
  const cols = Math.floor(w / 3), per = Math.max(1, Math.floor(data.length / cols)), pal = colors();
  const grd = g.createLinearGradient(0, 0, w, 0); grd.addColorStop(0, pal.a1); grd.addColorStop(.5, pal.a3); grd.addColorStop(1, pal.a2);
  g.fillStyle = grd;
  for (let i = 0; i < cols * upto; i++) {
    let m = 0; for (let j = i * per; j < (i + 1) * per && j < data.length; j++) { const a = Math.abs(data[j]); if (a > m) m = a; }
    const bh = Math.max(2, Math.min(1, m * 1.6) * (h - 8));
    g.fillRect(i * 3, (h - bh) / 2, 2, bh);
  }
}
testRec.addEventListener('click', async () => {
  if (!st.open) { await start(); if (!st.open) return; }
  testRec.disabled = true; testRec.classList.add('is-busy');
  recBox.hidden = false; recAgain.hidden = true;
  const SECS = 5, live = new Float32Array(Math.round(SECS * engine.ctx.sampleRate)); let at = 0;
  recText.textContent = 'Recording… talk now (speaker is quiet)';
  result.textContent = '';
  try {
    const buf = await engine.recordTest(SECS, (p, chunk) => {
      const n = Math.min(chunk.length, live.length - at); if (n > 0) { live.set(chunk.subarray(0, n), at); at += n; }
      recText.textContent = `Recording… ${Math.max(0, Math.ceil(SECS * (1 - p)))}s`;
      drawWave(live, 1);
    });
    lastRec = buf; drawWave(buf);
    playRec();
  } catch (e) { console.warn(e); recText.textContent = 'Couldn’t record on this device.'; }
  testRec.disabled = false; testRec.classList.remove('is-busy');
  sync();
});
function playRec() {
  if (!lastRec) return;
  recText.textContent = 'Playing back on the speaker…';
  recAgain.hidden = true;
  engine.playBuffer(lastRec, () => { recText.textContent = 'That’s how you sound with these settings.'; recAgain.hidden = false; });
}
recAgain.addEventListener('click', playRec);

/* ---------- devices ---------- */
const inputSel = $('#inputSel');
async function listDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let devs = [];
  try { devs = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  const ins = devs.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const cur = engine.info().deviceId;
  inputSel.innerHTML = '<option value="">Phone default</option>' + ins.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Microphone ${i + 1}`)}</option>`).join('');
  inputSel.value = S.input && ins.some((d) => d.deviceId === S.input) ? S.input : '';
  const usedLabel = (ins.find((d) => d.deviceId === (S.input || cur)) || {}).label || engine.info().label;
  $('#inputWarn').hidden = !/bluetooth|headset|hands-?free|airpods|buds|\bbt\b/i.test(usedLabel || '');
  paintSpeaker();
}
inputSel.addEventListener('change', async () => {
  S.input = inputSel.value; save();
  if (st.open) { try { await engine.reopen({ input: S.input }); toast('Switched microphone'); listDevices(); } catch { toast('Couldn’t switch microphone.'); } }
  else engine.set({ input: S.input });
});
engine.addEventListener('input-reset', () => { S.input = ''; save(); toast('That mic is gone. Using the default one.'); });
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    // a picked speaker that vanished (Bluetooth off): fall back to the default quietly
    if (S.output) {
      const { list } = await engine.outputs();
      if (list.length && !list.some((d) => d.id === S.output)) { try { await engine.setOutput(''); } catch {} S.output = ''; save(); toast('That speaker disconnected. Back to the default.'); }
    }
    if (st.open) { listDevices(); toast('Audio device changed', 1800); } else paintSpeaker();
    if (!spkSheet.hidden) renderOutputs();
  });
}

/* ---------- interruptions (calls, Bluetooth drop, screen lock) ---------- */
engine.addEventListener('ended', () => { stop(); setHint('The mic was interrupted (a call or another app?). Tap to go live again.', true); });
engine.addEventListener('state', async (e) => {
  if (!st.open) return;
  if (e.detail === 'suspended' || e.detail === 'interrupted') setHint('Audio paused by the phone. <b>Tap the button</b> to resume.', true);
  else if (e.detail === 'running') afterOpen();
});
mainBtn.addEventListener('pointerdown', () => { if (engine.ctx && engine.ctx.state !== 'running') engine.resume(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { if (st.open) engine.resume(); wake(); }
});

/* ---------- screen wake lock ---------- */
let lock = null;
async function wake() {
  const want = st.open && S.wake && document.visibilityState === 'visible';
  if (!('wakeLock' in navigator)) return;
  try {
    if (want && !lock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); }
    else if (!want && lock) { await lock.release(); lock = null; }
  } catch { lock = null; }
}

/* ---------- meter + ring ---------- */
let pal = null;
function colors() {
  if (pal) return pal;
  try { const p = window.SZVTheme && SZVTheme.palette(); if (p) return (pal = { a1: p.a1, a2: p.a2, a3: p.a3 }); } catch {}
  return (pal = { a1: '#8b5cf6', a2: '#22d3ee', a3: '#e879f9' });
}
try { window.SZVTheme && SZVTheme.on(() => { pal = null; drawIdle(); }); } catch {}

const ring = $('#ring');
let rafOn = false, smooth = 0, peakHold = 0, peakT = 0, hotT = 0, freq = null;
function sizeRing() {
  const dpr = Math.min(2, devicePixelRatio || 1), w = ring.clientWidth;
  if (!w) return false;
  if (ring.width !== Math.round(w * dpr)) { ring.width = ring.height = Math.round(w * dpr); }
  return dpr;
}
function drawRing(level, bins) {
  const dpr = sizeRing(); if (!dpr) return;
  const g = ring.getContext('2d'), W = ring.width / dpr, c = W / 2;
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, W);
  const p = colors(), r0 = W * 0.33, on = body.classList.contains('is-live');
  const grd = g.createLinearGradient(0, 0, W, W); grd.addColorStop(0, p.a1); grd.addColorStop(.5, p.a3); grd.addColorStop(1, p.a2);
  // base hairline ring
  g.beginPath(); g.arc(c, c, r0, 0, Math.PI * 2); g.strokeStyle = 'rgba(255,255,255,.08)'; g.lineWidth = 1; g.stroke();
  if (!bins || RM) {
    // calm: one smooth arc that fills with your level
    g.beginPath(); g.lineCap = 'round';
    g.arc(c, c, r0, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, level));
    g.strokeStyle = grd; g.lineWidth = on ? 5 : 3; g.globalAlpha = on ? 1 : .45; g.stroke(); g.globalAlpha = 1;
    return;
  }
  // bars: log-spaced bands, mirrored left/right
  const N = 48, maxL = W * 0.15;
  g.strokeStyle = grd; g.lineCap = 'round'; g.lineWidth = Math.max(2, W / 120); g.globalAlpha = on ? 1 : .4;
  for (let i = 0; i < N; i++) {
    const t = i / N, bi = Math.min(bins.length - 1, Math.floor(2 + Math.pow(t, 1.8) * bins.length * 0.45));
    const v = (bins[bi] / 255) * (0.5 + level);
    const len = 3 + v * maxL;
    for (const s of [1, -1]) {
      const a = -Math.PI / 2 + s * (t + 0.5 / N) * Math.PI;
      const x = Math.cos(a), y = Math.sin(a);
      g.beginPath(); g.moveTo(c + x * (r0 + 4), c + y * (r0 + 4)); g.lineTo(c + x * (r0 + 4 + len), c + y * (r0 + 4 + len)); g.stroke();
    }
  }
  g.globalAlpha = 1;
}
function drawIdle() { if (!rafOn) drawRing(0, null); }

function frame() {
  if (!st.open) { rafOn = false; smooth = 0; paintMeter(0, 0); drawRing(0, null); body.style.setProperty('--live', 0); return; }
  const lv = engine.level();
  // map -60..0 dBFS to 0..1
  const norm = Math.max(0, Math.min(1, (lv.db + 60) / 60));
  smooth += (norm - smooth) * (norm > smooth ? (RM ? .25 : .5) : (RM ? .06 : .12));
  const pk = Math.max(0, Math.min(1, (20 * Math.log10(lv.peak || 1e-5) + 60) / 60));
  const now = performance.now();
  if (pk >= peakHold || now - peakT > 900) { peakHold = pk; peakT = now; }
  if (lv.peak > 0.7) hotT = now;
  paintMeter(smooth, peakHold);
  meter.classList.toggle('is-hot', now - hotT < 600);
  body.style.setProperty('--live', talking() ? smooth.toFixed(3) : 0);
  if (!RM) { if (!freq) freq = new Uint8Array(engine.meter.frequencyBinCount); engine.meter.getByteFrequencyData(freq); }
  drawRing(smooth, RM ? null : freq);
  if (document.visibilityState === 'visible') requestAnimationFrame(frame);
  else setTimeout(() => requestAnimationFrame(frame), 500);
}
function paintMeter(v, pk) {
  meterFill.style.transform = `scaleX(${v.toFixed(3)})`;
  meterPeak.style.left = `calc(${(pk * 100).toFixed(1)}% - 2px)`;
}

/* ---------- sheets (how-to + speaker) ---------- */
const sheet = $('#sheet'), back = $('#sheetBack');
let lastFocus = null, openEl = null, openedAt = 0;
function openSheet(el = sheet) {
  if (openEl) closeSheet(true);
  lastFocus = document.activeElement; openEl = el; openedAt = performance.now();
  el.hidden = back.hidden = false;
  requestAnimationFrame(() => { el.classList.add('is-open'); back.classList.add('is-open'); el.focus(); });
}
function closeSheet(instant) {
  const el = openEl; if (!el) return;
  if (el === makeSheet) closeMakerCleanup();
  if (el.id === 'delSheet' && delSheetClose) setTimeout(delSheetClose, 50);
  openEl = null;
  el.classList.remove('is-open'); back.classList.remove('is-open');
  if (instant === true) { el.hidden = true; return; }
  setTimeout(() => { if (openEl !== el) el.hidden = true; if (!openEl) back.hidden = true; }, 400);
  if (lastFocus) lastFocus.focus();
}
$('#guideBtn').addEventListener('click', () => openSheet(sheet));
$('#sheetClose').addEventListener('click', closeSheet);
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeSheet));
// ignore the 'ghost' tap that follows lifting the finger after a long-press opened a sheet
back.addEventListener('click', () => { if (performance.now() - openedAt > 450) closeSheet(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openEl) closeSheet(); });

/* ---------- speaker picker ---------- */
const spkBtn = $('#spkBtn'), spkName = $('#spkName'), spkIcon = $('#spkIcon');
const spkSheet = $('#spkSheet'), outsBox = $('#outs'), spkNote = $('#spkNote'), spkChoose = $('#spkChoose');
const OUT_ICONS = {
  bt: `<svg ${A}><path d="m7 7.5 10 9-5 4.5v-18l5 4.5-10 9"/></svg>`,
  phone: `<svg ${A}><rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>`,
  head: `<svg ${A}><path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3.5" y="14" width="4" height="6.5" rx="1.5"/><rect x="16.5" y="14" width="4" height="6.5" rx="1.5"/></svg>`,
  tv: `<svg ${A}><rect x="2.5" y="4.5" width="19" height="12.5" rx="2"/><path d="M8 20.5h8"/></svg>`,
  spk: `<svg ${A}><rect x="5.5" y="2.5" width="13" height="19" rx="3"/><circle cx="12" cy="14.5" r="3.5"/><circle cx="12" cy="7" r="1.2"/></svg>`,
};
const kindOf = (label = '') => {
  const l = label.toLowerCase();
  if (/head(phone|set)|earphone|airpods|buds|beats/.test(l)) return 'head';
  if (/bluetooth|jbl|bose|sony|soundlink|soundcore|anker|ultimate ears|\bue\b|boom|flip|charge|marshall|harman|tribit|\bbt\b/.test(l)) return 'bt';
  if (/hdmi|display|tv|monitor/.test(l)) return 'tv';
  if (/built-?in|internal|phone|speakerphone|earpiece|macbook|laptop/.test(l)) return 'phone';
  return 'spk';
};
let outCache = { list: [], def: '' };
async function paintSpeaker() {
  const mode = outputMode();
  if (mode === 'none') {
    spkName.textContent = 'Whatever your phone is using';
    spkIcon.innerHTML = OUT_ICONS.phone;
    return;
  }
  outCache = await engine.outputs();
  const cur = S.output && outCache.list.find((d) => d.id === S.output);
  const callMode = ANDROID && S.aec && st.open;
  const label = callMode ? 'Phone speaker (echo cancel on)' : cur ? (cur.label || 'Chosen speaker') : ANDROID ? 'Bluetooth / connected speaker' : (outCache.def || 'System default');
  spkName.textContent = label;
  spkIcon.innerHTML = OUT_ICONS[callMode ? 'phone' : !cur && ANDROID ? 'bt' : kindOf(label)];
}
function renderOutputs() {
  const mode = outputMode();
  outsBox.innerHTML = ''; spkNote.innerHTML = '';
  spkChoose.hidden = !(mode === 'element' && hasOutputChooser());
  const phoneTip = '<p class="tip"><b>To use the phone&rsquo;s own speaker:</b> turn Bluetooth off, or disconnect the speaker in Bluetooth settings. <b>To use the Bluetooth speaker:</b> connect it, and the sound moves there by itself.</p>';
  if (mode === 'none') {
    spkNote.innerHTML = '<p>On this phone the browser can&rsquo;t pick the speaker. <b>Your phone decides:</b> sound goes to the connected Bluetooth speaker, or to the phone speaker when nothing is connected.</p>' + phoneTip;
    return;
  }
  const rows = ANDROID
    ? [{ id: '', label: 'Bluetooth / connected speaker', sub: 'Normal sound. Pick this to get back to Bluetooth', kind: 'bt' }]
        .concat(outCache.list.map((d, i) => ({ id: d.id, label: d.label || `Output ${i + 1}`, sub: 'Call-style output (can sound like a phone call)' })))
    : [{ id: '', label: 'System default', sub: outCache.def || 'Follows your device settings' }]
        .concat(outCache.list.map((d, i) => ({ id: d.id, label: d.label || `Speaker ${i + 1}`, sub: '' })));
  const noNames = outCache.list.length && outCache.list.every((d) => !d.label);
  outsBox.innerHTML = rows.map((r) => {
    const k = r.kind || (r.id ? kindOf(r.label) : kindOf(outCache.def));
    return `<button type="button" role="radio" class="out" data-id="${esc(r.id)}" aria-checked="${String((S.output || '') === r.id)}"><span class="out__i">${OUT_ICONS[k]}</span><span class="out__t"><b>${esc(r.label)}</b>${r.sub ? `<small>${esc(r.sub)}</small>` : ''}</span><i class="out__ck" aria-hidden="true"></i></button>`;
  }).join('');
  if (ANDROID) spkNote.innerHTML = '<p>Android only lists its <b>call outputs</b> here (phone, speakerphone, headset). Your Bluetooth music speaker is the top choice: it&rsquo;s wherever your phone normally plays sound.</p>';
  else if (!outCache.list.length) spkNote.innerHTML = (mode === 'context' ? '<p>The browser isn&rsquo;t listing other speakers here, so your device decides.</p>' : '') + phoneTip;
  else if (noNames || !st.open) spkNote.innerHTML = '<p>Speaker names show after you allow the microphone once (tap <b>Go live</b>).</p>';
  else spkNote.innerHTML = '<p>Don&rsquo;t see your Bluetooth speaker? Connect it in your phone or computer&rsquo;s Bluetooth settings first. It appears here by itself.</p>';
}
spkBtn.addEventListener('click', async () => { await paintSpeaker(); renderOutputs(); openSheet(spkSheet); });
async function pickOutput(id, row) {
  if (row) row.classList.add('is-busy');
  try {
    // back to normal output: on Android (and if a plain reset fails) rebuild the audio from scratch
    if (!id && ANDROID && S.aec) { S.aec = false; paintToggles(); await engine.reopen({ aec: false }); }
    if (!id && (ANDROID || S.output)) await engine.rebuild();
    else await engine.setOutput(id);
    S.output = id; save();
    await paintSpeaker(); renderOutputs();
    buzz(8);
    engine.sound('ding').catch(() => {});      // a quick "you're here" on the new speaker
    toast(`Playing on ${spkName.textContent}`, 1800);
  } catch (e) {
    console.warn(e);
    if (row) row.classList.remove('is-busy');
    toast(e && e.name === 'NotAllowedError' ? 'The browser blocked switching speakers.' : 'Couldn’t switch to that speaker.');
  }
}
outsBox.addEventListener('click', (e) => { const r = e.target.closest('.out'); if (r) pickOutput(r.dataset.id, r); });
spkChoose.addEventListener('click', async () => {
  try { const d = await engine.chooseOutput(); if (d) { S.output = d.deviceId; save(); await paintSpeaker(); renderOutputs(); engine.sound('ding').catch(() => {}); toast(`Playing on ${d.label || 'that speaker'}`, 1800); } }
  catch (e) { if (e && e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast('Couldn’t open the speaker list.'); }
});

/* ---------- reset ---------- */
$('#resetAll').addEventListener('click', async () => {
  const keepDelay = S.lastDelay;
  const needReopen = st.open && (S.ns || S.aec || S.agc || S.input);
  S = { ...DEF, lastDelay: keepDelay, eq: [...DEF.eq] }; save();
  Object.assign(engine.s, S);
  init();
  if (needReopen) { try { await engine.reopen({}); } catch {} }
  try { await engine.setOutput(''); } catch {}
  paintSpeaker();
  toast('Back to the defaults');
});

/* ---------- boot ---------- */
function init() {
  boost.value = S.boost; setBoost(S.boost);
  setFx(S.effect); setPitch(S.pitch); setEcho(S.echo); paintEq(); engine.set({ eq: [...S.eq] }); paintToggles(); paintGuard(); setMode(S.mode); showLatency();
}
document.querySelectorAll('.card').forEach((c, i) => c.style.setProperty('--i', i));
init();
if (!supported()) setHint('This browser can&rsquo;t use the microphone. Try Chrome, Safari or Firefox.', true);
paintSpeaker();
if (S.output && outputMode() !== 'none') engine.outputs().then(({ list }) => { if (!list.some((d) => d.id === S.output)) { S.output = ''; save(); paintSpeaker(); } });
requestAnimationFrame(drawIdle);
window.addEventListener('resize', () => { if (!rafOn) drawIdle(); if (lastRec) drawWave(lastRec); });
