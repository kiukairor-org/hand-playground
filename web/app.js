// app.js — camera + MediaPipe hand tracking -> gestures.js -> glass panes.
// Everything runs in this browser tab; the camera image never leaves the device.

// The page loads this file with a fresh ?v= each time (see index.html) and the same stamp is passed
// on to the small modules below, so an edited file is never served stale from the browser cache.
// The large vendor files keep their plain URLs and stay cached.
const V = new URL(import.meta.url).search;
const { HandTracker, PaneEngine, DEFAULTS, HAND_CONNECTIONS } = await import('./gestures.js' + V);
const { createSim } = await import('./sim.js' + V);
const { defaultPanes, newPane, simDrag } = await import('./layout.js' + V);

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SIM = params.has('sim') && params.get('sim') !== '0';
const COARSE = matchMedia('(pointer: coarse)').matches;          // phone / tablet
const STORE = 'hand-playground.settings.v1';

// ---------------------------------------------------------------- settings (persisted)

const LIMITS = { pinchGrab: [0.10, 0.60], releaseGap: [0.05, 0.40], smoothing: [0, 100] };
const settings = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
  for (const k of Object.keys(LIMITS)) {
    if (Number.isFinite(saved[k])) settings[k] = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], saved[k]));
  }
} catch { /* unreadable storage: defaults */ }
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch { /* private mode */ } };

// ---------------------------------------------------------------- state

const stage = $('stage'), video = $('cam'), canvas = $('overlay'), ctx = canvas.getContext('2d');
const panesEl = $('panes'), trashEl = $('trash');
let W = stage.clientWidth, H = stage.clientHeight, DPR = 1;

const tracker = new HandTracker(settings);
const engine = new PaneEngine(W, H);
const touchPointers = new Map();     // mouse and fingers act as extra "hands"
const paneEls = new Map();           // pane id -> { el, ... }
let landmarker = null, delegate = '', sim = null;
let overlayOn = true, noteCount = 3;
let lastVideoTime = -1, lastHandAt = performance.now(), cameraLive = false;
const stats = { render: 0, track: 0, inferMs: 0, _r: 0, _t: 0, _at: performance.now() };

// ---------------------------------------------------------------- panes (DOM)

const BODY = {
  guide: () => `<ul class="gest">
      <li><b>Pinch</b><span>thumb and index together on a pane to grab it. Move, then open to drop.</span></li>
      <li><b>Stretch</b><span>pinch one pane with both hands and pull apart to resize.</span></li>
      <li><b>Trash</b><span>carry a pane to the corner and let go.</span></li>
    </ul>`,
  tracking: () => `<div class="track-big"><span data-f="hands">0</span><small data-f="hands-l">hands</small></div>
    <div class="track-fps" data-f="fps">–</div>
    <div class="track-bars"><div class="track-bar" data-f="bar0"><i></i></div><div class="track-bar" data-f="bar1"><i></i></div></div>`,
  scratch: () => `<span>Carry me to the <b>trash</b> in the corner and open your hand.</span>`,
  note: (p) => `<div class="note-n">${p.title.replace(/\D/g, '')}</div>
    <div class="note-meta">created ${new Date().toLocaleTimeString([], { hour12: false })}</div>`,
};

function makePaneEl(p) {
  const el = document.createElement('div');
  el.className = 'pane';
  el.dataset.kind = p.kind;
  el.innerHTML = `<div class="pane-in"><div class="pane-head"><span class="pane-title"></span><span class="pane-state"></span></div>
    <div class="pane-body">${(BODY[p.kind] || BODY.note)(p)}</div></div>`;
  el.querySelector('.pane-title').textContent = p.title;
  panesEl.appendChild(el);
  const rec = { el, state: el.querySelector('.pane-state'), f: {}, last: '' };
  el.querySelectorAll('[data-f]').forEach((n) => { rec.f[n.dataset.f] = n; });
  return rec;
}

