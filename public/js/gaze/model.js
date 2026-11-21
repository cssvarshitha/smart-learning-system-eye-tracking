// GazeLearn gaze model: MediaPipe FaceMesh landmarks (with iris refinement) -> screen point.
// Pure code (no DOM) so it is unit-tested in Node.
//
// Why not WebGazer's model: WebGazer regresses on raw 10x6 eye images only and keeps just the last
// 50 training samples, so a full calibration gets overwritten and head movement breaks it.
// This model combines
//   * geometric features - where the iris sits inside each eye (horizontal + vertical), eyelid
//     opening (the strongest cue for looking up/down), and head pose (yaw, pitch, roll, position,
//     distance) so small head movements are compensated;
//   * appearance features - WebGazer-style normalised eye-patch brightness;
// keeps every calibration sample, and picks the feature set + regularisation for each user by
// leave-one-point-out cross-validation on their own calibration data.

const EYES = {
  right: { a: 33, b: 133, up: 159, lo: 145, iris: [468, 469, 470, 471, 472] },  // subject's right (image left)
  left: { a: 362, b: 263, up: 386, lo: 374, iris: [473, 474, 475, 476, 477] },
};
const NOSE = 1, CHIN = 152, FOREHEAD = 10, CHEEK_R = 234, CHEEK_L = 454;
export const PATCH_W = 10, PATCH_H = 6;

// Face geometry in pixel units from 478 normalised landmarks.
export function geometry(lm, W, H) {
  if (!lm || lm.length < 478) return null;
  const P = (i) => [lm[i].x * W, lm[i].y * H, (lm[i].z || 0) * W];
  const eye = (e) => {
    const a = P(e.a), b = P(e.b);
    const w = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const u = [(b[0] - a[0]) / w, (b[1] - a[1]) / w], v = [-u[1], u[0]]; // along / across the eye
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const c = e.iris.map(P).reduce((s, p) => [s[0] + p[0] / 5, s[1] + p[1] / 5], [0, 0]);
    const proj = (p, d) => ((p[0] - m[0]) * d[0] + (p[1] - m[1]) * d[1]) / w;
    const up = P(e.up), lo = P(e.lo);
    return { hx: proj(c, u), hy: proj(c, v), ap: proj(lo, v) - proj(up, v), lid: proj(up, v), m, w, u };
  };
  const R = eye(EYES.right), L = eye(EYES.left);
  const mid = [(R.m[0] + L.m[0]) / 2, (R.m[1] + L.m[1]) / 2];
  const ex = L.m[0] - R.m[0], ey = L.m[1] - R.m[1], d = Math.hypot(ex, ey) || 1;
  const u = [ex / d, ey / d], v = [-u[1], u[0]], n = P(NOSE);
  return {
    R, L, d,
    roll: Math.atan2(ey, ex),
    yaw: ((n[0] - mid[0]) * u[0] + (n[1] - mid[1]) * u[1]) / d,
    pitch: ((n[0] - mid[0]) * v[0] + (n[1] - mid[1]) * v[1]) / d,
    yawZ: (P(CHEEK_R)[2] - P(CHEEK_L)[2]) / d,
    pitchZ: (P(FOREHEAD)[2] - P(CHIN)[2]) / d,
    faceX: mid[0] / W, faceY: mid[1] / H, scale: d / W,
    ap: (R.ap + L.ap) / 2,
  };
}

export function geoVector(g) {
  const hx = (g.R.hx + g.L.hx) / 2, hy = (g.R.hy + g.L.hy) / 2, lid = (g.R.lid + g.L.lid) / 2;
  return [g.R.hx, g.R.hy, g.L.hx, g.L.hy, g.R.ap, g.L.ap, g.R.lid, g.L.lid,
    g.roll, g.yaw, g.pitch, g.yawZ, g.pitchZ, g.faceX, g.faceY, g.scale,
    hx * hx, hy * hy, hx * hy, lid * lid, hx * g.yaw, hy * g.pitch, lid * g.pitch];
}

