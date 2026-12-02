// Reading + webcam-gaze simulator used by the tests and `node tests/sim.mjs` (prints a benchmark).
import { GazeSmoother, WordTracker, GAZE_TRACKER } from '../public/js/gaze/engine.js';
import { SessionRecorder } from '../public/js/gaze/metrics.js';

export function rng(seed = 1) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
}
const gauss = (r) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());

// Word boxes like the reader default: 26px font (~13px/char), line-height 2.1 (~55px pitch), 900px column.
// `para`: words per paragraph (0 = one block); paragraphs are separated by an extra gap like the reader's.
export function layout(n, r, { charW = 13, pitch = 55, width = 900, para = 0 } = {}) {
  const words = [];
  let x = 0, y = 0;
  for (let i = 0; i < n; i++) {
    const w = (2 + Math.floor(r() * 8)) * charW;
    if (para && i > 0 && i % para === 0) { x = 0; y += pitch * 1.55; }
    else if (x + w > width) { x = 0; y += pitch; }
    words.push({ x: x + 100, y: y + 100, w, h: pitch * 0.62 });
    x += w + charW * 0.6;
  }
  return words;
}

// True reading path (skips, regressions) sampled at `hz` with webcam-like error:
// constant bias + slow random-walk drift + per-sample Gaussian noise + occasional outliers.
// `wander` adds temporally correlated error (AR(1), ~400 ms correlation) - what real WebGazer
// output looks like: the estimate sits off-target for hundreds of ms, then drifts elsewhere.
// `stall`: chance that a long word (>= 8 letters) costs the reader an extra 1.2-2 s (a genuinely hard word).
// `drift`: the calibration slowly going stale (random-walk bias, ~`drift` px per minute), and
// `squeeze`: vertical compression of the mapping around the text centre - both seen in real logs.
// `jumpEvery`: after about this many words the reader jumps to the start of a line `jumpRange` line
// pitches away (default: more than 3, e.g. the middle of another paragraph) and continues reading there.
// `checkEvery`: the reader's automatic accuracy check - at a paragraph start reached by forward
// reading, at least this many ms after the last check, the reader looks at the highlighted first word.
export function simulate(words, r, { noise = 55, wander = 0, bias = { x: 0, y: 0 }, hz = 30, regress = 0.1, skip = 0.15, slow = 1, stall = 0, drift = 0, startFix = 0, jumpEvery = 0, jumpRange = [3, Infinity], jumpToPara = false, checkEvery = 0, checkMs = 1600 } = {}) {
  const seq = [], jumpAt = new Set();
  const lineStarts = words.map((w, i) => i).filter((i) => i === 0 || words[i].y > words[i - 1].y + 1);
  let sinceJump = 0;
  for (let i = 0; i < words.length && seq.length < words.length * 1.6;) {
    seq.push(i);
    if (jumpEvery && ++sinceJump > jumpEvery) {
      const far = lineStarts.filter((j) => { const d = Math.abs(words[j].y - words[i].y) / (words[i].h / 0.62); return d > jumpRange[0] && d <= jumpRange[1] && j < words.length - 40 && (!jumpToPara || (j > 0 && words[j].y - words[j - 1].y > 1.3 * (words[j].h / 0.62))); });
      if (far.length) { i = far[Math.floor(r() * far.length)]; jumpAt.add(seq.length); sinceJump = 0; continue; }
    }
    if (r() < regress && i > 3) i -= 1 + Math.floor(r() * 3);
    else i += r() < skip ? 2 : 1;
  }
  const out = [], dt = 1000 / hz, walk = { x: 0, y: 0 }, ar = { x: 0, y: 0 }, slowBias = { x: 0, y: 0 };
  const stepSd = drift / Math.sqrt(60000 / dt);
  // optional "look at the highlighted first word to begin" fixation before reading starts
  const fixes = startFix ? [{ wi: 0, dur: startFix, warm: true }, ...seq.map((wi) => ({ wi }))] : seq.map((wi) => ({ wi }));
  const a = Math.exp(-dt / 400), innov = Math.sqrt(1 - a * a) * wander;
  let t = 0;
  out.seq = seq;
  let fixNo = 0, lastCheck = 0, prevWi = -1;
  const paraStart = (i) => i > 0 && words[i].y - words[i - 1].y > 1.3 * (words[i].h / 0.62);
  out.checks = 0;
  for (let k = 0; k < fixes.length; k++) {
    if (checkEvery && !fixes[k].warm && fixes[k].wi > prevWi && paraStart(fixes[k].wi) && t - lastCheck >= checkEvery) {
      fixes.splice(k, 0, { wi: fixes[k].wi, dur: checkMs, warm: true });
      lastCheck = t;
      out.checks++;
    }
    const { wi, warm, dur: fixDur } = fixes[k];
    if (!warm) prevWi = wi;
    const jumped = !warm && jumpAt.has(fixNo++);
    const w = words[wi];
    const fx = w.x + w.w * (warm ? 0.5 : 0.3 + 0.3 * r()), fy = w.y + w.h / 2;
    let dur = fixDur || (180 + w.w * 1.2 + r() * 120) * slow;
    if (w.w >= 96 && !out.stalls?.has(wi) && r() < stall) { dur += 1200 + r() * 800; (out.stalls ||= new Set()).add(wi); }
    for (let s = 0; s < dur; s += dt, t += dt) {
      walk.x = Math.max(-30, Math.min(30, walk.x + gauss(r) * 1.5));
      walk.y = Math.max(-30, Math.min(30, walk.y + gauss(r) * 1.5));
      slowBias.x = Math.max(-2 * drift, Math.min(2 * drift, slowBias.x + gauss(r) * stepSd));
      slowBias.y = Math.max(-2 * drift, Math.min(2 * drift, slowBias.y + gauss(r) * stepSd));
      ar.x = a * ar.x + innov * gauss(r);
      ar.y = a * ar.y + innov * gauss(r);
      const spike = r() < 0.03 ? 250 : 0;
      out.push({
        t, word: wi, since: s, warm, jumped: jumped && s === 0,
        gx: fx + bias.x + walk.x + slowBias.x + ar.x + gauss(r) * noise + gauss(r) * spike,
        gy: fy + bias.y + walk.y + slowBias.y + ar.y + gauss(r) * noise + gauss(r) * spike,
      });
    }
  }
  return out;
}

