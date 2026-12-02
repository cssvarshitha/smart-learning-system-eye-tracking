import test from 'node:test';
import assert from 'node:assert/strict';
import { OneEuro, WordTracker, GAZE_TRACKER, calibrationStats, tokenize, cleanWord } from '../public/js/gaze/engine.js';
import { SessionRecorder } from '../public/js/gaze/metrics.js';
import { benchmark } from './sim.mjs';

test('One-Euro filter reduces jitter on a still target', () => {
  const f = new OneEuro();
  let rawVar = 0, outVar = 0;
  for (let i = 0; i < 300; i++) {
    const noise = Math.sin(i * 12.9898) * 40;
    const y = f.filter(500 + noise, i / 30);
    if (i > 30) { rawVar += noise ** 2; outVar += (y - 500) ** 2; }
  }
  assert.ok(outVar < rawVar * 0.6, `filtered variance ${outVar} should be well below raw ${rawVar}`);
});

test('word tracker beats naive nearest-word mapping under webcam noise', () => {
  for (const seed of [1, 2]) {
    const r = benchmark({ seed, noise: 55 });
    assert.ok(r.tracker.word > r.raw.word + 35, `word accuracy ${JSON.stringify(r)}`);
    assert.ok(r.tracker.line > 90, `line accuracy ${r.tracker.line}`);
  }
});

test('calibration offset recovers accuracy lost to bias', () => {
  const mean = (calibrated) => [1, 2, 3, 4, 5].reduce((s, seed) => s + benchmark({ seed, noise: 55, bias: { x: 0, y: 30 }, calibrated, only: true }).tracker.word, 0) / 5;
  assert.ok(mean(true) > mean(false) + 10);
});

test('tracker reports off-text when gaze leaves the text', () => {
  const t = new WordTracker({ sigmaX: 40, sigmaY: 40 });
  t.setLayout([{ x: 0, y: 0, w: 50, h: 20 }, { x: 60, y: 0, w: 50, h: 20 }]);
  assert.equal(t.update(20, 10, 33).onText, true);
  assert.equal(t.update(2000, 2000, 33).onText, false);
});

test('tracker range() finds visible words and recenter() snaps to a word', () => {
  const t = new WordTracker();
  const words = Array.from({ length: 30 }, (_, i) => ({ x: (i % 10) * 60, y: Math.floor(i / 10) * 50, w: 50, h: 30 }));
  t.setLayout(words);
  assert.deepEqual(t.range(45, 85), [10, 19]);
  t.recenter(15, 0, 0);
  assert.equal(t.idx, 15);
  assert.equal(t.offset.x, 15 % 10 * 60 + 25);
});

test('calibrationStats measures error, bias and tracker sigma', () => {
  const s = calibrationStats([{ tx: 100, ty: 100, px: 130, py: 110 }, { tx: 500, ty: 300, px: 530, py: 310 }], 800);
  assert.equal(s.error, 32);
  assert.deepEqual(s.bias, { x: 30, y: 10 });
  assert.ok(s.accuracy > 90);
});

test('tokenize keeps paragraphs and cleanWord strips punctuation', () => {
  assert.deepEqual(tokenize('Hello  world.\n\nNew para'), [['Hello', 'world.'], ['New', 'para']]);
  assert.equal(cleanWord('"Photosynthesis,"'), 'photosynthesis');
});

