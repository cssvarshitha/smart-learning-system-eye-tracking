// Smart Learning System - HTTP API + static frontend.
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, one, run, hashPass, checkPass, dataDir } from './db.js';
import { studentAnalytics, recommendations, flags, readability } from './analytics.js';
import { assist, aiEnabled } from './ai.js';
import { seed } from './seed.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = (p) => path.join(root, 'node_modules', p);
const now = () => Date.now();
const DAY = 86400000;

export const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' })); // session uploads carry per-word stats
app.use(express.static(path.join(root, 'public'), { extensions: ['html'] }));
app.use('/vendor/webgazer', express.static(nm('webgazer/dist')));
app.use('/vendor/pdfjs', express.static(nm('pdfjs-dist/legacy/build')));
app.use('/vendor/chartjs', express.static(nm('chart.js/dist')));

// ---------- helpers ----------
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
const randCode = (n = 6) => Array.from(crypto.randomBytes(n), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
function uniqueCode(table, col, prefix = '') {
  for (;;) { const c = prefix + randCode(); if (!one(`SELECT 1 FROM ${table} WHERE ${col} = ?`, c)) return c; }
}
const linkCode = (v) => { const c = String(v || '').trim().toUpperCase(); return c.startsWith('STU-') ? c : 'STU-' + c; };
const str = (v, name, { min = 1, max = 200 } = {}) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min || s.length > max) fail(400, `${name} must be ${min}-${max} characters.`);
  return s;
};
const num = (v, lo = 0, hi = 1e9) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
const id = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) fail(400, 'Invalid id.'); return n; };
const json = (s, d = null) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

// ponytail: in-memory limiter, resets on restart; move to a shared store if running several instances
const hits = new Map();
function limit(key, max, windowMs) {
  const t = now(), arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
  if (arr.length >= max) fail(429, 'Too many attempts. Please wait a minute and try again.');
  arr.push(t); hits.set(key, arr);
}

// ---------- auth ----------
const TOKEN_TTL = 30 * DAY;
function issue(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO tokens (hash, user_id, created_at) VALUES (?, ?, ?)', sha(token), userId, now());
  return token;
}
const publicUser = (u) => ({ id: u.id, role: u.role, name: u.name, email: u.email, linkCode: u.link_code, grade: u.grade });

function auth(...roles) {
  return (req, res, next) => {
    const h = req.get('authorization') || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : req.query.token; // EventSource cannot send headers
    const u = token && one('SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ? AND t.created_at > ?', sha(String(token)), now() - TOKEN_TTL);
    if (!u) return res.status(401).json({ error: 'Your session has expired. Please log in again.' });
    if (roles.length && !roles.includes(u.role)) return res.status(403).json({ error: 'This action is not available for your role.' });
    req.user = u;
    next();
  };
}

// Who may see a student's data: the student, their linked parents, teachers of their classes.
function canView(user, sid) {
  if (user.role === 'student') return user.id === sid;
  if (user.role === 'parent') return !!one('SELECT 1 FROM parent_links WHERE parent_id = ? AND student_id = ?', user.id, sid);
  return !!one('SELECT 1 FROM enrollments e JOIN classes c ON c.id = e.class_id WHERE c.teacher_id = ? AND e.student_id = ?', user.id, sid);
}
const viewable = (user, raw) => { const sid = id(raw); if (!canView(user, sid)) fail(403, 'You do not have access to this student.'); return sid; };
const ownClass = (user, cid) => one('SELECT * FROM classes WHERE id = ? AND teacher_id = ?', cid, user.id) || fail(404, 'Class not found.');

