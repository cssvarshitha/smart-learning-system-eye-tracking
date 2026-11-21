// Tests the gaze model maths on a synthetic face (real-camera accuracy is measured by the
// in-app calibration validation, not here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { geometry, geoVector, GazeModel, normalizePatch, poseOf, poseShift, poseRange, outOfRange } from '../public/js/gaze/model.js';
import { rng } from './sim.mjs';

const gauss = (r) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const SCREEN = { w: 1400, h: 900 };

// 478 landmarks of a 640x480 camera image for a person looking at screen point (sx, sy).
// Eye-in-head rotation moves the iris inside the eye; the upper lid follows vertical gaze;
// head translation/yaw/pitch move the whole face (what the pose features must compensate).
function face(sx, sy, r, { head = { x: 0, y: 0, yaw: 0, pitch: 0 }, noise = 0.25 } = {}) {
  const W = 640, H = 480, s = 1.6;                                   // ~1.6 px per mm at arm's length
  // eye-in-head angle = direction from the (moved) eye to the target, minus head rotation
  const thx = Math.atan(((sx - SCREEN.w / 2) * 0.22 - head.x / s) / 600) - head.yaw; // screen px -> mm -> angle
  const thy = Math.atan(((sy + 150) * 0.22 - head.y / s) / 600) - head.pitch;        // camera sits above the screen
  const cx = W / 2 + head.x + head.yaw * 40 * s, cy = H / 2 + head.y + head.pitch * 40 * s;
  const lm = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const put = (i, x, y, z = 0) => { lm[i] = { x: (x + gauss(r) * noise) / W, y: (y + gauss(r) * noise) / H, z: z / W }; };
  for (const [sign, a, b, up, lo, iris] of [[-1, 33, 133, 159, 145, 468], [1, 362, 263, 386, 374, 473]]) {
    const ex = cx + sign * 32 * s, ey = cy;
    put(a, ex - 14 * s, ey); put(b, ex + 14 * s, ey);
    const ix = ex - 12 * s * Math.sin(thx), iy = ey + 12 * s * Math.sin(thy);
    put(up, ex, ey - 5 * s + 6 * s * Math.sin(thy)); put(lo, ex, ey + 4 * s + 1 * s * Math.sin(thy));
    for (let k = 0; k < 5; k++) put(iris + k, ix + (k ? Math.cos(k) * 5 * s : 0), iy + (k ? Math.sin(k) * 5 * s : 0));
  }
  put(1, cx + Math.sin(head.yaw) * 30 * s, cy + 35 * s + Math.sin(head.pitch) * 25 * s, -30 * s);
  put(152, cx, cy + 90 * s, 0); put(10, cx, cy - 60 * s, -10 * s - Math.sin(head.pitch) * 40 * s);
  put(234, cx - 70 * s, cy + 20 * s, Math.sin(head.yaw) * 50 * s); put(454, cx + 70 * s, cy + 20 * s, -Math.sin(head.yaw) * 50 * s);
  return lm;
}

function calibrate(model, r, points, prefix, frames = 25) {
  points.forEach(([x, y], i) => {
    for (let f = 0; f < frames; f++) {
      const head = { x: gauss(r) * 4, y: gauss(r) * 4, yaw: gauss(r) * 0.02, pitch: gauss(r) * 0.02 }; // natural head jitter
      model.add(geoVector(geometry(face(x, y, r, { head }), 640, 480)), null, x, y, prefix + i);
    }
  });
}
// Calibration head-movement step: keep looking at a dot while moving the head a little.
function headMotion(model, r, prefix) {
  [[0.5, 0.5], [0.2, 0.25], [0.8, 0.75]].forEach(([fx, fy], k) => {
    const x = fx * SCREEN.w, y = fy * SCREEN.h;
    for (let f = 0; f < 90; f++) {
      const ph = f / 90 * 2 * Math.PI;
      const head = { x: 35 * Math.sin(ph), y: 22 * Math.sin(2 * ph), yaw: 0.07 * Math.sin(ph + 1), pitch: 0.05 * Math.cos(ph) };
      model.add(geoVector(geometry(face(x, y, r, { head }), 640, 480)), null, x, y, `${prefix}${k}-${Math.floor(f / 22)}`);
    }
  });
}
const GRID = [8, 29, 50, 71, 92].flatMap((x) => [12, 50, 88].map((y) => [x / 100 * SCREEN.w, y / 100 * SCREEN.h]));
const TEST = [[0.2, 0.3], [0.8, 0.3], [0.5, 0.55], [0.3, 0.75], [0.7, 0.75], [0.45, 0.2]].map(([x, y]) => [x * SCREEN.w, y * SCREEN.h]);

test('geometry: iris offset and eyelid opening respond to gaze', () => {
  const r = rng(1);
  const left = geometry(face(100, 450, r, { noise: 0 }), 640, 480), right = geometry(face(1300, 450, r, { noise: 0 }), 640, 480);
  const up = geometry(face(700, 50, r, { noise: 0 }), 640, 480), down = geometry(face(700, 850, r, { noise: 0 }), 640, 480);
  assert.notEqual(Math.sign(left.R.hx - right.R.hx), 0);
  assert.ok(Math.abs(left.R.hx - right.R.hx) > 0.1, 'horizontal iris shift');
  assert.ok(down.R.hy > up.R.hy && down.ap < up.ap, 'looking down: iris lower, eye less open');
});