test('session recorder computes metrics, regressions and difficult words', () => {
  const tokens = 'The mitochondria is the powerhouse of the eukaryotic cell and it produces energy'.split(' ');
  const events = [];
  const rec = new SessionRecorder(tokens, { onEvent: (e) => events.push(e) });
  let t = 0;
  const look = (i, ms) => { for (let s = 0; s < ms; s += 33) rec.sample((t += 33), i, 'on'); };
  for (let i = 0; i < tokens.length; i++) look(i, i === 7 ? 1800 : 250); // long dwell on "eukaryotic"
  look(3, 250); look(4, 250);                                          // a regression
  for (let s = 0; s < 6000; s += 33) rec.sample((t += 33), -1, 'away');   // looked away
  const sum = rec.summary();
  assert.equal(sum.metrics.wordsRead, tokens.length);
  assert.equal(sum.metrics.regressions, 1);
  assert.ok(sum.difficult.some((d) => d.word === 'eukaryotic'));
  assert.ok(events.some((e) => e.type === 'difficult_word' && e.text === 'eukaryotic'));
  assert.ok(events.some((e) => e.type === 'focus_lost'));
  assert.ok(sum.metrics.focus < 60 && sum.metrics.focus > 30, `focus ${sum.metrics.focus}`);
  assert.ok(sum.states.zoning_out > 0);
  assert.equal(sum.detail.tokens.length, tokens.length);
});

test('repeated regressions raise a re-read (struggle) event', () => {
  const tokens = Array.from({ length: 40 }, (_, i) => 'word' + i);
  const events = [];
  const rec = new SessionRecorder(tokens, { onEvent: (e) => events.push(e) });
  let t = 0;
  const look = (i) => { for (let s = 0; s < 300; s += 33) rec.sample((t += 33), i, 'on'); };
  for (const i of [5, 6, 7, 5, 6, 5, 6, 7, 5, 6, 4, 5]) look(i); // stuck on one sentence
  assert.ok(events.some((e) => e.type === 'reread'));
});

test('ordinary reading with occasional regressions is not flagged as struggling', () => {
  const tokens = Array.from({ length: 300 }, (_, i) => 'word' + i);
  const events = [];
  const rec = new SessionRecorder(tokens, { onEvent: (e) => events.push(e) });
  let t = 0, i = 0;
  const look = (w) => { for (let s = 0; s < 260; s += 33) rec.sample((t += 33), w, 'on'); };
  for (let step = 0; i < 280; step++) { look(i); i += step % 10 === 9 ? -1 : 1; } // ~10% one-word regressions
  const sum = rec.summary();
  assert.ok(sum.states.struggling < 0.1 * sum.durationS, `struggling ${sum.states.struggling}s of ${sum.durationS}s`);
  assert.equal(events.filter((e) => e.type === 'reread').length, 0);
});

test('help prompts on webcam-like noise stay rare for a normal reader', () => {
  let prompts = 0, minutes = 0;
  for (const seed of [1, 2]) { const m = benchmark({ seed, noise: 40, wander: 100, metrics: true, n: 250 }).metrics; prompts += m.helpPrompts; minutes += m.minutes; }
  assert.ok(prompts / minutes <= 1.5, `${(prompts / minutes).toFixed(1)} prompts per minute`);
});

test('reading-mode tracker stays on the right line under real-webcam drift (start word + line correction)', () => {
  const real = { noise: 25, wander: 50, bias: { x: 10, y: 55 }, reader: { drift: 60 }, squeeze: 0.85, n: 250, only: true };
  const GAZE = { sigYMul: 4, startOffset: true, tracker: { adapt: true, adaptRate: 0.4, adaptRateX: 0.3, sweep: 0.15, pMove: 0.15 } };
  let oldLine = 0, newLine = 0;
  for (const seed of [1, 2]) { oldLine += benchmark({ seed, ...real }).tracker.line / 2; newLine += benchmark({ seed, ...real, ...GAZE }).tracker.line / 2; }
  assert.ok(newLine > 80 && newLine > oldLine + 25, `line accuracy old ${oldLine.toFixed(1)}% -> new ${newLine.toFixed(1)}%`);
});