// Eye-patch pixels -> zero-mean, unit-variance (robust to lighting changes).
export function normalizePatch(gray) {
  const n = gray.length, mean = gray.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(gray.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
  return Array.from(gray, (g) => (g - mean) / sd);
}

// Head positions the model was trained on (5th-95th percentile of each pose feature). Real logs showed the
// model is only reliable inside this range: reading with the head turned or leaning in (outside it) gave
// errors of hundreds of px, while a few looks taught in the new position cut the error ~354 -> ~145 px.
const POSE = { yaw: [9, 0.04], pitch: [10, 0.04], scale: [15, 0.08], faceX: [13, 0.04], faceY: [14, 0.04] }; // [geo index, margin]
export function poseRange(samples) {
  if (samples.length < 20) return null;
  const r = {};
  for (const [k, [i]] of Object.entries(POSE)) { const v = samples.map((s) => s.geo[i]).sort((a, b) => a - b); r[k] = [v[Math.floor(v.length * 0.05)], v[Math.floor(v.length * 0.95)]]; }
  return r;
}
// How far outside the trained range the head is (> 1 = beyond the margin) and which way it moved.
export function outOfRange(g, r) {
  if (!r) return { amount: 0, kind: null };
  let amount = 0, kind = null;
  for (const [k, [, m]] of Object.entries(POSE)) {
    const v = g[k], [lo, hi] = r[k], margin = k === 'scale' ? m * (lo + hi) / 2 : m;
    const a = Math.max(lo - v, v - hi, 0) / margin;
    if (a > amount) { amount = a; kind = k === 'scale' ? (v > hi ? 'closer' : 'further') : k === 'yaw' || k === 'pitch' ? 'turned' : 'moved'; }
  }
  return { amount, kind };
}

// Head pose summary used to warn when the user has moved away from the calibration position.
export const poseOf = (g) => ({ x: g.faceX, y: g.faceY, s: g.scale, yaw: g.yaw, pitch: g.pitch });
export function poseShift(p, ref) {
  if (!ref) return 0;
  return Math.max(Math.abs(p.x - ref.x) / 0.08, Math.abs(p.y - ref.y) / 0.08, Math.abs(p.s / ref.s - 1) / 0.12,
    Math.abs(p.yaw - ref.yaw) / 0.12, Math.abs(p.pitch - ref.pitch) / 0.12); // > 1 => moved too far
}

// Solve (symmetric positive definite) A X = B for two right-hand sides via Cholesky.
function solve2(A, b1, b2) {
  const n = A.length, Lm = A.map((r) => r.slice());
  for (let j = 0; j < n; j++) {
    let s = Lm[j][j];
    for (let k = 0; k < j; k++) s -= Lm[j][k] * Lm[j][k];
    Lm[j][j] = Math.sqrt(Math.max(s, 1e-12));
    for (let i = j + 1; i < n; i++) {
      let t = Lm[i][j];
      for (let k = 0; k < j; k++) t -= Lm[i][k] * Lm[j][k];
      Lm[i][j] = t / Lm[j][j];
    }
  }
  const sub = (b) => {
    const y = new Float64Array(n), x = new Float64Array(n);
    for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= Lm[i][k] * y[k]; y[i] = s / Lm[i][i]; }
    for (let i = n - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < n; k++) s -= Lm[k][i] * x[k]; x[i] = s / Lm[i][i]; }
    return x;
  };
  return [sub(b1), sub(b2)];
}

const SETS = { geo: (s) => s.geo, 'geo+app': (s) => (s.app ? s.geo.concat(s.app) : null) };

export class GazeModel {
  constructor() { this.samples = []; this.m = null; }

  // group = calibration point id (all frames looking at one target); weight > 1 for click corrections.
  add(geo, app, x, y, group, weight = 1) { this.samples.push({ geo, app, x, y, group, w: weight }); }
  get ready() { return !!this.m; }