test('model learns gaze from calibration and generalises to new points', () => {
  const r = rng(7), model = new GazeModel();
  calibrate(model, r, GRID, 'p');
  const chosen = model.fit({ sets: ['geo'] });
  let err = 0;
  for (const [x, y] of TEST) {
    const preds = Array.from({ length: 20 }, () => model.predict(geoVector(geometry(face(x, y, r, { head: { x: gauss(r) * 4, y: gauss(r) * 4, yaw: 0, pitch: 0 } }), 640, 480)), null));
    const mx = preds.reduce((s, p) => s + p.x, 0) / preds.length, my = preds.reduce((s, p) => s + p.y, 0) / preds.length;
    err += Math.hypot(mx - x, my - y) / TEST.length;
  }
  assert.ok(err < 45, `mean error ${err.toFixed(1)}px (cv ${chosen.cvError}px)`);
});

test('pose features compensate a head shift after calibration', () => {
  const r = rng(3), model = new GazeModel();
  calibrate(model, r, GRID, 'p');
  model.fit({ sets: ['geo'] });
  const moved = { x: 25, y: -15, yaw: 0.04, pitch: -0.03 };
  let err = 0;
  for (const [x, y] of TEST) { const p = model.predict(geoVector(geometry(face(x, y, r, { head: moved }), 640, 480)), null); err += Math.hypot(p.x - x, p.y - y) / TEST.length; }
  assert.ok(err < 120, `mean error after head shift ${err.toFixed(1)}px`);
});

test('a head-movement calibration step makes the model robust to moving the head', () => {
  const evalMoved = (withHead) => {
    const r = rng(11), model = new GazeModel();
    calibrate(model, r, GRID, 'p');
    if (withHead) headMotion(model, r, 'h');
    model.fit({ sets: ['geo'] });
    let err = 0, n = 0;
    for (const head of [{ x: 30, y: -18, yaw: 0.06, pitch: -0.04 }, { x: -28, y: 15, yaw: -0.05, pitch: 0.04 }])
      for (const [x, y] of TEST) { const p = model.predict(geoVector(geometry(face(x, y, r, { head }), 640, 480)), null); err += Math.hypot(p.x - x, p.y - y); n++; }
    return err / n;
  };
  const without = evalMoved(false), withHead = evalMoved(true);
  assert.ok(withHead < without * 0.75, `error after moving the head: without step ${without.toFixed(0)}px, with step ${withHead.toFixed(0)}px`);
});

test('model serialises, appearance features are optional, and too little data is rejected', () => {
  const r = rng(5), model = new GazeModel();
  assert.throws(() => model.fit(), /Not enough/);
  calibrate(model, r, GRID.slice(0, 9), 'p', 10);
  model.fit();
  const again = GazeModel.from(JSON.parse(JSON.stringify(model)));
  const g = geoVector(geometry(face(600, 400, r), 640, 480));
  assert.deepEqual(again.predict(g, null), model.predict(g, null));
  assert.equal(model.m.set, 'geo'); // no eye patches supplied -> geometric model
});

test('patch normalisation and pose shift', () => {
  const z = normalizePatch([10, 20, 30, 40]);
  assert.ok(Math.abs(z.reduce((a, b) => a + b, 0)) < 1e-9);
  const g = geometry(face(700, 450, rng(2), { noise: 0 }), 640, 480), ref = poseOf(g);
  assert.equal(poseShift(ref, ref), 0);
  assert.ok(poseShift({ ...ref, s: ref.s * 1.3 }, ref) > 1, 'leaning in is detected');
});

test('pose range: the model knows which head positions it was trained on', () => {
  const r = rng(4), model = new GazeModel();
  calibrate(model, r, GRID, 'p');
  const range = poseRange(model.samples);
  const at = (head) => outOfRange(geometry(face(700, 450, r, { head }), 640, 480), range);
  assert.ok(at({ x: 0, y: 0, yaw: 0, pitch: 0 }).amount < 1, 'calibration position is inside');
  const turned = at({ x: 0, y: 0, yaw: 0.25, pitch: 0 });
  assert.ok(turned.amount > 1 && turned.kind === 'turned', JSON.stringify(turned));
  const lean = outOfRange({ ...geometry(face(700, 450, r), 640, 480), scale: range.scale[1] * 1.25 }, range);
  assert.ok(lean.amount > 1 && lean.kind === 'closer', JSON.stringify(lean));
});

test('cross-validation can be scored on chosen groups and returns their held-out predictions', () => {
  const r = rng(6), model = new GazeModel();
  calibrate(model, r, GRID, 'p');
  calibrate(model, r, TEST, 'q', 10);
  model.fit({ sets: ['geo'], score: (g) => g.startsWith('q') });
  assert.equal(model.cvPreds.length, TEST.length * 10);
  const err = model.cvPreds.reduce((s, p) => s + Math.hypot(p.px - p.tx, p.py - p.ty), 0) / model.cvPreds.length;
  assert.ok(err > 0 && err < 80, `held-out error on the scored dots ${err.toFixed(1)}px`);
});
