// Gaze -> word engine. Pure functions/classes (no DOM) so the browser, the seed script
// and the Node tests all run exactly the same code.
//
//   raw gaze ─► median-of-3 (spike rejection) ─► One-Euro filter (adaptive smoothing)
//            ─► + calibration offset ─► WordTracker (Bayesian filter over words in reading order)
//            ─► { index, onText }  →  pointer + highlight in the UI

// One-Euro filter (Casiez, Roussel & Vogel, CHI 2012): heavy smoothing while the eye is still,
// little lag when it moves fast. Time in seconds.
export class OneEuro {
  constructor(minCutoff = 0.8, beta = 0.004, dCutoff = 1) {
    Object.assign(this, { minCutoff, beta, dCutoff });
    this.reset();
  }
  reset() { this.x = null; this.dx = 0; this.t = 0; }
  static alpha(cutoff, dt) { return 1 / (1 + 1 / (2 * Math.PI * cutoff * dt)); }
  filter(x, t) {
    if (this.x === null) { this.x = x; this.t = t; return x; }
    const dt = Math.max(1e-3, t - this.t);
    this.t = t;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * ((x - this.x) / dt - this.dx);
    this.x += OneEuro.alpha(this.minCutoff + this.beta * Math.abs(this.dx), dt) * (x - this.x);
    return this.x;
  }
}

const median3 = (a, b, c) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

// Defaults tuned with tests/sim.mjs: light smoothing, the WordTracker does the heavy lifting.
export class GazeSmoother {
  constructor({ minCutoff = 4, beta = 0.02 } = {}) {
    this.fx = new OneEuro(minCutoff, beta);
    this.fy = new OneEuro(minCutoff, beta);
    this.hist = [];
  }
  reset() { this.fx.reset(); this.fy.reset(); this.hist = []; }
  push(x, y, tMs) {
    this.hist.push([x, y]);
    if (this.hist.length > 3) this.hist.shift();
    if (this.hist.length === 3) {
      const [a, b, c] = this.hist;
      x = median3(a[0], b[0], c[0]);
      y = median3(a[1], b[1], c[1]);
    }
    return { x: this.fx.filter(x, tMs / 1000), y: this.fy.filter(y, tMs / 1000) };
  }
}