function syncPanes() {
  const alive = new Set();
  for (const p of engine.panes) {
    alive.add(p.id);
    let rec = paneEls.get(p.id);
    if (!rec) { rec = makePaneEl(p); paneEls.set(p.id, rec); }
    const held = p.holders.length > 0, resizing = p.holders.length === 2;
    const key = `${p.x.toFixed(1)}|${p.y.toFixed(1)}|${p.w.toFixed(1)}|${p.h.toFixed(1)}|${p.z}|${held}|${resizing}|${p.hover}|${p.overTrash}`;
    if (key === rec.last) continue;
    rec.last = key;
    const s = rec.el.style;
    s.transform = `translate3d(${p.x.toFixed(1)}px,${p.y.toFixed(1)}px,0)`;
    s.width = p.w.toFixed(1) + 'px';
    s.height = p.h.toFixed(1) + 'px';
    s.zIndex = p.z;
    rec.el.classList.toggle('held', held);
    rec.el.classList.toggle('resizing', resizing);
    rec.el.classList.toggle('hover', p.hover);
    rec.el.classList.toggle('doomed', p.overTrash);
    rec.state.textContent = p.overTrash ? 'let go to delete' : resizing ? 'resize' : held ? 'held' : '';
  }
  const deleted = new Set(engine.drainEvents().filter((e) => e.type === 'delete').map((e) => e.pane.id));
  for (const [id, rec] of paneEls) {
    if (alive.has(id)) continue;
    paneEls.delete(id);
    if (deleted.has(id)) {          // sucked into the trash
      const r = rec.el.getBoundingClientRect();
      rec.el.classList.add('gone');
      rec.el.style.transform = `translate3d(${engine.trash.x - r.width / 2}px,${engine.trash.y - r.height / 2}px,0) scale(.08)`;
      trashEl.classList.remove('swallow'); void trashEl.offsetWidth; trashEl.classList.add('swallow');
      setTimeout(() => rec.el.remove(), 320);
    } else rec.el.remove();
  }
  trashEl.classList.toggle('armed', engine.trashArmed);
}

function resetPanes() {
  engine.clear();
  noteCount = 3;
  defaultPanes(W, H).forEach((p) => engine.addPane(p));
}

function addNote() {
  noteCount += 1;
  engine.addPane(newPane(W, H, noteCount));
}

// ---------------------------------------------------------------- layout / resize / rotation

function layout() {
  W = stage.clientWidth; H = stage.clientHeight;
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
  engine.setBounds(W, H);
  const t = engine.trash;
  Object.assign(trashEl.style, { width: t.r * 2 + 'px', height: t.r * 2 + 'px', transform: `translate3d(${t.x - t.r}px,${t.y - t.r}px,0)` });
  for (const rec of paneEls.values()) rec.last = '';
}
new ResizeObserver(layout).observe(stage);

// Camera pixels -> screen pixels. The video is shown mirrored with object-fit: cover, so it is
// scaled to fill the stage and cropped; landmarks (0..1 of the full frame) must follow that rect.
function videoRect() {
  const vw = video.videoWidth || W, vh = video.videoHeight || H;
  const s = Math.max(W / vw, H / vh);
  return { ox: (W - vw * s) / 2, oy: (H - vh * s) / 2, dw: vw * s, dh: vh * s };
}

function toDetections(res) {
  const r = videoRect(), out = [];
  const lms = res.landmarks || [];
  for (let i = 0; i < lms.length; i++) {
    // MediaPipe names hands for an already-mirrored image; the raw camera frame is not, so swap.
    const name = res.handedness?.[i]?.[0]?.categoryName;
    out.push({
      label: name === 'Left' ? 'Right' : name === 'Right' ? 'Left' : '',
      points: lms[i].map((p) => ({ x: r.ox + (1 - p.x) * r.dw, y: r.oy + p.y * r.dh })),
    });
  }
  return out;
}

// ---------------------------------------------------------------- drawing the hands

