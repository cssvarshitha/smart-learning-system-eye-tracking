// Browser eye tracking: camera -> MediaPipe FaceMesh with iris refinement -> GazeModel -> screen gaze.
// Calibration: live setup checklist, 15 look-only targets (no clicking), text fine-tuning, a model
// fitted per user by cross-validation, then validation on fresh points. Every sample is kept, so
// "Improve" rounds and word clicks add data instead of overwriting it, and earlier sessions are kept too
// (tagged per session): a returning student only needs a 10-second check that teaches today's position.
// The model is only reliable for head positions it has seen, so leaving that range is reported
// (`status().moved`) and the reader teaches the new position on a few words.
import { api } from '../api.js';
import { calibrationStats, OneEuro } from './engine.js';
import { geometry, geoVector, GazeModel, normalizePatch, poseRange, outOfRange, PATCH_W, PATCH_H } from './model.js';

const MP = '/vendor/webgazer/mediapipe/face_mesh/'; // MediaPipe FaceMesh files shipped in the webgazer package
const STORE = 'gl_gaze_model_v3'; // v3: randomised order + head-movement step (older models lack both)
let video = null, box = null, overlay = null, fm = null, running = false, paused = false, listener = () => {};
let model = new GazeModel(), range = null, clicks = 0, outSince = 0;
const SESSION = '@' + Date.now().toString(36); // suffix of every group learned in this visit
const frames = [], preds = [], apHist = [];
const state = { face: false, moved: false, kind: null, out: 0, checks: {} };
const add = (f, x, y, group, w = 1) => model.add(f.geo, f.app, x, y, group + SESSION, w);
const today = (g) => String(g).endsWith(SESSION);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

function loadScript(src) {
  if (window.FaceMesh) return Promise.resolve();
  return new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error('Could not load the face-tracking model.'));
    document.head.append(s);
  });
}

// The model maps eyes to viewport pixels, so a saved calibration only fits the same viewport
// (full screen vs. a window with toolbars shifts every target by the toolbar height).
const screenNow = () => ({ fs: !!document.fullscreenElement, w: innerWidth, h: innerHeight });
const sameScreen = (a) => !!a && a.fs === screenNow().fs && Math.abs(a.w - innerWidth) < 8 && Math.abs(a.h - innerHeight) < 8;
function load() {
  try {
    const d = JSON.parse(localStorage.getItem(STORE));
    return d?.m && sameScreen(d.screen) ? { model: GazeModel.from(d), stats: d.stats } : null;
  } catch { return null; }
}
// Earlier sessions are kept (oldest dropped first when storage is short); numbers are rounded to fit.
const MAX_SAMPLES = 2500;
function save(stats) {
  const sess = (s) => String(s.group).split('@')[1] || '';
  const order = [...new Set(model.samples.map(sess))];
  while (model.samples.length > MAX_SAMPLES && order.length > 1) { const old = order.shift(); model.samples = model.samples.filter((s) => sess(s) !== old); }
  const keepApp = model.m?.set !== 'geo', r = (v, k) => Math.round(v * k) / k;
  stats ??= load()?.stats;
  for (;;) {
    try {
      const samples = model.samples.map((s) => ({ ...s, geo: s.geo.map((v) => r(v, 1e5)), app: keepApp && s.app ? s.app.map((v) => r(v, 1e3)) : null }));
      return localStorage.setItem(STORE, JSON.stringify({ m: model.m, samples, stats, screen: screenNow(), at: Date.now() }));
    } catch {
      if (order.length < 2) return; // storage blocked: the model still works for this visit
      const old = order.shift(); model.samples = model.samples.filter((s) => sess(s) !== old);
    }
  }
}