// Discrete Bayes filter (an HMM forward pass) over the words on screen.
//  prediction: readers mostly stay on a word, else move forward one/two words; regressions are
//              rarer; a small uniform floor allows jumps anywhere. Because words are in reading
//              order, "next word" after a line's last word is the next line's first word, so the
//              pointer only changes line on a natural return sweep.
//  update:     Gaussian likelihood of the gaze point given each word's box. A wide sigma (about
//              2.4x the per-sample error) lets the reading prior dominate, and for webcam gaze the
//              vertical sigma is widened again (yTrust): real webcam error drifts slowly, so vertical
//              gaze is weak evidence and line changes come mostly from the reading sequence and
//              explicit return sweeps (see tests/sim.mjs and docs/ARCHITECTURE.md 6.6).
//              Each sample's evidence is weighted by the time it covers (dt / one 30 fps frame), so a
//              9 fps camera moves the pointer like a 30 fps one; unweighted, the reading prior outran the
//              gaze at low frame rates and the pointer raced ahead of the reader (docs 6.14). Capped at 4:
//              the first frame after a blink gap (eyelids still half open = "looking down") is one frame.
// Line-by-line drift correction (`adapt`): a webcam calibration slowly goes stale (posture, eyelids,
// light). Each time a line is read through and the eyes sweep to the next line, the gaze recorded on
// that line is compared with where the line really is, and the offset is nudged. It only learns from
// fully-read lines followed by a normal return sweep, which avoids the wrong-line lock-in of naive
// per-sample drift correction (measured in tests/sim.mjs).
export class WordTracker {
  constructor(opts = {}) {
    this.o = {
      sigmaX: 130, sigmaY: 130, // likelihood width (px); set from calibration results
      pMove: 0.15,              // chance of leaving the current word per 33 ms (tuned)
      floor: 0.01,              // uniform jump probability per step
      offText: 3.2,             // sigmas from every word => looking away from the text
      switchMargin: 0,          // extra posterior a new word needs to take over (0 = argmax)
      backMargin: 0,            // ...when the new word is BEHIND the current one (reading moves forward)
      yTrust: 1,                // vertical likelihood widened by this factor (4 for webcam gaze: drifts vertically)
      sweep: 0,                 // return-sweep transition: right part of a line -> start of the next line
      adapt: false,             // line-by-line drift correction
      adaptRate: 0.5, adaptRateX: 0.3, adaptMax: 200,
      adaptGate: 2.5,           // ignore a line whose gaze sits > this many line pitches away (wrong paragraph)
      jump: false,              // detect deliberate jumps (gaze stays far from the pointer's line)
      jumpLines: 2.5, jumpSig: 3.5, jumpTau: 150, jumpHold: 150, relocMs: 500, // threshold = max(lines x pitch, sig x gaze error), smoothing, must persist (ms), re-lock window
      // Self-calibration while reading (`adaptScale`): every line read through and left by a normal return
      // sweep, plus every known look (start word, accuracy check, clicked word), is a pair (raw gaze height,
      // true line height). A ridge fit of scale + offset over recent pairs corrects errors that depend on
      // screen height (e.g. lower lines estimated too high), which a single offset cannot.
      adaptScale: false, scaleForget: 0.8, scaleRidge: 2, scaleMin: 0.7, scaleMax: 1.6,
      scaleInit: 1,             // starting vertical scale (and the value the fit is pulled toward)
      adaptSigma: false,        // learn the per-sample vertical error from read lines (sets sigmaY)
      // Reading pace (`adaptPace`): pMove is how fast the pointer expects to move on. A fixed value fits
      // one reading speed only - for a slower reader the pointer runs ahead and flickers between words.
      // Each line read through gives the reader's words per second, and pMove follows it
      // (pMove x (pace / paceRef)^paceExp, clamped).
      adaptPace: false, paceRef: 0.0035, paceExp: 0.7, paceRate: 0.3, pMoveMin: 0.04, pMoveMax: 0.22,
      ...opts,
    };
    this.words = [];
    this.reset();
  }
  reset() {
    this.idx = -1; this.offset = { x: 0, y: 0 }; this.run = null; this.ay = this.o.scaleInit; this.st = null; this.sdY = null;
    this.post = new Float64Array(this.words.length);
    this.dyE = 0; this.reloc = 0; this.pace = null; this.pm = this.o.pMove;
  }
  // Reading starts here (e.g. the first word of the text): trust it instead of a noisy first guess.
  anchor(i) {
    if (!this.words[i]) return;
    this.post.fill(0); this.post[i] = 1; this.idx = i; this.run = null; this.dyE = 0; this.reloc = 0;
  }
  setSigma(sx, sy) { this.o.sigmaX = sx; this.o.sigmaY = sy; }
  // A known look (start word, accuracy check, clicked word): raw gaze vs. the true target, both in
  // viewport px. `fresh` drops what was learned so far (the gaze model itself was just retrained).
  observe(rx, ry, tx, ty, w = 3, fresh = false) {
    if (fresh) { this.st = null; this.ay = this.o.scaleInit; }
    this.offset.x = tx - rx;
    if (this.o.adaptScale) this.#fitY(ry, ty, w);
    this.offset.y = ty - this.ay * ry;
  }
  #fitY(raw, tgt, w) {
    const o = this.o, s = (this.st ||= { w: 0, x: 0, y: 0, xx: 0, xy: 0 });
    for (const k in s) s[k] *= o.scaleForget;
    s.w += w; s.x += w * raw; s.y += w * tgt; s.xx += w * raw * raw; s.xy += w * raw * tgt;
    const K = o.scaleRidge * 4e4; // pseudo-data pulling the scale toward scaleInit (about scaleRidge lines spread +-200 px)
    const det = (s.xx + K) * s.w - s.x * s.x;
    this.ay = det > 0 ? Math.max(o.scaleMin, Math.min(o.scaleMax, ((s.xy + K * o.scaleInit) * s.w - s.x * s.y) / det)) : o.scaleInit;
    this.offset.y = Math.max(-400, Math.min(400, (s.y - this.ay * s.x) / s.w));
  }
  // User looked at word i (re-center key / click): shift so the current gaze lands on it.
  recenter(i, gx, gy) {
    const w = this.words[i];
    if (!w) return;
    this.offset = { x: w.x + w.w / 2 - gx, y: w.y + w.h / 2 - gy };
    this.post.fill(0); this.post[i] = 1; this.idx = i;
  }
  // words: [{x, y, w, h}] in page coordinates, in reading order.
  setLayout(words) {
    const same = words.length === this.words.length;
    this.words = words;
    if (!same) { this.post = new Float64Array(words.length); this.idx = -1; }
    // line structure: a new line starts when a word sits clearly lower (or wraps back left)
    this.lineOf = new Int32Array(words.length);
    this.lines = [];
    words.forEach((w, i) => {
      const prev = words[i - 1];
      if (!prev || w.y > prev.y + prev.h / 2 || w.x < prev.x - w.h) this.lines.push({ first: i, last: i });
      const L = this.lines[this.lines.length - 1];
      L.last = i;
      this.lineOf[i] = this.lines.length - 1;
    });
    for (const L of this.lines) {
      let top = Infinity, bottom = -Infinity;
      for (let i = L.first; i <= L.last; i++) { top = Math.min(top, words[i].y); bottom = Math.max(bottom, words[i].y + words[i].h); }
      L.cy = (top + bottom) / 2;
    }
    const gaps = this.lines.slice(1).map((L, i) => L.cy - this.lines[i].cy).sort((a, b) => a - b);
    this.pitch = gaps[gaps.length >> 1] || 50;
    this.run = null;
  }

  // Learn the current gaze offset from a line that was read through, once the eyes move to the next line.
  #adapt(prevIdx, newIdx) {
    const r = this.run, o = this.o;
    const newLine = this.lineOf[newIdx];
    if (r && newLine === r.line + 1) {
      const L = this.lines[r.line], len = L.last - L.first + 1;
      const rawV = r.vy / r.n, tgtV = L.cy - r.vt / r.n; // viewport px
      const resid = tgtV - (this.ay * rawV + this.offset.y); // how far the corrected gaze sat from this line
      if (r.n >= 12 && r.words.size >= Math.max(3, Math.ceil(len * 0.5)) && Math.abs(resid) < o.adaptGate * this.pitch) {
        const clamp = (v) => Math.max(-o.adaptMax, Math.min(o.adaptMax, v));
        if (o.adaptSigma) { const sd = Math.sqrt(r.sy2 / r.n); this.sdY = this.sdY === null ? sd : this.sdY + 0.3 * (sd - this.sdY); o.sigmaY = Math.max(0.8 * this.pitch, Math.min(300, 2.4 * this.sdY)); }
        if (o.adaptScale) this.#fitY(rawV, tgtV, 1);
        else this.offset.y = clamp(this.offset.y + o.adaptRate * (L.cy - r.gy / r.n - this.offset.y));
        this.offset.x = clamp(this.offset.x + o.adaptRateX * (r.wx / r.n - r.gx / r.n - this.offset.x));
        if (o.adaptPace && r.ms > 400) this.#learnPace(len / r.ms);
      }
    }
    this.run = { line: newLine, gx: 0, gy: 0, wx: 0, vy: 0, vt: 0, sy2: 0, n: 0, ms: 0, words: new Set() };
  }
  #learnPace(wordsPerMs) {
    const o = this.o, lp = Math.log(Math.max(1e-4, Math.min(0.02, wordsPerMs)));
    this.pace = this.pace === null ? lp : this.pace + o.paceRate * (lp - this.pace);
    this.pm = Math.max(o.pMoveMin, Math.min(o.pMoveMax, o.pMove * Math.exp(o.paceExp * (this.pace - Math.log(o.paceRef)))));
  }
  // Indices of words whose box intersects [top, bottom] (assumes y grows with reading order).
  range(top, bottom) {
    const W = this.words;
    let lo = 0, hi = W.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (W[m].y + W[m].h < top) lo = m + 1; else hi = m; }
    let a = lo; hi = W.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (W[m].y <= bottom) lo = m + 1; else hi = m; }
    return [a, lo - 1];
  }

  // vtop: page y of the viewport top (scrollY) - the gaze error depends on screen position, not page position.
  update(gx, gy, dtMs, lo = 0, hi = this.words.length - 1, vtop = 0) {
    const { words: W, post: P, o } = this;
    if (!W.length || hi < lo) return { index: this.idx, onText: false, prob: 0 };
    const x = gx + this.offset.x, y = this.ay * (gy - vtop) + vtop + this.offset.y;
    const m = hi - lo + 1;
    // Jump detection: gaze stays several lines away from the pointer's line -> briefly let the gaze
    // decide (plain vertical trust, high jump probability) so the pointer re-locks quickly.
    if (o.jump && this.lineOf && this.idx >= lo && this.idx <= hi) {
      const a = 1 - Math.exp(-Math.min(dtMs, 250) / o.jumpTau);
      this.dyE += a * (y - this.lines[this.lineOf[this.idx]].cy - this.dyE);
      const thr = Math.max(o.jumpLines * this.pitch, (o.jumpSig * o.sigmaY) / 2.4); // sigmaY = 2.4 x gaze error
      this.far = Math.abs(this.dyE) > thr ? (this.far || 0) + Math.min(dtMs, 250) : 0;
      if (!this.reloc && this.far >= o.jumpHold) { this.reloc = o.relocMs; this.run = null; this.dyE = 0; this.far = 0; }
    }
    const relocating = this.reloc > 0;
    if (relocating) this.reloc = Math.max(0, this.reloc - Math.min(dtMs, 250));
    const kL = Math.min((Math.max(dtMs, 1) * 30) / 1000, 4); // 30 fps frames this sample covers (exactly 1 at 30 fps)
    const L = new Float64Array(m);
    let minD = Infinity; // off-text test uses the plain (unwidened) error so looking away is still detected
    const sy = o.sigmaY * (relocating ? 1 : o.yTrust);
    for (let i = 0; i < m; i++) {
      const w = W[lo + i];
      const dx = Math.max(0, Math.abs(x - (w.x + w.w / 2)) - w.w / 2) / o.sigmaX;
      const ady = Math.max(0, Math.abs(y - (w.y + w.h / 2)) - w.h / 4);
      L[i] = Math.exp(-0.5 * kL * (dx * dx + (ady / sy) ** 2));
      minD = Math.min(minD, dx * dx + (ady / o.sigmaY) ** 2);
    }
    if (minD > o.offText * o.offText) return { index: this.idx, onText: false, prob: 0 };

    const k = Math.min(Math.max(dtMs, 1), 250) / 33.3;
    const pm = 1 - Math.pow(1 - (o.adaptPace ? this.pm : o.pMove), k);
    const floor = 1 - Math.pow(1 - (relocating ? 0.1 : o.floor), k);
    let mass = 0;
    for (let i = lo; i <= hi; i++) mass += P[i];
    const p = (i) => (i < lo || i > hi ? 0 : mass > 1e-12 ? P[i] / mass : 1 / m);
    // Return sweeps: probability mass in the right 40% of each line may jump to the next line's start,
    // so a big leftward jump means "next line" even if the pointer was slightly behind the reader.
    const sweepIn = new Map();
    if (o.sweep && this.lineOf) {
      for (let li = this.lineOf[lo]; li <= this.lineOf[hi] && li < this.lines.length - 1; li++) {
        const Ln = this.lines[li], tail = Ln.first + Math.floor((Ln.last - Ln.first + 1) * 0.6);
        let t = 0;
        for (let j = Math.max(tail, lo); j <= Math.min(Ln.last, hi); j++) t += p(j);
        const nx = this.lines[li + 1].first;
        if (t > 0) { sweepIn.set(nx, (sweepIn.get(nx) || 0) + 0.7 * t); sweepIn.set(nx + 1, (sweepIn.get(nx + 1) || 0) + 0.3 * t); }
      }
    }
    const post = new Float64Array(m);
    let sum = 0;
    for (let i = 0; i < m; i++) {
      const j = lo + i;
      const prior = (1 - pm) * p(j) + pm * (0.72 * p(j - 1) + 0.1 * p(j - 2) + 0.1 * p(j + 1) + 0.08 * p(j + 2) + o.sweep * (sweepIn.get(j) || 0));
      post[i] = ((1 - floor) * prior + floor / m) * L[i];
      sum += post[i];
    }
    let best = 0;
    for (let i = 0; i < m; i++) { post[i] /= sum; P[lo + i] = post[i]; if (post[i] > post[best]) best = i; }
    best += lo;

    const cur = this.idx;
    const margin = best < cur ? o.backMargin : o.switchMargin;
    if (cur < lo || cur > hi || (best !== cur && P[best] > P[cur] + margin)) this.idx = best;
    if (o.adapt && this.lineOf && !relocating) {
      if (!this.run || this.lineOf[this.idx] !== this.run.line) this.#adapt(cur, this.idx);
      const r = this.run, w = W[this.idx];
      r.gx += gx; r.gy += gy; r.wx += w.x + w.w / 2; r.vy += gy - vtop; r.vt += vtop; r.sy2 += (y - this.lines[r.line].cy) ** 2; r.ms += Math.min(dtMs, 250); r.n++; r.words.add(this.idx);
    }
    return { index: this.idx, onText: true, prob: P[this.idx] };
  }
}