const TIPS = new Set([4, 8, 12, 16, 20]);
// colours come from the custom properties at the top of style.css
const css = getComputedStyle(document.documentElement);
const tok = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
const ACCENT = tok('--accent', '#1CE783'), INK = tok('--ink', '#EDEFE8'), GROUND = tok('--ground', '#0E1311'), TIP = tok('--hand-tip', '#FFFFFF');

function drawOverlay(tracks) {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!overlayOn) return;
  for (const tr of tracks) {
    const p = tr.pts;
    ctx.globalAlpha = tr.stale ? 0.35 : 1;
    ctx.lineCap = 'round';
    for (const [w, a] of [[7, 0.16], [2, 0.95]]) {      // soft halo, then the line
      ctx.strokeStyle = ACCENT; ctx.lineWidth = w; ctx.globalAlpha = (tr.stale ? 0.35 : 1) * a;
      ctx.beginPath();
      for (const [a0, b0] of HAND_CONNECTIONS) { ctx.moveTo(p[a0].x, p[a0].y); ctx.lineTo(p[b0].x, p[b0].y); }
      ctx.stroke();
    }
    ctx.globalAlpha = tr.stale ? 0.35 : 1;
    for (let i = 0; i < 21; i++) {
      const tip = TIPS.has(i);
      ctx.beginPath(); ctx.arc(p[i].x, p[i].y, tip ? 5 : 3.2, 0, 6.2832);
      ctx.fillStyle = tip ? TIP : GROUND; ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = ACCENT; ctx.stroke();
    }
    // pinch reticle: a ring that closes as thumb and index approach, solid once pinching
    const release = settings.pinchGrab + settings.releaseGap;
    const open = Math.min(1, Math.max(0, (tr.ratio - settings.pinchGrab) / Math.max(0.05, 1 - settings.pinchGrab)));
    ctx.strokeStyle = tr.pinching ? ACCENT : INK;
    ctx.lineWidth = tr.pinching ? 3 : 1.5;
    ctx.setLineDash(tr.pinching ? [] : [4, 5]);
    ctx.beginPath(); ctx.moveTo(p[4].x, p[4].y); ctx.lineTo(p[8].x, p[8].y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(tr.pinch.x, tr.pinch.y, tr.pinching ? 11 : 13 + open * 22, 0, 6.2832); ctx.stroke();
    if (tr.pinching) { ctx.beginPath(); ctx.arc(tr.pinch.x, tr.pinch.y, 5, 0, 6.2832); ctx.fillStyle = ACCENT; ctx.fill(); }
    // label by the wrist
    const txt = `${(tr.label || 'hand').toUpperCase()}  ${tr.ratio.toFixed(2)}${tr.pinching ? '  PINCH' : tr.ratio < release ? '  …' : ''}`;
    ctx.font = '600 11px "Geist Mono", ui-monospace, "SF Mono", Menlo, "Roboto Mono", monospace';
    const tw = ctx.measureText(txt).width + 14;
    const lx = Math.min(W - tw - 6, Math.max(6, p[0].x - tw / 2)), ly = Math.min(H - 28, p[0].y + 16);
    const al = tr.stale ? 0.35 : 1;
    ctx.globalAlpha = al * 0.78; ctx.fillStyle = GROUND; ctx.beginPath(); ctx.roundRect(lx, ly, tw, 20, 6); ctx.fill();
    ctx.globalAlpha = al; ctx.fillStyle = tr.pinching ? ACCENT : INK; ctx.textBaseline = 'middle'; ctx.fillText(txt, lx + 7, ly + 10.5);
  }
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------- hud + tuning panel

const chipMode = $('chip-mode'), chipHands = $('chip-hands'), chipFps = $('chip-fps'), hint = $('hint');
const tuning = $('tuning'), meter = $('meter');
const METER_MAX = 1.2;
let hudAt = 0;

function fpsText() {
  return SIM ? `render ${stats.render} fps` : `track ${stats.track} fps · ${stats.inferMs.toFixed(0)} ms`;
}

function updateHud(tracks, now) {
  // live meters: every frame
  for (let i = 0; i < 2; i++) {
    const tr = tracks[i], dot = $('dot-' + i);
    dot.classList.toggle('on', !!tr && !tuning.hidden);
    if (tr && !tuning.hidden) {
      dot.style.left = Math.min(100, (tr.ratio / METER_MAX) * 100) + '%';
      dot.classList.toggle('pinching', tr.pinching);
    }
  }
  const trk = paneEls.get(engine.byKey('tracking')?.id);
  if (trk) {
    for (let i = 0; i < 2; i++) {
      const tr = tracks[i], bar = trk.f['bar' + i];
      bar.classList.toggle('pinching', !!tr?.pinching);
      bar.firstElementChild.style.transform = `scaleX(${tr ? Math.max(0.03, 1 - Math.min(1, tr.ratio / METER_MAX)) : 0})`;
    }
  }
  if (now - hudAt < 250) return;      // text: 4 times a second
  hudAt = now;
  const n = tracks.length;
  chipHands.textContent = n === 1 ? '1 hand' : n + ' hands';
  chipHands.classList.toggle('on', n > 0);
  chipFps.textContent = fpsText();
  chipFps.classList.toggle('warn', !SIM && cameraLive && stats.track > 0 && stats.track < 15);
  if (trk) {
    trk.f.hands.textContent = n;
    trk.f['hands-l'].textContent = n === 1 ? 'hand' : 'hands';
    trk.f.fps.textContent = SIM ? `simulated · render ${stats.render} fps` : `track ${stats.track} fps · ${stats.inferMs.toFixed(0)} ms${delegate ? ' · ' + delegate : ''}`;
  }
  if (!tuning.hidden) {
    $('meter-read').textContent = n ? tracks.map((t) => t.ratio.toFixed(2) + (t.pinching ? ' pinch' : '')).join('  ·  ') : 'no hand';
  }
  hint.hidden = !((SIM || cameraLive) && $('gate').hidden && now - lastHandAt > 1400);
}

const inputs = { pinchGrab: ['in-grab', 'out-grab'], releaseGap: ['in-gap', 'out-gap'], smoothing: ['in-smooth', 'out-smooth'] };
function paintTuning() {
  for (const [k, [i, o]] of Object.entries(inputs)) {
    $(i).value = settings[k];
    $(o).textContent = k === 'smoothing' ? String(settings[k]) : settings[k].toFixed(2);
  }
  const g = (settings.pinchGrab / METER_MAX) * 100, r = ((settings.pinchGrab + settings.releaseGap) / METER_MAX) * 100;
  $('zone-grab').style.width = g + '%';
  Object.assign($('zone-hold').style, { left: g + '%', width: Math.max(0, Math.min(100, r) - g) + '%' });
}
for (const [k, [i]] of Object.entries(inputs)) {
  $(i).addEventListener('input', (e) => { settings[k] = parseFloat(e.target.value); save(); paintTuning(); });
}
$('tune-defaults').addEventListener('click', () => { Object.assign(settings, DEFAULTS); save(); paintTuning(); });

function setTuning(open) {
  tuning.hidden = !open;
  $('btn-tune').setAttribute('aria-pressed', String(open));
}
function setOverlay(on) {
  overlayOn = on;
  document.body.classList.toggle('no-overlay', !on);
  $('btn-overlay').setAttribute('aria-pressed', String(on));
}

$('btn-new').addEventListener('click', addNote);
$('btn-overlay').addEventListener('click', () => setOverlay(!overlayOn));
$('btn-tune').addEventListener('click', () => setTuning(tuning.hidden));
$('tune-close').addEventListener('click', () => setTuning(false));
$('btn-reset').addEventListener('click', resetPanes);
addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.tagName === 'INPUT') return;
  const k = e.key.toLowerCase();
  if (k === 'n') addNote();
  else if (k === 'h') setOverlay(!overlayOn);
  else if (k === 't') setTuning(tuning.hidden);
  else if (k === 'r') resetPanes();
  else if (k === 'escape') setTuning(false);
});