export async function start(onGaze) {
  listener = onGaze;
  if (running) { paused = false; return; }
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot access a camera. Use Chrome or Edge on a laptop, or switch to pointer mode.');
  if (!window.isSecureContext) throw new Error('Camera access needs HTTPS (or http://localhost). See the README for phone/tablet setup.');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' }, audio: false });
  } catch (e) {
    throw new Error(e?.name === 'NotAllowedError' ? 'Camera permission was denied. Allow camera access in the address bar and try again.'
      : e?.name === 'NotFoundError' ? 'No camera was found on this device.'
        : e?.name === 'NotReadableError' || e?.name === 'TrackStartError' ? 'Your camera is busy - another app or the class video call is using it. Turn your camera off in the call (you still see and hear the class), or choose Read aloud or Mouse pointer.'
          : 'Could not start the camera: ' + (e?.message || e));
  }
  box = document.createElement('div');
  box.id = 'gazeCam';
  box.innerHTML = '<video muted playsinline autoplay></video><canvas></canvas>';
  document.body.append(box);
  video = box.querySelector('video');
  overlay = box.querySelector('canvas');
  video.srcObject = stream;
  await video.play();
  await loadScript(MP + 'face_mesh.js');
  fm = new window.FaceMesh({ locateFile: (f) => MP + f });
  fm.setOptions({ maxNumFaces: 1, refineLandmarks: true, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
  fm.onResults(onResults);
  await fm.initialize();
  const saved = load();
  if (saved) { model = saved.model; range = poseRange(model.samples); }
  running = true;
  loop();
}

async function loop() {
  while (running) {
    if (paused || video.readyState < 2) { await sleep(120); continue; }
    try { await fm.send({ image: video }); } catch (e) { console.warn('[gaze]', e); await sleep(300); }
    // next camera frame (with a timeout so a hidden/paused video cannot stall the loop)
    await Promise.race([new Promise((r) => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(r) : requestAnimationFrame(r))), sleep(60)]);
  }
}

const pc = document.createElement('canvas');
pc.width = PATCH_W; pc.height = PATCH_H;
const pctx = pc.getContext('2d', { willReadFrequently: true });
const gc = document.createElement('canvas');
gc.width = 40; gc.height = 24;
const gctx = gc.getContext('2d', { willReadFrequently: true });
const gray = (d) => { const g = []; for (let i = 0; i < d.length; i += 4) g.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]); return g; };
function patches(g) {
  const out = [];
  let light = 0, glare = 0;
  for (const e of [g.R, g.L]) {
    const w = e.w * 1.5, h = (w * PATCH_H) / PATCH_W;
    pctx.drawImage(video, e.m[0] - w / 2, e.m[1] - h / 2, w, h, 0, 0, PATCH_W, PATCH_H);
    const px = gray(pctx.getImageData(0, 0, PATCH_W, PATCH_H).data);
    light += px.reduce((a, b) => a + b, 0) / px.length / 2;
    out.push(...normalizePatch(px));
    // glasses: count near-white pixels (lamp/screen reflections) around the eye at higher resolution
    gctx.drawImage(video, e.m[0] - w / 2, e.m[1] - h / 2, w, h, 0, 0, 40, 24);
    glare += gray(gctx.getImageData(0, 0, 40, 24).data).filter((v) => v > 240).length / 960 / 2;
  }
  return { app: out, light, glare };
}

function onResults(res) {
  const t = performance.now();
  const lm = res.multiFaceLandmarks?.[0];
  if (!lm) { state.face = false; state.checks = { face: false }; draw(null); return emit(null, t); }
  const W = video.videoWidth, H = video.videoHeight;
  const g = geometry(lm, W, H);
  apHist.push(g.ap);
  if (apHist.length > 90) apHist.shift();
  const blink = apHist.length > 15 && g.ap < 0.6 * median(apHist);
  const { app, light, glare } = patches(g);
  const f = { t, g, geo: geoVector(g), app, blink };
  frames.push(f);
  while (frames.length && t - frames[0].t > 2500) frames.shift();
  state.face = true;
  const o = outOfRange(g, range); // head outside the positions the model was trained on?
  state.out = o.amount; state.kind = o.kind;
  outSince = o.amount > 1 ? outSince || t : 0;
  state.moved = !!outSince && t - outSince > 1500;
  state.checks = {
    face: true,
    distance: g.scale < 0.065 ? 'far' : g.scale > 0.24 ? 'near' : 'ok', // ~25-80 cm on a laptop webcam
    centered: Math.abs(g.faceX - 0.5) < 0.16 && g.faceY > 0.28 && g.faceY < 0.72,
    straight: Math.abs(g.roll) < 0.15 && Math.abs(g.yaw) < 0.2,
    light: light > 55,
    glare: glare < 0.03,
  };
  draw(lm, g);
  if (blink || !model.ready) return; // hold the previous estimate through blinks
  const p = model.predict(f.geo, f.app);
  if (!p || !Number.isFinite(p.x)) return;
  // outside its range a linear model can extrapolate far off the screen: keep estimates near it
  p.x = Math.max(-0.25 * innerWidth, Math.min(1.25 * innerWidth, p.x));
  p.y = Math.max(-0.25 * innerHeight, Math.min(1.25 * innerHeight, p.y));
  preds.push({ ...p, t });
  while (preds.length && t - preds[0].t > 3000) preds.shift();
  emit(p, t);
}
function emit(p, t) { try { listener(p, t); } catch (e) { console.error(e); } }