// Webcam-gaze word tracker settings used by the reader (tuned with tests/sim.mjs on drift measured in real
// sessions): line-by-line drift correction, explicit return sweeps, weak vertical evidence while reading, and
// jump detection so the pointer re-locks quickly when the reader moves to another paragraph.
// adaptScale: every line read through also teaches the tracker how gaze height maps to screen height
// (scale + offset), so lower lines that the webcam estimates too high are corrected while reading
// (tests/sim.mjs: compressed sessions with paragraph jumps 73% -> 77% correct line, neutral elsewhere).
export const GAZE_TRACKER = { adapt: true, adaptRate: 0.4, adaptRateX: 0.3, adaptGate: 2.5, sweep: 0.15, yTrust: 4, pMove: 0.15,
  jump: true, jumpLines: 2.5, jumpSig: 3.5, jumpTau: 150, jumpHold: 150, relocMs: 500, adaptScale: true,
  // adaptPace: the pointer follows the reader's own speed, learned from each line read through (a fixed
  // pMove made the pointer run ahead of slower readers - tests/sim.mjs, half-speed reader: correct line
  // 67% -> 93%, correct word 24% -> 46%; normal-speed line accuracy unchanged).
  adaptPace: true, paceRef: 0.0029 };

// Turns validation samples into tracker parameters.
// samples: [{tx, ty, px, py}] target vs predicted (viewport px).
export function calibrationStats(samples, height = 800) {
  if (!samples.length) return null;
  const n = samples.length;
  const bx = samples.reduce((s, p) => s + p.px - p.tx, 0) / n;
  const by = samples.reduce((s, p) => s + p.py - p.ty, 0) / n;
  const rms = (f) => Math.sqrt(samples.reduce((s, p) => s + f(p) ** 2, 0) / n);
  const err = samples.reduce((s, p) => s + Math.hypot(p.px - p.tx, p.py - p.ty), 0) / n;
  return {
    error: Math.round(err),                                                      // mean distance (px)
    accuracy: Math.max(0, Math.round(100 - (err / (height / 2)) * 100)),         // WebGazer-style %
    bias: { x: Math.round(bx), y: Math.round(by) },
    sigmaX: Math.round(Math.min(320, Math.max(60, 2.4 * rms((p) => p.px - p.tx - bx)))),  // tracker likelihood widths
    sigmaY: Math.round(Math.min(300, Math.max(50, 2.4 * rms((p) => p.py - p.ty - by)))),
  };
}

// Splits text into paragraphs of word tokens (whitespace-delimited, punctuation kept on the word).
export function tokenize(text) {
  return String(text).replace(/\r/g, '').split(/\n\s*\n/).map((p) => p.split(/\s+/).filter(Boolean)).filter((p) => p.length);
}

export const cleanWord = (w) => String(w).toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