// ---------------------------------------------------------------- mouse / touch as extra hands

// A finger on the glass (or a held mouse button) counts as a pinch at that point, so panes can be
// moved, stretched with two fingers and thrown away without the camera too.
function ptr(e) {
  const b = stage.getBoundingClientRect();
  return { id: 'ptr' + e.pointerId, x: e.clientX - b.left, y: e.clientY - b.top, pinching: e.buttons > 0 || e.pointerType !== 'mouse' };
}
stage.addEventListener('pointerdown', (e) => { stage.setPointerCapture(e.pointerId); touchPointers.set(e.pointerId, { ...ptr(e), pinching: true }); e.preventDefault(); });
stage.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse' || touchPointers.has(e.pointerId)) touchPointers.set(e.pointerId, ptr(e));
});
const dropPtr = (e) => {
  if (e.pointerType === 'mouse' && e.type === 'pointerup') touchPointers.set(e.pointerId, { ...ptr(e), pinching: false });
  else if (e.pointerType === 'mouse') touchPointers.delete(e.pointerId);
  else if (touchPointers.has(e.pointerId)) {
    // one frame with the finger "open" at its last spot, so a drop on the trash counts as deliberate
    touchPointers.set(e.pointerId, { ...touchPointers.get(e.pointerId), pinching: false, dying: true });
  }
};
stage.addEventListener('pointerup', dropPtr);
stage.addEventListener('pointercancel', (e) => touchPointers.delete(e.pointerId));
stage.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') touchPointers.delete(e.pointerId); });
stage.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------------------------------------------------------------- gate: camera and model states