app.post('/api/auth/signup', (req, res) => {
  limit('signup:' + req.ip, 30, 3600000);
  const b = req.body || {};
  const role = ['student', 'teacher', 'parent'].includes(b.role) ? b.role : fail(400, 'Choose a role.');
  const name = str(b.name, 'Name', { min: 2, max: 80 });
  const email = str(b.email, 'Email', { min: 5, max: 120 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
  const password = typeof b.password === 'string' ? b.password : '';
  if (password.length < 6 || password.length > 128) fail(400, 'Password must be at least 6 characters.');
  if (one('SELECT 1 FROM users WHERE email = ?', email)) fail(409, 'An account with this email already exists.');
  const cls = role === 'student' && b.classCode
    ? one('SELECT id FROM classes WHERE code = ?', String(b.classCode).trim().toUpperCase()) || fail(404, 'Class code not found. Check with your teacher.') : null;
  const child = role === 'parent' && b.childCode
    ? one("SELECT id FROM users WHERE role = 'student' AND link_code = ?", linkCode(b.childCode)) || fail(404, 'Student link code not found.') : null;
  const grade = role === 'student' && b.grade ? str(b.grade, 'Grade', { max: 20 }) : null;

  const { lastInsertRowid: uid } = run('INSERT INTO users (role, name, email, pass, link_code, grade, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    role, name, email, hashPass(password), role === 'student' ? uniqueCode('users', 'link_code', 'STU-') : null, grade, now());
  if (cls) run('INSERT INTO enrollments VALUES (?, ?, ?)', cls.id, uid, now());
  if (child) run('INSERT INTO parent_links VALUES (?, ?)', uid, child.id);
  res.status(201).json({ token: issue(uid), user: publicUser(one('SELECT * FROM users WHERE id = ?', uid)) });
});

app.post('/api/auth/login', (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  limit('login:' + req.ip + ':' + email, 10, 300000);
  const u = one('SELECT * FROM users WHERE email = ?', email);
  if (!u || !checkPass(String(b.password || ''), u.pass)) fail(401, 'Incorrect email or password.');
  if (b.role && b.role !== u.role) fail(403, `This account is registered as a ${u.role}. Please use the ${u.role} login.`);
  res.json({ token: issue(u.id), user: publicUser(u) });
});

app.post('/api/auth/logout', auth(), (req, res) => {
  run('DELETE FROM tokens WHERE hash = ?', sha(String((req.get('authorization') || '').slice(7))));
  res.json({ ok: true });
});

app.get('/api/me', auth(), (req, res) => res.json(publicUser(req.user)));

// ---------- classes ----------
app.get('/api/classes', auth('teacher', 'student'), (req, res) => {
  if (req.user.role === 'teacher') {
    return res.json(all(`SELECT c.*, (SELECT COUNT(*) FROM enrollments e WHERE e.class_id = c.id) AS students
      FROM classes c WHERE teacher_id = ? ORDER BY created_at DESC`, req.user.id));
  }
  res.json(all(`SELECT c.id, c.name, c.subject, c.code, u.name AS teacher FROM enrollments e
    JOIN classes c ON c.id = e.class_id JOIN users u ON u.id = c.teacher_id WHERE e.student_id = ? ORDER BY e.joined_at DESC`, req.user.id));
});

app.post('/api/classes', auth('teacher'), (req, res) => {
  const name = str(req.body?.name, 'Class name', { min: 2, max: 80 });
  const subject = req.body?.subject ? str(req.body.subject, 'Subject', { max: 60 }) : null;
  const { lastInsertRowid } = run('INSERT INTO classes (teacher_id, name, subject, code, created_at) VALUES (?, ?, ?, ?, ?)',
    req.user.id, name, subject, uniqueCode('classes', 'code'), now());
  res.status(201).json(one('SELECT * FROM classes WHERE id = ?', lastInsertRowid));
});

app.delete('/api/classes/:id', auth('teacher'), (req, res) => {
  const c = ownClass(req.user, id(req.params.id));
  run('DELETE FROM classes WHERE id = ?', c.id);
  res.json({ ok: true });
});

app.post('/api/classes/join', auth('student'), (req, res) => {
  const c = one('SELECT * FROM classes WHERE code = ?', String(req.body?.code || '').trim().toUpperCase()) || fail(404, 'Class code not found. Check with your teacher.');
  if (one('SELECT 1 FROM enrollments WHERE class_id = ? AND student_id = ?', c.id, req.user.id)) fail(409, 'You are already in this class.');
  run('INSERT INTO enrollments VALUES (?, ?, ?)', c.id, req.user.id, now());
  res.status(201).json({ id: c.id, name: c.name });
});

app.delete('/api/classes/:id/students/:sid', auth('teacher', 'student'), (req, res) => {
  const cid = id(req.params.id), sid = id(req.params.sid);
  if (req.user.role === 'teacher') ownClass(req.user, cid);
  else if (sid !== req.user.id) fail(403, 'Not allowed.');
  run('DELETE FROM enrollments WHERE class_id = ? AND student_id = ?', cid, sid);
  res.json({ ok: true });
});

app.get('/api/classes/:id/overview', auth('teacher'), (req, res) => {
  const c = ownClass(req.user, id(req.params.id));
  const states = {}, words = new Map();
  const students = all('SELECT u.id, u.name, u.email, u.grade FROM enrollments e JOIN users u ON u.id = e.student_id WHERE e.class_id = ? ORDER BY u.name', c.id)
    .map((s) => {
      const a = studentAnalytics(s.id);
      for (const [k, v] of Object.entries(a.states)) states[k] = (states[k] || 0) + v;
      for (const w of a.wordBank) words.set(w.word, (words.get(w.word) || 0) + w.count);
      return { ...s, ...a.totals, flags: flags(a.totals), spark: a.trend.slice(-10).map((t) => t.wpm) };
    });
  const ids = students.map((s) => s.id);
  const sess = ids.length ? all(`SELECT student_id, started_at, wpm, focus, struggle, material_id FROM reading_sessions
    WHERE student_id IN (${ids.map(() => '?').join(',')}) ORDER BY started_at`, ...ids) : [];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const daily = Array.from({ length: 21 }, (_, i) => {
    const start = today.getTime() - (20 - i) * DAY;
    const d = sess.filter((s) => s.started_at >= start && s.started_at < start + DAY);
    const mean = (k) => (d.length ? Math.round(d.reduce((n, s) => n + (s[k] || 0), 0) / d.length) : null);
    return { day: start, sessions: d.length, wpm: mean('wpm'), focus: mean('focus'), struggle: mean('struggle') };
  });
  const assignments = all('SELECT id, title, kind, level, due_at FROM materials WHERE class_id = ? ORDER BY created_at DESC', c.id)
    .map((m) => ({ ...m, completed: new Set(sess.filter((s) => s.material_id === m.id).map((s) => s.student_id)).size, total: ids.length }));
  const active = students.filter((s) => s.sessions);
  const mean = (k) => (active.length ? Math.round(active.reduce((n, s) => n + (s[k] || 0), 0) / active.length) : 0);
  res.json({
    class: c, students, daily, assignments, states,
    words: [...words].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([word, count]) => ({ word, count })),
    totals: { students: students.length, sessions: sess.length, wpm: mean('wpm'), focus: mean('focus'), struggle: mean('struggle'), flagged: students.filter((s) => s.flags.length && s.sessions).length },
  });
});

// ---------- parent <-> student ----------
app.get('/api/children', auth('parent'), (req, res) => {
  res.json(all(`SELECT u.id, u.name, u.email, u.grade FROM parent_links p JOIN users u ON u.id = p.student_id WHERE p.parent_id = ? ORDER BY u.name`, req.user.id)
    .map((s) => ({
      ...s,
      totals: studentAnalytics(s.id).totals,
      classes: all('SELECT c.name, c.subject, t.name AS teacher FROM enrollments e JOIN classes c ON c.id = e.class_id JOIN users t ON t.id = c.teacher_id WHERE e.student_id = ?', s.id),
    })));
});

app.post('/api/children/link', auth('parent'), (req, res) => {
  const s = one("SELECT id, name FROM users WHERE role = 'student' AND link_code = ?", linkCode(req.body?.code)) || fail(404, 'Student link code not found. Ask your child for the code on their profile page.');
  if (one('SELECT 1 FROM parent_links WHERE parent_id = ? AND student_id = ?', req.user.id, s.id)) fail(409, `${s.name} is already linked.`);
  run('INSERT INTO parent_links VALUES (?, ?)', req.user.id, s.id);
  res.status(201).json(s);
});

app.delete('/api/children/:sid', auth('parent'), (req, res) => {
  run('DELETE FROM parent_links WHERE parent_id = ? AND student_id = ?', req.user.id, id(req.params.sid));
  res.json({ ok: true });
});

app.get('/api/students/:id', auth(), (req, res) => {
  const sid = viewable(req.user, req.params.id);
  const s = one('SELECT id, name, email, grade, link_code, created_at FROM users WHERE id = ?', sid);
  if (req.user.id !== sid) delete s.link_code; // only the student shares their own link code
  res.json({
    ...s,
    classes: all('SELECT c.id, c.name, c.subject, t.name AS teacher FROM enrollments e JOIN classes c ON c.id = e.class_id JOIN users t ON t.id = c.teacher_id WHERE e.student_id = ?', sid),
    parents: all('SELECT u.name FROM parent_links p JOIN users u ON u.id = p.parent_id WHERE p.student_id = ?', sid).map((p) => p.name),
  });
});

// ---------- materials ----------
function materialAccess(user, m) {
  if (!m) return false;
  if (m.owner_id == null || m.owner_id === user.id) return true;
  if (!m.class_id) return false;
  if (user.role === 'student') return !!one('SELECT 1 FROM enrollments WHERE class_id = ? AND student_id = ?', m.class_id, user.id);
  if (user.role === 'parent') return !!one('SELECT 1 FROM enrollments e JOIN parent_links p ON p.student_id = e.student_id WHERE e.class_id = ? AND p.parent_id = ?', m.class_id, user.id);
  return false;
}
const getMaterial = (user, mid) => { const m = one('SELECT * FROM materials WHERE id = ?', mid); if (!materialAccess(user, m)) fail(404, 'Material not found.'); return m; };
const MAT = `m.id, m.owner_id, m.class_id, m.title, m.kind, m.level, m.readability, m.word_count, m.due_at, m.created_at,
  (m.questions IS NOT NULL) AS has_quiz, c.name AS class_name`;

app.get('/api/materials', auth(), (req, res) => {
  const u = req.user;
  if (u.role === 'student') {
    return res.json(all(`SELECT ${MAT}, (SELECT COUNT(*) FROM reading_sessions r WHERE r.material_id = m.id AND r.student_id = ?) AS reads
      FROM materials m LEFT JOIN classes c ON c.id = m.class_id
      WHERE m.owner_id IS NULL OR m.owner_id = ? OR m.class_id IN (SELECT class_id FROM enrollments WHERE student_id = ?)
      ORDER BY m.created_at DESC`, u.id, u.id, u.id));
  }
  res.json(all(`SELECT ${MAT} FROM materials m LEFT JOIN classes c ON c.id = m.class_id
    WHERE m.owner_id IS NULL OR m.owner_id = ? ORDER BY m.created_at DESC`, u.id));
});

app.get('/api/materials/:id', auth(), (req, res) => {
  const { pdf, questions, ...m } = getMaterial(req.user, id(req.params.id));
  res.json({ ...m, questions: (json(questions) || []).map(({ q, options }) => ({ q, options })) }); // answers stay server-side
});

app.get('/api/materials/:id/file', auth(), (req, res) => {
  const m = getMaterial(req.user, id(req.params.id));
  if (m.kind !== 'pdf' || !m.pdf) fail(404, 'No file for this material.');
  res.type('application/pdf').send(Buffer.from(m.pdf));
});

function parseQuestions(q) {
  if (!q || (Array.isArray(q) && !q.length)) return null;
  if (!Array.isArray(q) || q.length > 20) fail(400, 'A quiz can have at most 20 questions.');
  return JSON.stringify(q.map((x) => {
    const options = Array.isArray(x?.options) ? x.options.map((o) => str(o, 'Option', { max: 150 })) : [];
    if (options.length < 2 || options.length > 6) fail(400, 'Each question needs 2-6 options.');
    const answer = Number(x.answer);
    if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) fail(400, 'Mark the correct answer for every question.');
    return { q: str(x.q, 'Question', { min: 3, max: 300 }), options, answer };
  }));
}
const LEVELS = ['Easy', 'Medium', 'Hard'];
function materialMeta(user, b) {
  const classId = b.classId ? (user.role === 'teacher' ? ownClass(user, id(b.classId)).id : fail(403, 'Only teachers can assign to a class.')) : null;
  return { classId, dueAt: b.dueAt ? num(b.dueAt, 0, 1e14) : null, level: LEVELS.includes(b.level) ? b.level : null };
}

app.post('/api/materials', auth('teacher', 'student'), (req, res) => {
  const b = req.body || {};
  const title = str(b.title, 'Title', { min: 2, max: 150 });
  const content = str(b.content, 'Text', { min: 20, max: 200000 });
  const { classId, dueAt, level } = materialMeta(req.user, b);
  const r = readability(content);
  const { lastInsertRowid } = run(`INSERT INTO materials (owner_id, class_id, title, kind, content, level, readability, word_count, questions, due_at, created_at)
    VALUES (?, ?, ?, 'text', ?, ?, ?, ?, ?, ?, ?)`, req.user.id, classId, title, content, level || r.level, r.score, r.words, parseQuestions(b.questions), dueAt, now());
  res.status(201).json({ id: lastInsertRowid });
});

app.post('/api/materials/pdf', auth('teacher', 'student'), express.raw({ type: 'application/pdf', limit: '25mb' }), (req, res) => {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 64 || buf.subarray(0, 5).toString() !== '%PDF-') fail(400, 'Please upload a valid PDF file.');
  const title = str(req.query.title, 'Title', { min: 2, max: 150 });
  const { classId, dueAt, level } = materialMeta(req.user, req.query);
  const { lastInsertRowid } = run(`INSERT INTO materials (owner_id, class_id, title, kind, pdf, level, word_count, due_at, created_at)
    VALUES (?, ?, ?, 'pdf', ?, ?, ?, ?, ?)`, req.user.id, classId, title, buf, level, num(req.query.words, 0, 1e7), dueAt, now());
  res.status(201).json({ id: lastInsertRowid });
});

