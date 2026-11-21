// Read-aloud alignment: recognised speech -> exact word in the passage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { alignSpoken, similarity, readingScore, CLEAR, indexText, locate, follow, restarts, voiceStruggle, fluency } from '../public/js/speech.js';
import { cleanWord } from '../public/js/gaze/engine.js';

const text = 'Every green leaf is a tiny kitchen. Inside it, plants make their own food using sunlight, water and air.'.split(' ').map(cleanWord);
const say = (from, s) => alignSpoken(text, from, s.split(' '));

test('reading aloud word by word reaches the exact word', () => {
  const r = say(0, 'every green leaf is a tiny');
  assert.equal(r.pos, 6);
  assert.deepEqual(r.matches.map((m) => m.i), [0, 1, 2, 3, 4, 5]);
  assert.ok(r.matches.every((m) => m.score === 1));
});

test('skipped words are passed over, extra heard words are ignored, and the position never goes back', () => {
  const r = say(0, 'every um leaf is a tiny kitchen');
  assert.deepEqual(r.matches.map((m) => m.i), [0, 2, 3, 4, 5, 6]); // "green" skipped, "um" ignored
  assert.equal(say(7, 'every green').pos, 7, 'repeating earlier words does not move back');
  assert.equal(say(10, 'food').pos, 10, 'one repeated word that also appears 3 words ahead does not jump there');
  assert.equal(say(10, 'food using').pos, 15, '...but a real skip followed by the next word does');
});

test('mispronounced words match as unclear; recogniser splits are joined', () => {
  const r = say(9, 'plans make their own');
  assert.equal(r.matches[0].i, 9);
  assert.ok(r.matches[0].score < CLEAR && r.matches[0].score >= 0.6, `plans ~ plants ${r.matches[0].score}`);
  const s = say(15, 'sun light water');
  assert.deepEqual(s.matches.map((m) => m.i), [15, 16]);
  assert.ok(similarity('sunlight', 'sunlight') === 1 && s.matches[0].score === 1);
});

test('the reader can start, jump or go back anywhere: the pointer moves to where they read', () => {
  const doc = ('Every green leaf is a tiny kitchen. Inside it, plants make their own food using sunlight, water and air. ' +
    'The roots of a plant take in water from the soil. Tiny holes on the underside of each leaf let in carbon dioxide. ' +
    'Using that energy, the plant joins water and carbon dioxide together to make a simple sugar called glucose.').split(' ').map(cleanWord);
  const at = indexText(doc), at2 = (w) => doc.indexOf(w);
  const start = follow(doc, at, 0, 'using that energy the plant'.split(' '));
  assert.ok(start.jumped, 'moved to where the reading started');
  assert.equal(start.from, doc.lastIndexOf('using'), 'paragraph 3 ("Using that energy"), not "using sunlight" in paragraph 1');
  const back = follow(doc, at, 40, 'plants make their own food'.split(' '));
  assert.ok(back.jumped && back.from === at2('plants'), `went back to ${back.from}`);
  assert.equal(follow(doc, at, 40, 'green leaf'.split(' ')).matches.length, 0, 'two words are not enough to move');
  const on = follow(doc, at, 0, 'every green leaf is'.split(' '));
  assert.ok(!on.jumped && on.pos === 4, 'reading on from the pointer stays local');
  const rep = locate(doc, at, 'water and carbon dioxide'.split(' '), 0);
  assert.ok(rep && rep.from > 40, `only one place has this phrase: ${rep?.from}`);
});

test('reading score: words correct per minute and accuracy', () => {
  assert.deepEqual(readingScore('cccccucs..', 0.1), { correct: 6, unclear: 1, skipped: 1, accuracy: 75, wcpm: 60 });
});

test('repetitions and false starts are recognised ("the the", "pl... plants")', () => {
  const rep = say(9, 'plants make make their');
  assert.deepEqual(rep.matches.map((m) => m.i), [9, 10, 11]);
  assert.deepEqual(restarts(text, rep.extras), [10], 'repeated "make"');
  const fs = say(9, 'pl plants make');
  assert.deepEqual(fs.matches.map((m) => m.i), [9, 10]);
  assert.deepEqual(restarts(text, fs.extras), [9], 'false start on "plants"');
});

test('read-aloud struggle score and grade fluency targets', () => {
  assert.equal(voiceStruggle({ read: 100, unclear: 0, skipped: 0, hesitations: 0, repeats: 0 }), 0);
  assert.equal(voiceStruggle({ read: 100, unclear: 15, skipped: 10, hesitations: 5, repeats: 5 }), 100);
  assert.equal(voiceStruggle({ read: 100, unclear: 3, skipped: 0, hesitations: 1, repeats: 0 }), 12);
  assert.deepEqual(fluency(120, 8), { grade: 8, target: 151, level: 'below' });
  assert.equal(fluency(145, 8).level, 'on track');
  assert.equal(fluency(160, 12).target, 151, 'later grades use the grade-8 target');
  assert.equal(fluency(100, null), null);
});