const gate = $('gate');
let gateState = 'none';
function setGate(state, title = '', body = '', opts = {}) {
  gateState = state;
  gate.hidden = state === 'none';
  if (gate.hidden) return;
  gate.classList.toggle('block', !!opts.block);
  $('gate-spin').hidden = !opts.spin;
  $('gate-title').textContent = title;
  $('gate-body').textContent = body;
  $('gate-detail').textContent = opts.detail || '';
  $('gate-retry').hidden = !opts.retry;
  $('gate-sim').hidden = !opts.sim;
}

let camState = 'idle', modelState = 'idle', camError = null, modelError = null;
function refreshGate() {
  chipMode.textContent = SIM ? 'simulation' : camState === 'live' ? 'camera' : 'camera off';
  chipMode.classList.toggle('on', SIM || camState === 'live');
  if (SIM) return setGate('none');
  if (camState === 'insecure') return setGate('insecure', 'The camera needs localhost or HTTPS',
    'Browsers only hand out the camera on a secure address. Open this page through http://127.0.0.1, http://localhost or an https:// address.',
    { block: true, sim: true, detail: 'this page: ' + location.origin });
  if (camState === 'denied') return setGate('denied', 'Camera blocked',
    'This page was not allowed to use the camera. In Chrome, open the site settings from the icon at the left of the address bar, allow Camera, then try again. On a Mac, also check System Settings › Privacy & Security › Camera › Chrome.',
    { block: true, retry: true, sim: true, detail: camError });
  if (camState === 'nocamera') return setGate('nocamera', 'No camera found',
    'No camera answered. Plug one in or close the app that is using it, then try again.',
    { block: true, retry: true, sim: true, detail: camError });
  if (modelState === 'failed') return setGate('modelfail', 'The hand model did not load',
    'The tracking files next to this page could not be loaded. Reload the page; if it keeps failing, the vendor folder is incomplete.',
    { block: true, retry: true, sim: true, detail: modelError });
  if (camState === 'asking') return setGate('permission', 'Allow the camera',
    'Your browser is asking for the camera. The picture stays on this device: tracking runs in this tab and nothing is uploaded.',
    { spin: true });
  if (modelState === 'loading') return setGate('loading', 'Loading the hand model',
    'About 23 MB the first time, then it comes from the browser cache.', { spin: true });
  setGate('none');
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) { camState = 'insecure'; return refreshGate(); }
  camState = 'asking'; camError = null; refreshGate();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: COARSE
        ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } }
        : { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    });
    video.srcObject = stream;
    await video.play();
    cameraLive = true; camState = 'live'; lastHandAt = performance.now();
  } catch (err) {
    camError = `${err.name}: ${err.message}`;
    camState = err.name === 'NotAllowedError' || err.name === 'SecurityError' ? 'denied' : 'nocamera';
  }
  refreshGate();
}