test('jump detection re-locks the pointer quickly when the reader moves to another paragraph', () => {
  const today = { noise: 20, wander: 35, bias: { x: -20, y: 10 }, reader: { drift: 30, jumpEvery: 50 }, print: { para: 44 }, n: 300, startOffset: true, only: true, sigYMul: 4 };
  const T = { adapt: true, adaptRate: 0.4, adaptRateX: 0.3, adaptGate: 2.5, sweep: 0.15, pMove: 0.15 };
  let off = 0, on = 0;
  for (const seed of [1, 2]) {
    off += benchmark({ seed, ...today, tracker: T }).jumps.relockMs / 2;
    on += benchmark({ seed, ...today, tracker: { ...T, jump: true } }).jumps.relockMs / 2;
  }
  assert.ok(on < off * 0.75, `re-lock after a jump: ${Math.round(off)} ms without jump detection, ${Math.round(on)} ms with`);
});

test('automatic accuracy checks at paragraph starts keep the right line under strong drift', () => {
  const strong = { noise: 25, wander: 50, bias: { x: 10, y: 55 }, squeeze: 0.85, print: { para: 50 }, n: 500, only: true, startOffset: true, sigYMul: 4,
    tracker: { adapt: true, adaptRate: 0.4, adaptRateX: 0.3, adaptGate: 2.5, sweep: 0.15, pMove: 0.15, jump: true } };
  let off = 0, on = 0;
  for (const seed of [1, 2, 3]) {
    off += benchmark({ seed, ...strong, reader: { drift: 120 } }).tracker.line / 3;
    on += benchmark({ seed, ...strong, reader: { drift: 120, checkEvery: 30000 } }).tracker.line / 3;
  }
  assert.ok(on > off + 8, `line accuracy without checks ${off.toFixed(1)}%, with checks ${on.toFixed(1)}%`);
});

test('wider line spacing (eye-tracking default 2.6) keeps the right paragraph and line when the reader jumps between paragraphs', () => {
  const jumps = { noise: 25, wander: 50, bias: { x: 10, y: 55 }, squeeze: 0.85, reader: { drift: 60, jumpEvery: 40, jumpRange: [1.5, 6], jumpToPara: true }, n: 400, only: true, startOffset: true, sigYMul: 4,
    tracker: { adapt: true, adaptRate: 0.4, adaptRateX: 0.3, adaptGate: 2.5, sweep: 0.15, pMove: 0.15, jump: true } };
  const avg = (pitch, k) => [1, 2, 3, 4].reduce((s, seed) => s + benchmark({ seed, ...jumps, print: { pitch, para: 44 } }).tracker[k] / 4, 0);
  const narrow = { para: avg(55, 'para'), line: avg(55, 'line') }, wide = { para: avg(68, 'para'), line: avg(68, 'line') };
  assert.ok(wide.line > narrow.line + 5 && wide.para > narrow.para + 2, `line ${narrow.line.toFixed(1)}% -> ${wide.line.toFixed(1)}%, paragraph ${narrow.para.toFixed(1)}% -> ${wide.para.toFixed(1)}%`);
});

test('learning height scale from read lines (adaptScale) helps when the webcam compresses heights', () => {
  const squeezed = { noise: 30, wander: 55, bias: { x: 10, y: 40 }, squeeze: 0.7, reader: { drift: 40, checkEvery: 30000, jumpEvery: 40, jumpRange: [1.5, 6], jumpToPara: true },
    print: { pitch: 68, para: 44 }, n: 400, only: true, startOffset: true, sigYMul: 4 };
  const T = { adapt: true, adaptRate: 0.4, adaptRateX: 0.3, adaptGate: 2.5, sweep: 0.15, pMove: 0.15, jump: true };
  const avg = (t) => [1, 2, 3, 4].reduce((s, seed) => s + benchmark({ seed, ...squeezed, tracker: { ...T, ...t } }).tracker.line / 4, 0);
  const off = avg({}), on = avg({ adaptScale: true });
  assert.ok(on > off + 2, `correct line ${off.toFixed(1)}% -> ${on.toFixed(1)}%`);
});

