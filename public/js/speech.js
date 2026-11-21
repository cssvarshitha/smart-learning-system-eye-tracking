// Read-aloud tracking: what speech recognition heard -> the exact word reached in the passage.
// Pure functions (no DOM) so the browser and the Node tests run the same code.
//
// Each heard word is matched to one of the next few words of the text (words in between count as
// skipped); heard words that match nothing (recognition noise, repeated words) are ignored, so the
// position never jumps backwards or far ahead. A close but imperfect match (mispronounced or misheard)
// is marked "unclear".
import { cleanWord } from './gaze/engine.js';

export function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

export const CLEAR = 0.85; // similarity of a cleanly read word (below: "unclear", down to MIN)
const MIN = 0.6, LOOK = 6, FAR = 0.04; // matches must be this similar; how far ahead to look; penalty per skipped word

// expected: cleaned words of the text; from: index of the next word to read; heard: raw recognised words.
// Returns { pos, matches: [{ i, score }] } - pos is the index after the last matched word.
export function alignSpoken(expected, from, heard) {
  const said = heard.map(cleanWord).filter(Boolean), matches = [], extras = []; // extras: heard words that matched nothing
  let pos = from;
  for (let k = 0; k < said.length && pos < expected.length; k++) {
    let best = null;
    for (let j = pos; j < Math.min(expected.length, pos + LOOK); j++) {
      const one = similarity(said[k], expected[j]);
      // recognisers sometimes split or join words ("photo synthesis" / "a lot" -> "alot")
      // (a join only if it beats the second word alone - "pl plants" is a false start, not a split)
      const two = k + 1 < said.length && similarity(said[k] + said[k + 1], expected[j]) > similarity(said[k + 1], expected[j]) ? similarity(said[k] + said[k + 1], expected[j]) : 0;
      const joined = j + 1 < expected.length ? similarity(said[k], expected[j] + expected[j + 1]) : 0;
      for (const [score, use, words] of [[one, 1, 1], [two, 2, 1], [joined, 1, 2]]) {
        const v = score - FAR * (j - pos);
        if (score >= MIN && (!best || v > best.v)) best = { j, score, use, words, v };
      }
    }
    if (!best) { extras.push({ w: said[k], at: pos }); continue; }
    // skipping 2+ words on one heard word could be a repeated earlier word that also appears just
    // ahead: only accept it when the next heard word continues from there
    if (best.j - pos >= 2) {
      const next = said[k + best.use], after = expected[best.j + best.words];
      if (!next || !after || similarity(next, after) < MIN) { extras.push({ w: said[k], at: pos }); continue; }
    }
    for (let w = 0; w < best.words; w++) matches.push({ i: best.j + w, score: best.score });
    pos = best.j + best.words;
    k += best.use - 1;
  }
  return { pos, matches, extras };
}

// Repetitions and false starts among the extra heard words: saying one of the last two words again
// ("the the plant") or the start of the coming word ("pl... plant"). Returns the word indices involved.
export function restarts(expected, extras) {
  const out = [];
  for (const { w, at } of extras) {
    if ([at - 1, at - 2].some((i) => i >= 0 && similarity(w, expected[i]) >= CLEAR)) out.push(at - 1);
    else if (w.length >= 2 && expected[at] && expected[at] !== w && expected[at].startsWith(w)) out.push(at);
  }
  return out;
}

// Read-aloud struggle score (0-100) from what was said - the eye-tracking rules do not apply to speech.
// Rates are per word read; each part is capped: unclear 15%, skipped 10%, hesitations and
// repetitions 5 per 100 words count as "a lot".
export function voiceStruggle({ read, unclear, skipped, hesitations, repeats }) {
  if (!read) return 0;
  const part = (x, cap) => Math.min(1, x / cap);
  return Math.round(35 * part(unclear / read, 0.15) + 20 * part(skipped / read, 0.1) + 25 * part((hesitations / read) * 100, 5) + 20 * part((repeats / read) * 100, 5));
}

// End-of-year median words correct per minute by grade (Hasbrouck & Tindal 2017 for grades 1-6,
// 2006 for 7-8; later grades use the grade-8 value). Within 10 WCPM of the median = on track.
export const FLUENCY = { 1: 60, 2: 100, 3: 112, 4: 133, 5: 146, 6: 146, 7: 150, 8: 151 };
export function fluency(wcpm, grade) {
  const target = grade ? FLUENCY[Math.min(8, grade)] : null;
  if (!target) return null;
  return { grade, target, level: wcpm < target - 10 ? 'below' : wcpm > target + 10 ? 'above' : 'on track' };
}

// Index of the text: word -> positions (to find where in the text a heard phrase was read).
export function indexText(expected) {
  const at = new Map();
  expected.forEach((w, i) => { if (w) (at.get(w) || at.set(w, []).get(w)).push(i); });
  return at;
}

// The student may start, jump or go back anywhere: find where in the whole text a heard phrase was read.
// Candidate places come from the rarest heard words; a place needs >= 3 matched words covering most of
// the phrase. Equally good places (a repeated phrase): the one nearest to `near`, where the reader was.
export function locate(expected, at, heard, near = 0) {
  const said = heard.map(cleanWord).filter(Boolean);
  if (said.length < 3) return null;
  const anchors = said.map((w, k) => ({ k, list: at.get(w) || [] })).filter((a) => a.list.length).sort((a, b) => a.list.length - b.list.length).slice(0, 2);
  let best = null;
  for (const { k, list } of anchors) {
    for (const j of list) {
      const r = alignSpoken(expected, Math.max(0, j - k - 2), said);
      if (r.matches.length < 3 || r.matches.length < 0.6 * said.length) continue;
      const score = r.matches.reduce((s, m) => s + m.score, 0), dist = Math.abs(r.matches[0].i - near);
      if (!best || score > best.score + 1e-9 || (score > best.score - 1e-9 && dist < best.dist)) best = { ...r, score, dist };
    }
  }
  return best && { pos: best.pos, matches: best.matches, extras: best.extras, from: best.matches[0].i };
}

// Follow the reader: continue from `pos` when the heard words fit there, otherwise move to wherever in
// the text they were read (clearly better match needed). `from` = where the graded stretch starts.
export function follow(expected, at, pos, heard) {
  const local = { ...alignSpoken(expected, pos, heard), from: pos, jumped: false };
  const n = heard.map(cleanWord).filter(Boolean).length;
  if (n < 3 || local.matches.length >= 0.8 * n) return local;
  const g = locate(expected, at, heard, pos);
  return g && g.matches.length > local.matches.length + 1 ? { ...g, jumped: true } : local;
}

// Per-word results of a read-aloud session: c = read clearly, u = unclear, s = skipped, . = not reached.
export function readingScore(status, minutes) {
  const n = (ch) => [...status].filter((x) => x === ch).length;
  const correct = n('c'), unclear = n('u'), skipped = n('s'), attempted = correct + unclear + skipped;
  return { correct, unclear, skipped, accuracy: attempted ? Math.round((correct / attempted) * 100) : 0, wcpm: minutes > 0.05 ? Math.round(correct / minutes) : 0 };
}