async function startModel() {
  modelState = 'loading'; modelError = null; refreshGate();
  try {
    const { FilesetResolver, HandLandmarker } = await import('./vendor/tasks-vision/vision_bundle.mjs');
    const fileset = await FilesetResolver.forVisionTasks(new URL('./vendor/tasks-vision/wasm', import.meta.url).href);
    const make = (d) => HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: new URL('./vendor/hand_landmarker.task', import.meta.url).href, delegate: d },
      runningMode: 'VIDEO', numHands: 2,
      minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    // GPU first, CPU if the GPU path is not available. ?delegate=cpu forces the CPU (troubleshooting).
    if (params.get('delegate') === 'cpu') { landmarker = await make('CPU'); delegate = 'CPU'; }
    else {
      try { landmarker = await make('GPU'); delegate = 'GPU'; }
      catch (gpuErr) { console.warn('GPU delegate unavailable, using CPU:', gpuErr); landmarker = await make('CPU'); delegate = 'CPU'; }
    }
    modelState = 'ready';
  } catch (err) {
    modelError = `${err?.name || 'Error'}: ${err?.message || err}`;
    modelState = 'failed';
  }
  refreshGate();
}

$('gate-retry').addEventListener('click', () => {
  if (modelState === 'failed') startModel();
  if (camState !== 'live') startCamera();
});

// ---------------------------------------------------------------- main loop

function frame(now) {
  requestAnimationFrame(frame);
  let fresh = null;
  if (sim) {
    fresh = sim.detections(now);
  } else if (landmarker && cameraLive && video.readyState >= 2 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    const t0 = performance.now();
    try { fresh = toDetections(landmarker.detectForVideo(video, now)); }
    catch (err) { console.error(err); modelError = String(err); modelState = 'failed'; landmarker = null; refreshGate(); }
    const ms = performance.now() - t0;
    stats.inferMs += 0.2 * (ms - stats.inferMs);
    stats._t++;
  }
  const tracks = fresh ? tracker.update(fresh, now) : tracker.expire(now);
  if (tracks.length) lastHandAt = now;

  const pointers = tracker.pointers();
  for (const [id, p] of touchPointers) { pointers.push(p); if (p.dying) touchPointers.delete(id); }
  engine.update(pointers);

  syncPanes();
  drawOverlay(tracks);

  stats._r++;
  if (now - stats._at >= 500) {
    const k = 1000 / (now - stats._at);
    stats.render = Math.round(stats._r * k); stats.track = Math.round(stats._t * k);
    stats._r = 0; stats._t = 0; stats._at = now;
  }
  updateHud(tracks, now);
}

// ---------------------------------------------------------------- go

layout();
resetPanes();
paintTuning();
setOverlay(true);
if (SIM) {
  document.body.classList.add('sim');
  $('chip-switch').textContent = 'use the camera';
  $('chip-switch').href = location.pathname;
  sim = createSim(engine, resetPanes, { drag: simDrag });
  refreshGate();
} else {
  startModel();
  startCamera();
}
requestAnimationFrame(frame);

// for the browser test and for poking around in the console
window.__hp = { engine, tracker, settings, stats, get sim() { return sim; }, get gate() { return gateState; }, get delegate() { return delegate; }, get camera() { return camState; }, get model() { return modelState; } };