app.delete('/api/materials/:id', auth('teacher', 'student'), (req, res) => {
  const m = one('SELECT id FROM materials WHERE id = ? AND owner_id = ?', id(req.params.id), req.user.id) || fail(404, 'Material not found.');
  run('DELETE FROM materials WHERE id = ?', m.id);
  res.json({ ok: true });
});

// ---------- reading sessions ----------
const STATES = ['focused', 'skimming', 'struggling', 'overloaded', 'zoning_out'];

const MODES = ['gaze', 'voice', 'pointer']; // reading modes: eye tracking, read aloud, mouse/touch
app.post('/api/sessions', auth('student'), (req, res) => {
  const b = req.body || {}, m = b.metrics || {};
  let materialId = null, quiz = null;
  if (b.materialId) {
    const mat = getMaterial(req.user, id(b.materialId));
    materialId = mat.id;
    const qs = json(mat.questions);
    if (qs && Array.isArray(b.quizAnswers)) {
      const correct = qs.map((q) => q.answer);
      quiz = { score: Math.round((correct.filter((a, i) => Number(b.quizAnswers[i]) === a).length / qs.length) * 100), correct };
    }
  }
  const duration = num(b.durationS, 1, 86400) ?? fail(400, 'Missing session duration.');
  const states = Object.fromEntries(STATES.map((k) => [k, num(b.states?.[k], 0, 86400) || 0]));
  const difficult = (Array.isArray(b.difficult) ? b.difficult : []).slice(0, 60)
    .map((d) => ({ word: String(d.word || '').slice(0, 40), dwell: num(d.dwell, 0, 1e6) || 0, visits: num(d.visits, 0, 1e4) || 0 })).filter((d) => d.word);
  const meetingId = b.meetingId ? meetingFor(req.user, b.meetingId).id : null; // read during this online class
  const { lastInsertRowid } = run(`INSERT INTO reading_sessions (student_id, material_id, title, mode, started_at, duration_s, words_total, words_read, wpm,
    fixations, avg_fix_ms, regressions, regression_rate, focus, struggle, calib_error, quiz_score, states, difficult, detail, meeting_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    req.user.id, materialId, str(b.title, 'Title', { max: 150 }), MODES.includes(b.mode) ? b.mode : 'pointer',
    num(b.startedAt, 0, now() + DAY) || now(), duration,
    num(m.wordsTotal, 0, 1e7), num(m.wordsRead, 0, 1e7), num(m.wpm, 0, 3000), num(m.fixations, 0, 1e7), num(m.avgFixMs, 0, 60000),
    num(m.regressions, 0, 1e7), num(m.regressionRate, 0, 1), num(m.focus, 0, 100), num(m.struggle, 0, 100), num(m.calibError, 0, 5000),
    quiz?.score ?? null, JSON.stringify(states), JSON.stringify(difficult), JSON.stringify(b.detail || {}), meetingId);
  res.status(201).json({ id: lastInsertRowid, quizScore: quiz?.score ?? null, correct: quiz?.correct ?? null });
});

app.get('/api/students/:id/sessions', auth(), (req, res) => {
  const sid = viewable(req.user, req.params.id);
  res.json(all(`SELECT id, material_id, title, mode, started_at, duration_s, words_read, wpm, avg_fix_ms, regression_rate, focus, struggle, quiz_score,
    json_extract(detail, '$.integrity.count') AS interruptions FROM reading_sessions WHERE student_id = ? ORDER BY started_at DESC`, sid));
});

app.get('/api/sessions/:id', auth(), (req, res) => {
  const s = one('SELECT r.*, u.name AS student FROM reading_sessions r JOIN users u ON u.id = r.student_id WHERE r.id = ?', id(req.params.id)) || fail(404, 'Session not found.');
  if (!canView(req.user, s.student_id)) fail(403, 'You do not have access to this session.');
  res.json({ ...s, states: json(s.states, {}), difficult: json(s.difficult, []), detail: json(s.detail, {}) });
});

app.get('/api/students/:id/analytics', auth(), (req, res) => {
  const sid = viewable(req.user, req.params.id);
  const a = studentAnalytics(sid);
  const unread = all(`SELECT id, title, level, readability FROM materials
    WHERE kind = 'text' AND (owner_id IS NULL OR owner_id = ? OR class_id IN (SELECT class_id FROM enrollments WHERE student_id = ?))`, sid, sid)
    .filter((m) => !a.readIds.includes(m.id));
  res.json({ student: one('SELECT id, name, grade FROM users WHERE id = ?', sid), ...a, recommendations: recommendations(a, unread) });
});

// ---------- notes (teacher/parent -> student) ----------
app.get('/api/students/:id/notes', auth(), (req, res) => {
  const sid = viewable(req.user, req.params.id);
  res.json(all(`SELECT n.id, n.text, n.created_at, u.name AS author, u.role AS author_role FROM notes n JOIN users u ON u.id = n.author_id
    WHERE n.student_id = ? ORDER BY n.created_at DESC LIMIT 50`, sid));
});

app.post('/api/students/:id/notes', auth('teacher', 'parent'), (req, res) => {
  const sid = viewable(req.user, req.params.id);
  const { lastInsertRowid } = run('INSERT INTO notes (student_id, author_id, text, created_at) VALUES (?, ?, ?, ?)', sid, req.user.id, str(req.body?.text, 'Note', { min: 2, max: 1000 }), now());
  res.status(201).json({ id: lastInsertRowid });
});

// ---------- online classes ----------
const MEET = `SELECT m.*, c.name AS class_name, t.name AS teacher, mt.title AS material_title FROM meetings m
  JOIN classes c ON c.id = m.class_id JOIN users t ON t.id = c.teacher_id LEFT JOIN materials mt ON mt.id = m.material_id`;
const MEET_SCOPE = {
  teacher: 'c.teacher_id = ?',
  student: 'm.class_id IN (SELECT class_id FROM enrollments WHERE student_id = ?)',
  parent: 'm.class_id IN (SELECT e.class_id FROM enrollments e JOIN parent_links p ON p.student_id = e.student_id WHERE p.parent_id = ?)',
};

// Free meet.jit.si ends calls embedded in other sites after 5 minutes (and caps calls at 95), so its
// rooms open in their own window beside the class page. A school's own Jitsi server (JITSI_DOMAIN in
// .env) has no such limits and is shown inside the class page.
const JITSI = process.env.JITSI_DOMAIN || 'meet.jit.si';
const embeddable = (url) => !!process.env.JITSI_DOMAIN && url.startsWith(`https://${process.env.JITSI_DOMAIN}/`);
// Class state the teacher controls: lesson | reading time, a paragraph highlighted for everyone, a message.
const classState = (m) => ({ phase: m.phase || 'lesson', focus: json(m.focus), message: json(m.message), embed: embeddable(m.url),
  live: now() >= m.starts_at - 10 * 60000 && now() < m.starts_at + m.duration_min * 60000 });
function meetingFor(user, mid) {
  return one(`${MEET} WHERE m.id = ? AND ${MEET_SCOPE[user.role]}`, id(mid), user.id) || fail(404, 'Class session not found.');
}

app.get('/api/meetings', auth(), (req, res) => {
  res.json(all(`${MEET} WHERE m.starts_at + m.duration_min * 60000 > ? AND ${MEET_SCOPE[req.user.role]} ORDER BY m.starts_at`, now() - DAY, req.user.id)
    .map(({ focus: _f, message: _m, ...m }) => ({ ...m, embed: embeddable(m.url) })));
});

app.get('/api/meetings/:id', auth('teacher', 'student'), (req, res) => {
  const m = meetingFor(req.user, req.params.id);
  res.json({ ...m, ...classState(m) });
});

// Student heartbeat from the class page or the reader (every few seconds): records attendance and
// returns the class state, so students follow the teacher's reading time / highlight / message.
app.post('/api/meetings/:id/presence', auth('student'), (req, res) => {
  const m = meetingFor(req.user, req.params.id), t = now();
  const a = one('SELECT last_seen FROM attendance WHERE meeting_id = ? AND student_id = ?', m.id, req.user.id);
  if (!a) run('INSERT INTO attendance (meeting_id, student_id, joined_at, last_seen, seconds) VALUES (?, ?, ?, ?, 0)', m.id, req.user.id, t, t);
  else run('UPDATE attendance SET last_seen = ?, seconds = seconds + ? WHERE meeting_id = ? AND student_id = ?',
    t, Math.round(Math.min(30000, t - a.last_seen) / 1000), m.id, req.user.id); // gaps over 30 s = was away
  res.json(classState(m));
});

app.post('/api/meetings/:id/state', auth('teacher'), (req, res) => {
  const m = meetingFor(req.user, req.params.id), b = req.body || {};
  if (b.phase !== undefined) run('UPDATE meetings SET phase = ? WHERE id = ?', ['lesson', 'reading'].includes(b.phase) ? b.phase : fail(400, 'Unknown class phase.'), m.id);
  if (b.focus !== undefined) {
    const f = b.focus && { from: num(b.focus.from, 0, 1e6), to: num(b.focus.to, 0, 1e6) };
    if (f && (f.from === null || f.to === null || f.to < f.from)) fail(400, 'Invalid paragraph.');
    run('UPDATE meetings SET focus = ? WHERE id = ?', f ? JSON.stringify({ ...f, at: now() }) : null, m.id);
  }
  if (b.message !== undefined) run('UPDATE meetings SET message = ? WHERE id = ?', b.message ? JSON.stringify({ text: str(b.message, 'Message', { min: 1, max: 300 }), at: now() }) : null, m.id);
  res.json(classState(meetingFor(req.user, m.id)));
});

// After-class report: every student of the class with attendance and the reading done in this class.
app.get('/api/meetings/:id/report', auth('teacher'), (req, res) => {
  const m = meetingFor(req.user, req.params.id);
  const students = all(`SELECT u.id, u.name, a.joined_at, a.last_seen, a.seconds FROM enrollments e JOIN users u ON u.id = e.student_id
    LEFT JOIN attendance a ON a.student_id = u.id AND a.meeting_id = ? WHERE e.class_id = ? ORDER BY u.name`, m.id, m.class_id);
  const sessions = all(`SELECT id, student_id, title, mode, duration_s, words_read, words_total, wpm, focus, struggle, quiz_score,
    json_extract(detail, '$.integrity.count') AS interruptions FROM reading_sessions WHERE meeting_id = ? ORDER BY started_at`, m.id);
  res.json({ meeting: { ...m, ...classState(m) }, students: students.map((s) => ({ ...s, sessions: sessions.filter((x) => x.student_id === s.id) })) });
});

app.post('/api/classes/:id/meetings', auth('teacher'), (req, res) => {
  const c = ownClass(req.user, id(req.params.id)), b = req.body || {};
  const url = b.url ? str(b.url, 'Meeting link', { max: 300 }) : `https://${JITSI}/SmartLearn-${randCode(10)}`;
  if (!/^https:\/\/\S+$/.test(url)) fail(400, 'Meeting link must start with https://');
  const materialId = b.materialId ? getMaterial(req.user, id(b.materialId)).id : null;
  const { lastInsertRowid } = run('INSERT INTO meetings (class_id, title, starts_at, duration_min, url, material_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    c.id, str(b.title, 'Title', { min: 2, max: 120 }), num(b.startsAt, 0, 1e14) || now(), num(b.durationMin, 5, 480) || 45, url, materialId, now());
  res.status(201).json({ id: lastInsertRowid });
});

app.delete('/api/meetings/:id', auth('teacher'), (req, res) => {
  const m = one('SELECT m.id FROM meetings m JOIN classes c ON c.id = m.class_id WHERE m.id = ? AND c.teacher_id = ?', id(req.params.id), req.user.id) || fail(404, 'Class session not found.');
  run('DELETE FROM meetings WHERE id = ?', m.id);
  res.json({ ok: true });
});

// ---------- live reading monitor (students push status, teachers stream it) ----------
const PAUSES = ['left_page', 'exit_fullscreen', 'no_face', 'not_reading', 'idle', 'silent']; // focus-mode pause reasons
// Latest status per student is kept in the database (table `live`), so a server restart keeps it.
app.post('/api/live', auth('student'), (req, res) => {
  const b = req.body || {};
  const status = {
    id: req.user.id, name: req.user.name, title: String(b.title || '').slice(0, 150), word: String(b.word || '').slice(0, 40),
    progress: num(b.progress, 0, 100) ?? 0, wpm: num(b.wpm, 0, 3000) ?? 0, focus: num(b.focus, 0, 100) ?? 0,
    state: STATES.includes(b.state) ? b.state : 'focused', alerts: num(b.alerts, 0, 1e4) ?? 0, mode: MODES.includes(b.mode) ? b.mode : 'pointer',
    paused: PAUSES.includes(b.paused) ? b.paused : '', violations: num(b.violations, 0, 1e4) ?? 0,
  };
  run('INSERT INTO live (student_id, data, at) VALUES (?, ?, ?) ON CONFLICT(student_id) DO UPDATE SET data = excluded.data, at = excluded.at', req.user.id, JSON.stringify(status), now());
  res.json({ ok: true });
});

app.delete('/api/live', auth('student'), (req, res) => { run('DELETE FROM live WHERE student_id = ?', req.user.id); res.json({ ok: true }); });

app.get('/api/live/stream', auth('teacher'), (req, res) => {
  const c = ownClass(req.user, id(req.query.classId));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const send = () => {
    const roster = all('SELECT u.id, u.name FROM enrollments e JOIN users u ON u.id = e.student_id WHERE e.class_id = ? ORDER BY u.name', c.id);
    const rows = new Map(all('SELECT student_id, data, at FROM live WHERE student_id IN (SELECT student_id FROM enrollments WHERE class_id = ?)', c.id)
      .map((r) => [r.student_id, { ...json(r.data, {}), at: r.at }]));
    res.write(`data: ${JSON.stringify(roster.map((s) => {
      const l = rows.get(s.id);
      return l && now() - l.at < (l.paused ? 120000 : 15000) ? { ...l, online: true } : { id: s.id, name: s.name, online: false };
    }))}\n\n`);
  };
  send();
  const timer = setInterval(send, 2000);
  req.on('close', () => clearInterval(timer));
});

// ---------- AI assist ----------
app.get('/api/ai/status', (req, res) => res.json({ ai: aiEnabled }));
app.post('/api/ai/assist', auth(), async (req, res) => {
  limit('ai:' + req.user.id, 30, 60000);
  const text = str(req.body?.text, 'Text', { min: 3, max: 6000 });
  const context = typeof req.body?.context === 'string' ? req.body.context.slice(0, 3000) : '';
  res.json(await assist(req.body?.mode, text, context));
});

// ---------- opt-in eye-tracking calibration log (numbers only, stays on this computer) ----------
app.post('/api/calibration-log', auth(), (req, res) => {
  const b = req.body;
  if (!b || !Array.isArray(b.samples) || b.samples.length > 20000) fail(400, 'Invalid calibration data.');
  const dir = path.join(dataDir, 'calibrations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${req.user.role}-${req.user.id}-${now()}.json`), JSON.stringify({ user: req.user.id, ...b }));
  res.status(201).json({ ok: true });
});

// ---------- errors ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server.' : err.message });
});

export function start(port = Number(process.env.PORT ?? 3000)) {
  if (!one('SELECT 1 FROM users LIMIT 1') && process.env.SEED !== '0') seed();
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      const p = server.address().port;
      if (process.env.QUIET !== '1') {
        const lan = Object.values(os.networkInterfaces()).flat().filter((i) => i?.family === 'IPv4' && !i.internal).map((i) => i.address);
        console.log(`\n  Smart Learning System running at http://localhost:${p}`);
        lan.forEach((ip) => console.log(`  On your network:            http://${ip}:${p}  (camera needs HTTPS off-localhost, see README)`));
        console.log(`  AI assistant: ${aiEnabled ? 'Claude API enabled' : 'offline mode (set ANTHROPIC_API_KEY to enable)'}\n`);
      }
      resolve(server);
    });
  });
}

// Optional HTTPS so phones/tablets on the LAN can use the camera (browsers require a secure context).
function startHttps() {
  const key = path.join(root, 'certs', 'key.pem'), cert = path.join(root, 'certs', 'cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(cert)) return;
  const port = Number(process.env.HTTPS_PORT || 3443);
  https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, app).listen(port, () => console.log(`  HTTPS enabled on port ${port}`));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().then(startHttps);
}