// Camera preview overlay: eye corners / lids (green when the setup is good) and iris circles.
function draw(lm, g) {
  if (!overlay || !video?.videoWidth) return;
  const W = (overlay.width = video.videoWidth), H = (overlay.height = video.videoHeight);
  const c = overlay.getContext('2d');
  c.clearRect(0, 0, W, H);
  if (!lm) return;
  const ok = state.checks.distance === 'ok' && state.checks.centered && state.checks.straight;
  c.fillStyle = ok ? '#22c55e' : '#f59e0b';
  for (const i of [33, 133, 159, 145, 362, 263, 386, 374]) { c.beginPath(); c.arc(lm[i].x * W, lm[i].y * H, W / 260, 0, 7); c.fill(); }
  c.strokeStyle = '#ffe08a';
  c.lineWidth = W / 320;
  for (const i of [468, 473]) { c.beginPath(); c.arc(lm[i].x * W, lm[i].y * H, g.d / 14, 0, 7); c.stroke(); }
}

export const isRunning = () => running;
export const pause = () => { paused = true; };
export const resume = () => { paused = false; };
export const status = () => ({ face: state.face, moved: state.moved, kind: state.kind, ready: model.ready });
export function stop() {
  running = false;
  video?.srcObject?.getTracks().forEach((t) => t.stop());
  box?.remove();
  box = video = null;
}
export const showPreview = (on) => box && (box.style.visibility = on ? '' : 'hidden');
export const hasSavedModel = async () => !!load();
export function clearModel() { try { localStorage.removeItem(STORE); } catch { /* ignore */ } model = new GazeModel(); range = null; }

export function averageGaze(ms = 500) {
  const since = performance.now() - ms, pts = preds.filter((p) => p.t >= since);
  if (!pts.length) return null;
  return { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length, n: pts.length };
}

// The user is looking at (x, y) right now (clicked word / re-center / start word / accuracy check):
// learn from the last `ms` of frames. On the logged real calibrations, teaching the model from one such
// look cut the error at other screen points ~10-14%; a plain offset shift did not help (docs 6.8).
// kind: 'c' = a look while reading (start word, check, click), 'm' = teaching a new head position.
// Returns where the updated model now places those looks (so the caller can correct the remainder).
const MAX_TEACH = { c: 20, m: 40 }; // keep the newest taught looks only (localStorage size, refit time)
export function train(x, y, ms = 450, kind = 'c', w = 3) {
  const t = performance.now();
  const fs = frames.filter((f) => t - f.t < ms && !f.blink);
  if (!fs.length || !model.ready) return null;
  const taught = [...new Set(model.samples.filter((s) => String(s.group)[0] === kind).map((s) => s.group))];
  if (taught.length >= MAX_TEACH[kind]) { const old = new Set(taught.slice(0, taught.length - MAX_TEACH[kind] + 1)); model.samples = model.samples.filter((s) => !old.has(s.group)); }
  const g = kind + Date.now() + '-' + ++clicks;
  for (const f of fs) add(f, x, y, g, w);
  model.fit({ cv: false });
  range = poseRange(model.samples);
  save();
  const ps = fs.map((f) => model.predict(f.geo, f.app)).filter(Boolean);
  return ps.length ? { x: ps.reduce((a, p) => a + p.x, 0) / ps.length, y: ps.reduce((a, p) => a + p.y, 0) / ps.length } : null;
}

