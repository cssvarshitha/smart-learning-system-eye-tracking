// Reading analytics, readability scoring and rule-based recommendations.
import { all } from './db.js';

const DAY = 86400000;
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r1 = (x) => Math.round(x * 10) / 10;

export function syllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (w.length <= 3) return w ? 1 : 0;
  const groups = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

// Flesch reading ease (0-100, higher = easier) + a coarse level label.
export function readability(text) {
  const words = text.match(/[A-Za-z][A-Za-z'-]*/g) || [];
  if (!words.length) return { score: null, level: 'Unknown', words: 0 };
  const sentences = Math.max(1, (text.match(/[.!?]+(\s|$)/g) || []).length);
  const syl = words.reduce((n, w) => n + syllables(w), 0);
  const score = Math.max(0, Math.min(100, 206.835 - 1.015 * (words.length / sentences) - 84.6 * (syl / words.length)));
  const level = score >= 70 ? 'Easy' : score >= 50 ? 'Medium' : 'Hard';
  return { score: r1(score), level, words: words.length };
}

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export function studentAnalytics(studentId) {
  const rows = all(`SELECT id, material_id, title, mode, started_at, duration_s, words_read, words_total, wpm, avg_fix_ms,
    regressions, regression_rate, focus, struggle, quiz_score, calib_error, states, difficult
    FROM reading_sessions WHERE student_id = ? ORDER BY started_at`, studentId);

  const minutes = rows.reduce((n, s) => n + s.duration_s, 0) / 60;
  const quiz = rows.filter((s) => s.quiz_score != null).map((s) => s.quiz_score);
  const totals = {
    sessions: rows.length,
    minutes: r1(minutes),
    words: rows.reduce((n, s) => n + (s.words_read || 0), 0),
    wpm: r1(avg(rows.map((s) => s.wpm || 0))),
    focus: r1(avg(rows.map((s) => s.focus || 0))),
    regression: Math.round(avg(rows.map((s) => s.regression_rate || 0)) * 1000) / 1000,
    struggle: r1(avg(rows.map((s) => s.struggle || 0))),
    quiz: quiz.length ? r1(avg(quiz)) : null,
    streak: streak(rows.map((s) => s.started_at)),
    lastActive: rows.length ? rows[rows.length - 1].started_at : null,
  };

  const states = {};
  const words = new Map();
  for (const s of rows) {
    for (const [k, v] of Object.entries(parse(s.states, {}))) states[k] = r1((states[k] || 0) + v);
    for (const d of parse(s.difficult, [])) {
      const key = String(d.word || '').toLowerCase();
      if (!key) continue;
      const w = words.get(key) || { word: key, count: 0, dwell: 0 };
      w.count++; w.dwell += d.dwell || 0;
      words.set(key, w);
    }
  }

  const today = new Date(); today.setHours(0, 0, 0, 0);
  const daily = Array.from({ length: 14 }, (_, i) => {
    const start = today.getTime() - (13 - i) * DAY;
    const mins = rows.filter((s) => s.started_at >= start && s.started_at < start + DAY).reduce((n, s) => n + s.duration_s, 0) / 60;
    return { day: start, minutes: r1(mins) };
  });

  const recent = rows.slice(-5), prev = rows.slice(-10, -5);
  // the personal baseline is about eye/pointer reading: read-aloud word timings come in speech bursts
  const silent = rows.filter((s) => s.mode !== 'voice').slice(-10);
  const trendOf = (k) => (prev.length ? r1(avg(recent.map((s) => s[k] || 0)) - avg(prev.map((s) => s[k] || 0))) : 0);

  return {
    totals,
    change: { wpm: trendOf('wpm'), focus: trendOf('focus'), struggle: trendOf('struggle') },
    trend: rows.map((s) => ({ id: s.id, t: s.started_at, wpm: s.wpm, focus: s.focus, regression: s.regression_rate, struggle: s.struggle, quiz: s.quiz_score })),
    daily,
    states,
    wordBank: [...words.values()].sort((a, b) => b.count - a.count || b.dwell - a.dwell).slice(0, 40),
    sessions: rows.slice(-15).reverse().map(({ states: _s, difficult: _d, ...s }) => s),
    baseline: {
      fixMs: silent.length ? r1(avg(silent.map((s) => s.avg_fix_ms || 250))) : 250,
      regression: silent.length ? avg(silent.map((s) => s.regression_rate || 0.15)) : 0.15,
      wpm: silent.length ? r1(avg(silent.map((s) => s.wpm || 0))) : null,
    },
    readIds: [...new Set(rows.map((s) => s.material_id).filter(Boolean))],
  };
}

function streak(times) {
  const days = new Set(times.map((t) => new Date(t).toDateString()));
  let n = 0;
  const d = new Date();
  if (!days.has(d.toDateString())) d.setDate(d.getDate() - 1); // streak survives until end of today
  while (days.has(d.toDateString())) { n++; d.setDate(d.getDate() - 1); }
  return n;
}

// Rule-based, explainable recommendations. `materials` = unread materials available to the student.
export function recommendations(a, materials = []) {
  const t = a.totals, out = [];
  if (!t.sessions) {
    out.push({ kind: 'start', title: 'Start your first reading session', detail: 'Open the reader, calibrate the eye tracker and read any passage. Your insights appear here after the first session.' });
  } else {
    if (t.focus < 60) out.push({ kind: 'focus', title: 'Build focus with shorter sessions', detail: `Average focus is ${t.focus}%. Try 10-minute sessions with the focus ruler switched on and notifications silenced.` });
    if (t.regression > 0.3) out.push({ kind: 'reread', title: 'Frequent re-reading detected', detail: `About ${Math.round(t.regression * 100)}% of eye movements go backwards. Use larger text, enable read-aloud for hard sentences and try the "Explain" assist.` });
    if (t.wpm && t.wpm < 110) out.push({ kind: 'fluency', title: 'Build reading fluency', detail: `Your pace is ${t.wpm} words/min. Re-reading easy passages a second time is a proven way to build fluency.` });
    if (t.wpm > 260 && t.quiz != null && t.quiz < 60) out.push({ kind: 'comprehension', title: 'Slow down for comprehension', detail: `You read fast (${t.wpm} wpm) but quiz scores average ${t.quiz}%. Pause at the end of each paragraph and summarise it in your head.` });
    if (a.wordBank.length >= 3) out.push({ kind: 'vocab', title: 'Review your word bank', detail: `Words that slowed you down: ${a.wordBank.slice(0, 5).map((w) => w.word).join(', ')}. Review their meanings before your next session.` });
    if (a.change.wpm > 5 || a.change.focus > 3) out.push({ kind: 'praise', title: 'You are improving!', detail: `Compared with your previous sessions: speed ${a.change.wpm >= 0 ? '+' : ''}${a.change.wpm} wpm, focus ${a.change.focus >= 0 ? '+' : ''}${a.change.focus}%.` });
    if (t.streak === 0) out.push({ kind: 'habit', title: 'Keep a daily reading habit', detail: 'Even 10 minutes a day builds a streak and noticeably improves reading speed within weeks.' });
    if (!out.length) out.push({ kind: 'praise', title: 'Strong reading habits', detail: `Focus ${t.focus}% at ${t.wpm} words/min with little re-reading. Stretch yourself with a harder passage.` });
  }
  // Easier texts when struggling, harder ones when comfortable.
  const struggling = t.sessions && (t.regression > 0.25 || t.focus < 60 || t.struggle > 45);
  const picks = materials
    .filter((m) => m.readability != null)
    .sort((x, y) => (struggling ? y.readability - x.readability : x.readability - y.readability))
    .slice(0, 3)
    .map((m) => ({ id: m.id, title: m.title, level: m.level }));
  return { tips: out, materials: picks, struggling: !!struggling };
}

// Flags a teacher should notice about a student.
export function flags(t) {
  const f = [];
  if (!t.sessions) return ['No reading yet'];
  if (t.struggle >= 50) f.push('High struggle');
  if (t.focus < 55) f.push('Low focus');
  if (t.regression > 0.3) f.push('Frequent re-reading');
  if (t.quiz != null && t.quiz < 50) f.push('Low comprehension');
  if (t.lastActive && Date.now() - t.lastActive > 7 * DAY) f.push('Inactive 7+ days');
  return f;
}