export function nearest(words, x, y, lo = 0, hi = words.length - 1) {
  let best = -1, bd = Infinity;
  for (let i = lo; i <= hi; i++) {
    const w = words[i];
    const dx = Math.max(0, Math.abs(x - (w.x + w.w / 2)) - w.w / 2), dy = Math.max(0, Math.abs(y - (w.y + w.h / 2)) - w.h / 2);
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

// Word- and line-level accuracy of three mappings (ignoring the first 150 ms after each saccade).
// The viewport (13 lines) scrolls with the reader, like the reader page's auto-scroll.
// With `metrics`, the tracker output is also fed to the real SessionRecorder so we can compare the
// measured re-reading rate / struggle with the simulated reader's true behaviour.
// `squeeze` compresses the vertical mapping around the middle of the screen (seen in real logs);
// `startOffset` simulates the reader's "look at the first word to begin" step.
export function benchmark({ seed = 7, n = 400, noise = 55, wander = 0, bias = { x: 0, y: 0 }, tracker = {}, smoother = {}, sigScale = 2.4, sigYMul = 2.5, only = false, calibrated = false, metrics = false, recorder = {}, reader = {}, print = {}, anchor = false, squeeze = 1, startOffset = false, checkFresh = false } = {}) {
  const r = rng(seed);
  const words = layout(n, r, print);
  const samples = simulate(words, r, { noise, wander, bias, ...reader, startFix: startOffset ? 1000 : 0 });
  const lineOf = (i) => words[i].y;
  const lineNo = []; // line number of each word (for stray-jump counting)
  words.forEach((w, i) => lineNo.push(i && w.y > words[i - 1].y + 1 ? lineNo[i - 1] + 1 : i ? lineNo[i - 1] : 0));
  const paraOf = []; // paragraph index of each word (a clearly larger line gap starts a paragraph)
  words.forEach((w, i) => paraOf.push(i && w.y - words[i - 1].y > 1.3 * (w.h / 0.62) ? paraOf[i - 1] + 1 : i ? paraOf[i - 1] : 0));
  const sm = new GazeSmoother(smoother);
  const err = Math.hypot(noise, wander) || noise; // per-axis error the calibration step would measure
  const tr = new WordTracker({ sigmaX: err * sigScale, sigmaY: err * sigScale, yTrust: sigYMul, ...tracker });
  const tokens = words.map((w) => 'x'.repeat(Math.max(2, Math.round(w.w / 12))));
  const events = [];
  const rec = metrics ? new SessionRecorder(tokens, { onEvent: (e) => events.push(e), ...recorder }) : null;
  tr.setLayout(words);
  if (anchor) tr.anchor(0); // reading starts at the first word
  // Calibration validation measures the bias (with some error) and the tracker subtracts it.
  if (calibrated) tr.offset = { x: -bias.x + gauss(r) * 8, y: -bias.y + gauss(r) * 8 };
  const acc = { raw: [0, 0, 0], smooth: [0, 0, 0], tracker: [0, 0, 0] };
  let jumpT = -1e9, relock = [], locked = true, okRun = 0, afterJ = [0, 0, 0], pRelock = [], pLocked = true, pRun = 0;
  let n2 = 0, last = 0, warmWord = 0, prevIdx = -1, stray = 0, longN = 0, ahead = 0;
  const warm = [];
  for (const s of samples) {
    const top = Math.floor((words[s.word].y - 100) / 300) * 300 + 100 - 150; // page scrolls in 300px steps
    const gy = top + 310 + squeeze * (s.gy - top - 310);
    const f = sm.push(s.gx, gy, s.t);
    if (s.warm) { if (s.since > 300) warm.push(f); warmWord = s.word; last = s.t; continue; }
    if (warm.length) { // the start fixation / accuracy check is a known look: correct there, then continue anchored on it
      const w0 = words[warmWord];
      tr.observe(warm.reduce((a, p) => a + p.x, 0) / warm.length, warm.reduce((a, p) => a + p.y, 0) / warm.length - top, w0.x + w0.w / 2, w0.y + w0.h / 2 - top, 3, checkFresh);
      tr.anchor(warmWord); warm.length = 0;
    }
    const [lo, hi] = tr.range(top, top + 620);
    const res = tr.update(f.x, f.y, s.t - last || 33, lo, hi, top); // first sample: one frame, like the reader
    last = s.t;
    rec?.sample(s.t, res.onText ? res.index : -1, res.onText ? 'on' : 'off');
    // stray jump: the pointer hops 2+ lines and lands 2+ lines away from where the eyes are ("flies around")
    if (res.index >= 0 && prevIdx >= 0 && Math.abs(lineNo[res.index] - lineNo[prevIdx]) >= 2 && Math.abs(lineNo[res.index] - lineNo[s.word]) >= 2) stray++;
    prevIdx = res.index;
    if (s.jumped) { jumpT = s.t; locked = false; okRun = -1; pLocked = false; pRun = -1; }
    // re-locked = the pointer reached the right line (paragraph) and stayed there 150 ms (time-based, so fair at any frame rate)
    const lineOk = res.index >= 0 && lineOf(res.index) === lineOf(s.word);
    if (!locked) { okRun = !lineOk ? -1 : okRun < 0 ? s.t : okRun; if (okRun >= 0 && s.t - okRun >= 150) { locked = true; relock.push(okRun - jumpT); } else if (s.t - jumpT > 5000) { locked = true; relock.push(5000); } }
    const paraOk = res.index >= 0 && paraOf[res.index] === paraOf[s.word];
    if (!pLocked) { pRun = !paraOk ? -1 : pRun < 0 ? s.t : pRun; if (pRun >= 0 && s.t - pRun >= 150) { pLocked = true; pRelock.push(pRun - jumpT); } else if (s.t - jumpT > 5000) { pLocked = true; pRelock.push(5000); } }
    if (s.t - jumpT < 3000) { afterJ[0]++; if (lineOk) afterJ[1]++; if (paraOk) afterJ[2]++; }
    if (s.since < 150) continue;
    // long look (> 0.6 s on one word): the pointer should wait there, not run on ahead
    if (s.since > 600) { longN++; if (res.index >= s.word + 2) ahead++; }
    n2++;
    const pairs = only ? [['tracker', res.index]] : [['raw', nearest(words, s.gx, s.gy, lo, hi)], ['smooth', nearest(words, f.x, f.y, lo, hi)], ['tracker', res.index]];
    for (const [k, idx] of pairs) {
      if (idx === s.word) acc[k][0]++;
      if (idx >= 0 && lineOf(idx) === lineOf(s.word)) acc[k][1]++;
      if (idx >= 0 && paraOf[idx] === paraOf[s.word]) acc[k][2]++;
    }
  }
  const pct = (v) => Math.round((v / n2) * 1000) / 10;
  const out = Object.fromEntries(Object.entries(acc).map(([k, [w, l, p]]) => [k, { word: pct(w), line: pct(l), para: pct(p) }]));
  out.strayPerMin = Math.round((stray / (last / 60000)) * 10) / 10;
  if (longN) out.aheadOnLongLooks = Math.round((ahead / longN) * 1000) / 10; // % of long-look time the pointer is 2+ words ahead
  if (samples.checks) out.checksPerMin = Math.round((samples.checks / (last / 60000)) * 10) / 10;
  if (relock.length) out.jumps ={ count: relock.length, relockMs: Math.round(relock.reduce((a, b) => a + b, 0) / relock.length), lineAfter3s: Math.round((afterJ[1] / afterJ[0]) * 1000) / 10,
    paraRelockMs: Math.round(pRelock.reduce((a, b) => a + b, 0) / pRelock.length), paraAfter3s: Math.round((afterJ[2] / afterJ[0]) * 1000) / 10 };
  if (rec) {
    const seq = samples.seq;
    const trueReg = seq.slice(1).filter((w, i) => w < seq[i]).length / (seq.length - 1);
    const sum = rec.summary();
    const total = Object.values(sum.states).reduce((a, b) => a + b, 0) || 1;
    out.metrics = {
      trueRegression: Math.round(trueReg * 100), measuredRegression: Math.round(sum.metrics.regressionRate * 100),
      strugglingPct: Math.round(((sum.states.struggling + sum.states.overloaded) / total) * 100), struggle: sum.metrics.struggle,
      helpPrompts: events.filter((e) => e.type === 'difficult_word' || e.type === 'reread').length, minutes: Math.round((last / 60000) * 10) / 10,
      wordPrompts: events.filter((e) => e.type === 'difficult_word').length,
      // word help that landed on (or next to) a word the simulated reader really stalled on
      wordHits: events.filter((e) => e.type === 'difficult_word' && [e.word - 1, e.word, e.word + 1].some((w) => samples.stalls?.has(w))).length,
      stalls: samples.stalls?.size || 0,
    };
  }
  return out;
}

if (process.argv[1]?.endsWith('sim.mjs')) {
  const GAZE = { sigYMul: 4, startOffset: true, tracker: GAZE_TRACKER };
  // REAL9: the camera of the latest logged session (~9 fps, ~50 px jitter, ~60 px slowly changing error), eye-tracking line height 2.6
  const REAL9 = { noise: 50, wander: 60, bias: { x: 10, y: 20 }, print: { pitch: 68, para: 44 } };
  for (const cfg of [
    { label: 'idealised white noise 55px                    ', noise: 55 },
    { label: 'real-webcam-like, good calibration (~90px)    ', noise: 30, wander: 65 },
    { label: 'like the logged real sessions (offset + drift)', noise: 25, wander: 50, bias: { x: 10, y: 55 }, reader: { drift: 60 }, squeeze: 0.85 },
    { label: 'good calib + jumps between paragraphs        ', noise: 20, wander: 35, bias: { x: -20, y: 10 }, reader: { drift: 30, jumpEvery: 50 }, print: { para: 44 } },
    { label: 'fast drift (120px/min), no accuracy checks   ', noise: 25, wander: 50, bias: { x: 10, y: 55 }, reader: { drift: 120 }, squeeze: 0.85, print: { para: 50 } },
    { label: 'fast drift + paragraph accuracy checks (30 s)', noise: 25, wander: 50, bias: { x: 10, y: 55 }, reader: { drift: 120, checkEvery: 30000 }, squeeze: 0.85, print: { para: 50 } },
    { label: 'real 9 fps camera, reading                   ', ...REAL9, reader: { hz: 9, drift: 30, checkEvery: 30000 } },
    { label: 'real 9 fps camera + jumps between paragraphs ', ...REAL9, reader: { hz: 9, drift: 30, checkEvery: 30000, jumpEvery: 40, jumpRange: [1.5, 8], jumpToPara: true } },
  ]) {
    const avg = (o, f) => { const r = [1, 2, 3, 4].map((seed) => benchmark({ ...cfg, seed, n: 300, ...o })); return (r.reduce((s, x) => s + x.tracker[f], 0) / r.length).toFixed(1).padStart(5); };
    const raw = [1, 2, 3, 4].map((seed) => benchmark({ ...cfg, seed, n: 300 }).raw);
    const rawAvg = (f) => (raw.reduce((s, x) => s + x[f], 0) / raw.length).toFixed(1).padStart(5);
    const jr = cfg.reader?.jumpEvery ? [1, 2, 3, 4].map((seed) => benchmark({ ...cfg, seed, n: 300, ...GAZE }).jumps) : null;
    console.log(`${cfg.label} word: raw ${rawAvg('word')}%  basic ${avg({}, 'word')}%  reading-mode ${avg(GAZE, 'word')}%   ` +
      `line: raw ${rawAvg('line')}%  basic ${avg({}, 'line')}%  reading-mode ${avg(GAZE, 'line')}%` +
      (jr ? `   | after a jump: line in ${Math.round(jr.reduce((a, j) => a + j.relockMs, 0) / jr.length)} ms, paragraph in ${Math.round(jr.reduce((a, j) => a + j.paraRelockMs, 0) / jr.length)} ms` : ''));
  }
  // Does the behaviour analysis stay honest on realistic noise? (true vs measured, false alarms)
  const m = (reader, n) => { const a = {}; for (const seed of [1, 2, 3]) { const x = benchmark({ seed, noise: 40, wander: 100, metrics: true, n, reader }).metrics; for (const k in x) a[k] = (a[k] || 0) + x[k]; } return a; };
  const normal = m({}, 300), strug = m({ regress: 0.25, slow: 1.7 }, 200), stall = m({ stall: 0.3 }, 300);
  console.log(`
behaviour on ~135px webcam noise: normal reader labelled struggling ${Math.round(normal.strugglingPct / 3)}% of the time, ` +
    `help prompts ${(normal.helpPrompts / normal.minutes).toFixed(1)}/min; struggling reader detected ${Math.round(strug.strugglingPct / 3)}% of the time; ` +
    `word-help on genuinely hard words ${Math.round((stall.wordHits / Math.max(1, stall.wordPrompts)) * 100)}% of the time`);
}