// The camera of the latest real session: ~9 fps, ~50 px jitter, ~60 px slowly changing error; eye-tracking line height 2.6.
const REAL9 = { noise: 50, wander: 60, bias: { x: 10, y: 20 }, print: { pitch: 68, para: 44 }, n: 400, only: true, startOffset: true, tracker: GAZE_TRACKER };
const avgOf = (runs, f) => runs.reduce((s, r) => s + f(r), 0) / runs.length;

// Measured before the frame-rate fix (unweighted evidence): see the numbers in each test.
test('at 9 fps the pointer re-locks after a jump to another paragraph without hopping around', () => {
  // before: 68.8% correct line, 2.6 stray hops/min
  const runs = [1, 2, 3, 4, 5, 6, 7, 8].map((seed) => benchmark({ seed, ...REAL9, reader: { hz: 9, drift: 30, checkEvery: 30000, jumpEvery: 40, jumpRange: [1.5, 8], jumpToPara: true } }));
  const line = avgOf(runs, (r) => r.tracker.line), stray = avgOf(runs, (r) => r.strayPerMin);
  assert.ok(line > 71, `correct line ${line.toFixed(1)}%`);
  assert.ok(stray < 2.3, `${stray.toFixed(1)} stray hops (2+ lines, away from the eyes) per minute`);
});

test('at 9 fps the pointer waits on a word the reader stops on about as well as at 30 fps', () => {
  // before: 2+ words ahead during 35.7% of long looks at 9 fps (15.8% at 30 fps), 59% correct line
  const at = (hz) => [1, 2, 3, 4].map((seed) => benchmark({ seed, ...REAL9, n: 300, reader: { hz, drift: 30, stall: 0.6, checkEvery: 30000 } }));
  const slow = at(9), fast = at(30), ahead = (rs) => avgOf(rs, (r) => r.aheadOnLongLooks), line = avgOf(slow, (r) => r.tracker.line);
  assert.ok(ahead(slow) < ahead(fast) + 8, `pointer 2+ words ahead during ${ahead(slow).toFixed(1)}% of long looks at 9 fps, ${ahead(fast).toFixed(1)}% at 30 fps`);
  assert.ok(line > 70, `correct line ${line.toFixed(1)}% at 9 fps`);
});

test('ordinary reading at 9 fps keeps the right line (frame rate does not matter)', () => {
  // before: 84.9% at 9 fps, 88.8% at 30 fps
  const at = (hz) => avgOf([1, 2, 3, 4].map((seed) => benchmark({ seed, ...REAL9, reader: { hz, drift: 30, checkEvery: 30000 } })), (r) => r.tracker.line);
  const slow = at(9), fast = at(30);
  assert.ok(slow > 88 && fast > 88, `correct line ${slow.toFixed(1)}% at 9 fps, ${fast.toFixed(1)}% at 30 fps`);
});

test("the student's own struggle threshold decides when a long look is struggling (always recorded)", () => {
  const tokens = 'Plants use sunlight water and carbon dioxide to make glucose and oxygen for energy'.split(' ');
  const run = (stuckMs, dwellOn) => {
    const events = [], rec = new SessionRecorder(tokens, { onEvent: (e) => events.push(e), stuckMs });
    let t = 0;
    const look = (i, ms) => { for (let s = 0; s < ms; s += 33) rec.sample((t += 33), i, 'on'); };
    for (let i = 0; i < tokens.length; i++) look(i, dwellOn.includes(i) ? 2600 : 250);
    return { words: events.filter((e) => e.type === 'difficult_word').map((e) => e.text), struggling: events.some((e) => e.type === 'state' && e.state === 'struggling') };
  };
  const strict = run(2000, [2, 5, 9]);
  assert.deepEqual(strict.words, ['sunlight', 'carbon', 'glucose'], 'every word past 2 s, even close together');
  assert.ok(strict.struggling, 'state turns struggling');
  assert.deepEqual(run(3000, [2, 5, 9]).words, [], 'nothing below a 3 s threshold');
});