// ---------------- calibration UI ----------------
const GRID = [[8, 12], [29, 12], [50, 12], [71, 12], [92, 12], [92, 50], [71, 50], [50, 50], [29, 50], [8, 50], [8, 88], [29, 88], [50, 88], [71, 88], [92, 88]];
const VALIDATE = [[40, 44], [18, 30], [82, 30], [18, 72], [82, 72], [60, 82]];

// Resolves with calibration stats, or null if cancelled.
export function calibrate({ textTargets, quick = false, linePitch = 55 } = {}) {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'calib';
    document.body.append(ov);
    document.body.classList.add('calibrating');
    let cancelled = false, round = 0, logData = false, timer = null, worst = [];
    const placeVideo = () => {
      const slot = ov.querySelector('.calib-video-slot');
      if (!slot || !box) return;
      const r = slot.getBoundingClientRect();
      Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', right: 'auto', bottom: 'auto' });
      box.classList.add('in-slot');
    };
    const unplaceVideo = () => { if (!box) return; box.classList.remove('in-slot'); ['left', 'top', 'width', 'height', 'right', 'bottom'].forEach((k) => box.style.removeProperty(k)); };
    const done = (v) => { clearInterval(timer); unplaceVideo(); removeEventListener('resize', placeVideo); ov.remove(); document.body.classList.remove('calibrating'); resolve(v); };
    addEventListener('resize', placeVideo);
    const cancelBtn = '<button class="btn ghost sm calib-cancel" data-cancel>Cancel</button>';
    ov.addEventListener('click', (e) => { if (e.target.closest('[data-cancel]')) { cancelled = true; done(null); } });

    // Live setup checklist so the user knows exactly what to fix before calibrating.
    const CHECKS = [
      ['Face visible to the camera', (c) => c.face],
      ['Comfortable reading distance', (c) => c.distance === 'ok', (c) => (c.distance === 'far' ? 'move a little closer' : 'move back a little - your whole face must be visible')],
      ['Face centred in the camera', (c) => c.centered, () => 'move so your face is in the middle of the preview'],
      ['Head straight, facing the screen', (c) => c.straight, () => 'face the screen directly'],
      ['Enough light on your face', (c) => c.light, () => 'add light in front of you, not behind'],
      ['No strong reflections on glasses', (c) => c.glare, () => 'tilt the screen slightly or move the lamp to the side'],
    ];
    const renderChecks = () => {
      const el = ov.querySelector('.calib-checks');
      if (!el) return;
      const c = state.checks;
      el.innerHTML = CHECKS.map(([label, okf, hint]) => {
        const good = !!okf(c);
        return `<li class="${good ? 'ok' : 'bad'}"><span>${good ? '✓' : '!'}</span>${label}${!good && c.face && hint ? ` <em>- ${hint(c)}</em>` : ''}</li>`;
      }).join('');
      const pose = ov.querySelector('.calib-pose');
      if (pose) pose.innerHTML = !state.face ? '' : state.out < 0.6 ? '✓ Your calibration has seen you sitting like this.'
        : '<b>You are sitting differently from your earlier calibrations</b> - fine: the quick check learns this position.';
    };

    // A saved calibration (quick = true) needs a 10-second check: real logs showed a calibration from another
    // sitting is ~300-550 px off on its own, but earlier sessions + 6 dots of today (~150 px) beat a fresh
    // full first round (~240 px). The start word, paragraph checks and position updates then keep improving it.
    const intro = () => {
      ov.innerHTML = `${cancelBtn}<div class="calib-card">
        <div class="calib-video-slot" aria-label="Camera preview"></div>
        <h2>${quick ? 'Welcome back' : 'Calibrate the eye tracker'}</h2>
        <ul class="calib-checks"></ul>
        ${quick ? '<p class="calib-pose small"></p>' : ''}
        <p class="muted small">${quick ? 'Your calibration from earlier sessions is kept. A 10-second check (6 dots) teaches it how you are sitting today, then it keeps improving while you read.'
          : 'You only need to do this once on this computer. Look at 15 dots one by one (no clicking), then keep looking at 3 dots while gently moving your head, then a few highlighted words. About 1½ minutes.'}
          Sit the way you will sit while reading, and keep that position.</p>
        <label class="check small" style="justify-content:center"><input type="checkbox" id="calLog"> Save calibration data on this computer to help tune accuracy (numbers only, no photos)</label>
        <div class="row" style="justify-content:center;margin-top:.75rem">
          ${quick ? '<button class="btn" id="calFull">Full calibration</button>' : ''}
          <button class="btn primary lg" id="calGo">${quick ? 'Quick check (10 s)' : 'Start calibration'}</button>
        </div>
      </div>`;
      requestAnimationFrame(placeVideo);
      clearInterval(timer);
      timer = setInterval(renderChecks, 250);
      renderChecks();
      const begin = () => { logData = ov.querySelector('#calLog').checked; clearInterval(timer); unplaceVideo(); };
      ov.querySelector('#calGo').onclick = () => {
        begin();
        if (quick) return quickCheck();
        model.samples = model.samples.filter((s) => !today(s.group)); round = 0; // earlier sessions stay
        points();
      };
      ov.querySelector('#calFull')?.addEventListener('click', () => { quick = false; intro(); });
    };

    // Look at a target: wait for the eyes to settle, then keep ~0.9 s of non-blink frames.
    async function collect(settle = 700, dur = 900) {
      await sleep(settle);
      const t1 = performance.now();
      await sleep(dur);
      return frames.filter((f) => f.t >= t1 && !f.blink);
    }
    const showTarget = (x, y, label) => {
      ov.innerHTML = `${cancelBtn}<p class="calib-hint">${label}</p><div class="calib-target"><i></i></div>`;
      const dot = ov.querySelector('.calib-target');
      dot.style.left = x + '%';
      dot.style.top = y + '%';
    };

    async function points() {
      round++;
      // "Improve" rounds add extra points around the area where the last accuracy check was worst.
      const extra = worst.flatMap(([x, y]) => [[-7, -7], [7, -7], [-7, 7], [7, 7]].map(([dx, dy]) => [Math.min(95, Math.max(5, x + dx)), Math.min(92, Math.max(8, y + dy))]));
      const targets = GRID.concat(extra);
      // Random order: if posture drifts during calibration it must not line up with dot height
      // (with a fixed top-to-bottom order the model learned "head lower = looking lower").
      const order = targets.map((_, i) => i).sort(() => Math.random() - 0.5);
      for (const [step, i] of order.entries()) {
        if (cancelled) return;
        const [x, y] = targets[i];
        showTarget(x, y, `Look at the dot until it shrinks · ${step + 1} / ${targets.length}`);
        let fs = await collect();
        if (fs.length < 8 && !cancelled) { ov.querySelector('.calib-hint').textContent = 'Face not detected - look at the dot again'; fs = await collect(); }
        for (const f of fs) add(f, (x / 100) * innerWidth, (y / 100) * innerHeight, `p${round}-${i}`);
      }
      await headMotion();
      textTune();
    }

    // Keep looking at a dot while slowly moving the head: teaches the model how head movement changes
    // the eye image, so small head movements while reading are compensated (tests/model.test.mjs).
    async function headMotion() {
      const spots = round === 1 ? [[50, 50], [20, 25], [80, 75]] : [[50, 50]];
      for (const [k, [x, y]] of spots.entries()) {
        if (cancelled) return;
        showTarget(x, y, `Keep looking at the dot and <b>slowly move your head</b> a little: left, right, up, down · ${k + 1} / ${spots.length}`);
        ov.querySelector('.calib-target').style.animation = 'none';
        await sleep(600);
        const t0 = performance.now();
        await sleep(4200);
        const fs = frames.filter((f) => f.t >= t0 && !f.blink);
        for (const f of fs) add(f, (x / 100) * innerWidth, (y / 100) * innerHeight, `h${round}-${k}-${Math.floor((f.t - t0) / 700)}`);
      }
    }

    // Train on real word positions in the reading area (where accuracy matters most).
    async function textTune() {
      const targets = round === 1 ? textTargets?.() || [] : [];
      if (targets.length) {
        ov.innerHTML = `${cancelBtn}<p class="calib-hint">Now look at each <b>highlighted word</b> until it moves on.</p>`;
        ov.classList.add('see-through');
        for (const [i, el] of targets.entries()) {
          if (cancelled) return;
          el.classList.add('calib-word');
          const fs = await collect(700, 800);
          const r = el.getBoundingClientRect();
          for (const f of fs) add(f, r.left + r.width / 2, r.top + r.height / 2, `w${round}-${i}`);
          el.classList.remove('calib-word');
        }
        ov.classList.remove('see-through');
      }
      if (cancelled) return;
      ov.innerHTML = `${cancelBtn}<div class="calib-card"><h2>Learning your eye movements…</h2><p class="muted">This takes a second.</p></div>`;
      await sleep(50);
      // cross-validation scored on today's dots and words (earlier sessions only help as extra data)
      try { model.fit({ score: (g) => /^[pw]/.test(g) && today(g) }); } catch (e) { return failed(e.message); }
      range = poseRange(model.samples);
      validate(false);
    }

    // Accuracy on points that were not used for training.
    async function validate(isQuick) {
      if (!model.ready) return failed('There is no saved calibration yet.');
      const samples = [], vf = [];
      for (const [i, [x, y]] of VALIDATE.entries()) {
        if (cancelled) return;
        showTarget(x, y, `Accuracy check - just look at the dot · ${i + 1} / ${VALIDATE.length}`);
        const fs = await collect();
        const tx = (x / 100) * innerWidth, ty = (y / 100) * innerHeight;
        for (const f of fs) { const p = model.predict(f.geo, f.app); if (p) samples.push({ tx, ty, px: p.x, py: p.y }); vf.push([f, tx, ty, i]); }
      }
      if (cancelled) return;
      const stats = calibrationStats(samples, innerHeight);
      if (!stats) return failed('No face was detected during the accuracy check.');
      // remember the two worst-predicted areas so an "Improve" round can add points there
      const perPoint = VALIDATE.map(([x, y], i) => {
        const tx = (x / 100) * innerWidth, ty = (y / 100) * innerHeight;
        const ps = vf.filter((v) => v[3] === i).map(([f]) => model.predict(f.geo, f.app)).filter(Boolean);
        const mx = ps.reduce((a, p) => a + p.x, 0) / (ps.length || 1), my = ps.reduce((a, p) => a + p.y, 0) / (ps.length || 1);
        return { at: [x, y], err: ps.length ? Math.hypot(mx - tx, my - ty) : 0 };
      }).sort((a, b) => b.err - a.err);
      worst = perPoint.slice(0, 2).filter((p) => p.err > 60).map((p) => p.at);
      stats.lines = Math.round((stats.error / linePitch) * 10) / 10;
      stats.model = model.m.set;
      const tag = Date.now();
      for (const [f, tx, ty, i] of vf) add(f, tx, ty, `v${tag}-${i}`); // learn from these looks too
      model.fit({ cv: false });
      range = poseRange(model.samples);
      save(stats);
      logIt(isQuick, stats, samples);
      result(stats, isQuick);
    }

    // Returning student: 6 dots that TEACH the model how they sit today (earlier sessions kept, today's
    // dots weighted x3). Accuracy = each dot predicted by a model that did not see that dot.
    async function quickCheck() {
      const prev = load()?.stats, tag = 'q' + Date.now();
      let seen = 0;
      for (const [i, [x, y]] of VALIDATE.entries()) {
        if (cancelled) return;
        showTarget(x, y, `Quick check - look at the dot · ${i + 1} / ${VALIDATE.length}`);
        const fs = await collect();
        for (const f of fs) add(f, (x / 100) * innerWidth, (y / 100) * innerHeight, `${tag}-${i}`, 3);
        if (fs.length >= 8) seen++;
      }
      if (cancelled) return;
      if (seen < 4) return failed('No face was detected during the check.');
      model.fit({ score: (g) => g.startsWith(tag + '-') });
      range = poseRange(model.samples);
      const held = model.cvPreds || [], stats = calibrationStats(held, innerHeight);
      if (!stats) return failed('No face was detected during the check.');
      worst = VALIDATE.map(([x, y]) => {
        const ps = held.filter((p) => p.tx === (x / 100) * innerWidth && p.ty === (y / 100) * innerHeight);
        const m = (k) => ps.reduce((a, p) => a + p[k], 0) / (ps.length || 1);
        return { at: [x, y], err: ps.length ? Math.hypot(m('px') - m('tx'), m('py') - m('ty')) : 0 };
      }).sort((a, b) => b.err - a.err).slice(0, 2).filter((p) => p.err > 60).map((p) => p.at);
      stats.lines = Math.round((stats.error / linePitch) * 10) / 10;
      stats.model = model.m.set;
      save(stats);
      logIt(true, stats, held);
      result(stats, true, prev);
    }

    function logIt(isQuick, stats, validation) {
      if (!logData) return;
      api('/api/calibration-log', { method: 'POST', body: {
        at: Date.now(), quick: isQuick, screen: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio }, video: { w: video.videoWidth, h: video.videoHeight },
        chosen: { set: model.m.set, lambda: model.m.lambda, cvError: model.m.cvError }, stats, validation,
        samples: model.samples.map((s) => ({ geo: s.geo, app: s.app, x: Math.round(s.x), y: Math.round(s.y), group: s.group })),
      } }).catch(() => {});
    }

    function failed(msg) {
      ov.innerHTML = `${cancelBtn}<div class="calib-card"><h2>Calibration needs another try</h2><p>${msg}</p>
        <p class="muted small">Make sure your face is visible in the preview and well lit, then try again.</p><button class="btn primary" id="again">Try again</button></div>`;
      ov.querySelector('#again').onclick = () => { quick = false; intro(); };
    }

    function result(s, isQuick, prev = null) {
      const q = s.error < 60 ? ['Excellent', 'ok'] : s.error < 100 ? ['Good', 'ok'] : s.error < 160 ? ['Fair', 'warn'] : ['Poor', 'bad'];
      ov.innerHTML = `<div class="calib-card">
        <h2>Calibration ${q[0].toLowerCase()}</h2>
        <div class="calib-score"><span class="badge ${q[1]}">${q[0]}</span><b>±${s.error}px</b><span class="muted">≈ ${s.lines} line${s.lines === 1 ? '' : 's'} of text</span></div>
        <p class="muted small">${q[1] === 'ok' ? 'The pointer should land on the right line and close to the right word. Clicking a word while you read teaches the tracker further.'
          : q[1] === 'warn' ? 'You can start reading now: the tracker keeps learning while you read (a quick look at a highlighted word at new paragraphs, and every word you click). "Improve" is optional.'
          : 'Accuracy is low. One "Improve" round usually helps a lot - or start reading and it will improve as you go. Check the light and your distance first.'}
          ${prev && s.error > prev.error * 1.5 ? '<br><b>Accuracy dropped since last time - you may be sitting differently. "Start over" is recommended.</b>' : ''}</p>
        <div class="row" style="justify-content:center;flex-wrap:wrap">
          <button class="btn" id="more">Improve (add ${15 + worst.length * 4} more points)</button>
          <button class="btn" id="test">Test with a gaze dot</button>
          <button class="btn" id="redo">Start over</button>
          <button class="btn primary" id="ok">Start reading</button>
        </div>
      </div>`;
      ov.querySelector('#more').onclick = () => points();
      ov.querySelector('#test').onclick = () => gazeTest(() => result(s, isQuick));
      ov.querySelector('#redo').onclick = () => { quick = false; intro(); };
      ov.querySelector('#ok').onclick = () => done(s);
    }

    // Free-look test: a dot follows the predicted gaze so the user can judge accuracy directly.
    function gazeTest(back) {
      ov.innerHTML = `<p class="calib-hint">Look at the numbered targets - the yellow dot shows where the tracker thinks you are looking.</p>
        ${[[15, 20], [85, 20], [50, 50], [15, 80], [85, 80]].map(([x, y], i) => `<span class="calib-mark" style="left:${x}%;top:${y}%">${i + 1}</span>`).join('')}
        <div class="calib-live"></div><button class="btn primary calib-done">Done</button>`;
      const dot = ov.querySelector('.calib-live'), fx = new OneEuro(1, 0.01), fy = new OneEuro(1, 0.01);
      let alive = true;
      (function tick() {
        if (!alive) return;
        const p = preds[preds.length - 1];
        if (p) { const t = p.t / 1000; dot.style.transform = `translate(${fx.filter(p.x, t)}px, ${fy.filter(p.y, t)}px)`; }
        requestAnimationFrame(tick);
      })();
      ov.querySelector('.calib-done').onclick = () => { alive = false; back(); };
    }

    intro();
  });
}