  // Standardised design + normal equations with an unpenalised intercept (last column).
  #normal(set, rows) {
    const vec = SETS[set];
    const X = rows.map(vec);
    const D = X[0].length;
    const mean = new Float64Array(D), sd = new Float64Array(D);
    for (const v of X) for (let j = 0; j < D; j++) mean[j] += v[j] / X.length;
    for (const v of X) for (let j = 0; j < D; j++) sd[j] += (v[j] - mean[j]) ** 2 / X.length;
    for (let j = 0; j < D; j++) sd[j] = Math.sqrt(sd[j]) || 1;
    const z = X.map((v) => { const r = new Float64Array(D + 1); for (let j = 0; j < D; j++) r[j] = (v[j] - mean[j]) / sd[j]; r[D] = 1; return r; });
    const groups = new Map();
    rows.forEach((s, i) => {
      let G = groups.get(s.group);
      if (!G) groups.set(s.group, (G = { A: Array.from({ length: D + 1 }, () => new Float64Array(D + 1)), bx: new Float64Array(D + 1), by: new Float64Array(D + 1), idx: [], w: 0 }));
      const r = z[i], w = s.w;
      for (let a = 0; a <= D; a++) { const ra = r[a] * w; G.bx[a] += ra * s.x; G.by[a] += ra * s.y; const Aa = G.A[a]; for (let b = 0; b <= D; b++) Aa[b] += ra * r[b]; }
      G.idx.push(i); G.w += w;
    });
    return { D, mean, sd, z, groups };
  }

  #solve(N, lambda, exclude) {
    const { D, groups } = N;
    const A = Array.from({ length: D + 1 }, () => new Float64Array(D + 1)), bx = new Float64Array(D + 1), by = new Float64Array(D + 1);
    let wsum = 0;
    for (const [g, G] of groups) {
      if (g === exclude) continue;
      wsum += G.w;
      for (let a = 0; a <= D; a++) { bx[a] += G.bx[a]; by[a] += G.by[a]; for (let b = 0; b <= D; b++) A[a][b] += G.A[a][b]; }
    }
    for (let j = 0; j < D; j++) A[j][j] += lambda * wsum; // ridge (intercept not penalised)
    A[D][D] += 1e-9;
    return solve2(A, bx, by);
  }

  // Leave-one-point-out cross-validation chooses the feature set and ridge strength.
  // score(group): which groups the cross-validation is scored on (default: calibration dots and words).
  // The held-out predictions of the chosen model are kept in `cvPreds` (frames of the scored groups).
  fit({ lambdas = [0.001, 0.01, 0.1, 1], sets = ['geo', 'geo+app'], cv = true, score = (g) => /^[pw]/.test(g) } = {}) {
    const groupsN = new Set(this.samples.map((s) => s.group)).size;
    if (this.samples.length < 10 || groupsN < 4) throw new Error('Not enough calibration data.');
    let best = null;
    const candidates = cv ? sets : [this.m?.set || 'geo'];
    for (const set of candidates) {
      const rows = this.samples.filter((s) => SETS[set](s));
      if (rows.length < this.samples.length * 0.8) continue; // e.g. eye patches unavailable
      const N = this.#normal(set, rows);
      for (const lambda of cv ? lambdas : [this.m?.lambda ?? 0.01]) {
        let err = 0, n = 0;
        const preds = [];
        if (cv) {
          for (const [g, G] of N.groups) {
            if (!score(String(g))) continue;
            const [cx, cy] = this.#solve(N, lambda, g);
            const px = [], py = [];
            for (const i of G.idx) { px.push(dot(N.z[i], cx)); py.push(dot(N.z[i], cy)); }
            const s = rows[G.idx[0]];
            px.forEach((x, k) => preds.push({ tx: s.x, ty: s.y, px: x, py: py[k] }));
            err += Math.hypot(median(px) - s.x, median(py) - s.y); n++;
          }
          err /= n || 1;
        }
        if (!best || err < best.err) best = { set, lambda, err, N, preds };
      }
    }
    if (cv) this.cvPreds = best.preds;
    const [cx, cy] = this.#solve(best.N, best.lambda, null);
    this.m = { set: best.set, lambda: best.lambda, cvError: cv ? Math.round(best.err) : this.m?.cvError ?? null, mean: Array.from(best.N.mean), sd: Array.from(best.N.sd), cx: Array.from(cx), cy: Array.from(cy) };
    return this.m;
  }

  predict(geo, app) {
    const m = this.m;
    const v = SETS[m.set]({ geo, app });
    if (!v) return null;
    let x = m.cx[v.length], y = m.cy[v.length];
    for (let j = 0; j < v.length; j++) { const z = (v[j] - m.mean[j]) / m.sd[j]; x += z * m.cx[j]; y += z * m.cy[j]; }
    return { x, y };
  }

  toJSON() { return { m: this.m, samples: this.samples }; }
  static from(json) { const g = new GazeModel(); g.m = json?.m || null; g.samples = json?.samples || []; return g; }
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < b.length; i++) s += a[i] * b[i]; return s; };
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
