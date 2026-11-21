// End-to-end API test against a real server on a throwaway database.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-'));
Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), SEED: '0', QUIET: '1', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' });
const { start } = await import('../server/index.js');
const { makePdf } = await import('../server/seed.js');
const server = await start(0);
const base = `http://localhost:${server.address().port}`;
test.after(() => server.close());

async function api(method, url, body, token, type = 'application/json') {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body !== undefined && { 'Content-Type': type }), ...(token && { Authorization: 'Bearer ' + token }) },
    body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, type: res.headers.get('content-type') };
}
const signup = (role, name, extra = {}) => api('POST', '/api/auth/signup', { role, name, email: `${name.toLowerCase()}@t.com`, password: 'secret1', ...extra });

test('full role workflow', async () => {
  // --- sign up all roles, validation ---
  assert.equal((await signup('student', 'Bad', { classCode: 'NOPE00' })).status, 404);
  assert.equal((await api('POST', '/api/auth/signup', { role: 'student', name: 'X', email: 'bad', password: '1' })).status, 400);
  const T = (await signup('teacher', 'Tara')).data;
  const S = (await signup('student', 'Sam', { grade: 'Grade 7' })).data;
  const P = (await signup('parent', 'Pat')).data;
  const P2 = (await signup('parent', 'Other')).data;
  assert.ok(T.token && S.user.linkCode.startsWith('STU-'));
  assert.equal((await signup('teacher', 'Tara')).status, 409);

  // --- login rules ---
  assert.equal((await api('POST', '/api/auth/login', { email: 'tara@t.com', password: 'wrong' })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { email: 'tara@t.com', password: 'secret1', role: 'student' })).status, 403);
  assert.equal((await api('POST', '/api/auth/login', { email: 'TARA@t.com', password: 'secret1', role: 'teacher' })).status, 200);
  assert.equal((await api('GET', '/api/me')).status, 401);
  assert.equal((await api('POST', '/api/classes', { name: 'Hack' }, S.token)).status, 403);

  // --- class codes ---
  const cls = (await api('POST', '/api/classes', { name: 'Year 7 English', subject: 'English' }, T.token)).data;
  assert.match(cls.code, /^[A-Z2-9]{6}$/);
  assert.equal((await api('POST', '/api/classes/join', { code: cls.code.toLowerCase() }, S.token)).status, 201);
  assert.equal((await api('POST', '/api/classes/join', { code: cls.code }, S.token)).status, 409);
  assert.equal((await api('GET', '/api/classes', undefined, S.token)).data[0].teacher, 'Tara');

  // --- parent linking (code works with or without the STU- prefix) ---
  assert.equal((await api('POST', '/api/children/link', { code: S.user.linkCode.slice(4) }, P.token)).status, 201);
  assert.equal((await api('GET', '/api/children', undefined, P.token)).data[0].name, 'Sam');

  // --- materials + quiz (answers never sent to the client) ---
  const quiz = [{ q: 'Two plus two?', options: ['3', '4'], answer: 1 }, { q: 'Sky colour?', options: ['Blue', 'Green'], answer: 0 }];
  const text = 'The quick brown fox jumps over the lazy dog. It was a sunny day and everyone was happy to be outside.';
  const mat = (await api('POST', '/api/materials', { title: 'Fox story', content: text, classId: cls.id, questions: quiz }, T.token)).data;
  assert.equal((await api('POST', '/api/materials', { title: 'Hack', content: text, classId: cls.id }, S.token)).status, 403);
  const list = (await api('GET', '/api/materials', undefined, S.token)).data;
  assert.ok(list.some((m) => m.id === mat.id && m.class_name === 'Year 7 English'));
  const got = (await api('GET', `/api/materials/${mat.id}`, undefined, S.token)).data;
  assert.equal(got.questions.length, 2);
  assert.equal(got.questions[0].answer, undefined);
  assert.ok(got.readability > 0);

  // --- PDF upload + download ---
  assert.equal((await api('POST', '/api/materials/pdf?title=Bad', Buffer.from('not a pdf at all'), T.token, 'application/pdf')).status, 400);
  const pdf = (await api('POST', `/api/materials/pdf?title=Handbook&classId=${cls.id}&level=Easy`, makePdf('Hi', ['Hello world of PDFs.']), T.token, 'application/pdf')).data;
  const file = await api('GET', `/api/materials/${pdf.id}/file`, undefined, S.token);
  assert.equal(file.type, 'application/pdf');
  assert.equal(Buffer.from(file.data).subarray(0, 5).toString(), '%PDF-');

  // --- reading session with server-side quiz grading ---
  const sess = await api('POST', '/api/sessions', {
    materialId: mat.id, title: 'Fox story', mode: 'gaze', startedAt: Date.now(), durationS: 95, quizAnswers: [1, 1],
    metrics: { wordsTotal: 21, wordsRead: 20, wpm: 150, fixations: 30, avgFixMs: 240, regressions: 3, regressionRate: 0.1, focus: 90, struggle: 20 },
    states: { focused: 80, struggling: 15 }, difficult: [{ word: 'outside', dwell: 1200, visits: 3 }],
    detail: { tokens: text.split(' '), dwell: [], visits: [], trace: [], events: [] },
  }, S.token);
  assert.equal(sess.status, 201);
  assert.equal(sess.data.quizScore, 50);
  assert.deepEqual(sess.data.correct, [1, 0]);

  // --- analytics visible to student, their teacher and linked parent only ---
  for (const tok of [S.token, T.token, P.token]) {
    const a = await api('GET', `/api/students/${S.user.id}/analytics`, undefined, tok);
    assert.equal(a.status, 200);
    assert.equal(a.data.totals.sessions, 1);
    assert.equal(a.data.wordBank[0].word, 'outside');
    assert.ok(a.data.recommendations.tips.length);
  }
  assert.equal((await api('GET', `/api/students/${S.user.id}/analytics`, undefined, P2.token)).status, 403);
  assert.equal((await api('GET', `/api/sessions/${sess.data.id}`, undefined, P2.token)).status, 403);
  assert.equal((await api('GET', `/api/sessions/${sess.data.id}`, undefined, P.token)).data.detail.tokens.length, 21);
  assert.equal((await api('GET', `/api/students/${S.user.id}`, undefined, T.token)).data.link_code, undefined);

  // --- teacher class overview ---
  const ov = (await api('GET', `/api/classes/${cls.id}/overview`, undefined, T.token)).data;
  assert.equal(ov.students[0].sessions, 1);
  assert.equal(ov.assignments.find((a) => a.id === mat.id).completed, 1);

  // --- notes ---
  assert.equal((await api('POST', `/api/students/${S.user.id}/notes`, { text: 'Well done!' }, T.token)).status, 201);
  assert.equal((await api('POST', `/api/students/${S.user.id}/notes`, { text: 'Nope' }, P2.token)).status, 403);
  assert.equal((await api('GET', `/api/students/${S.user.id}/notes`, undefined, S.token)).data[0].author, 'Tara');

  // --- online classes ---
  assert.equal((await api('POST', `/api/classes/${cls.id}/meetings`, { title: 'Live', url: 'http://insecure' }, T.token)).status, 400);
  const meet = (await api('POST', `/api/classes/${cls.id}/meetings`, { title: 'Live reading', startsAt: Date.now() + 60000, materialId: mat.id }, T.token)).data;
  for (const tok of [S.token, P.token]) assert.equal((await api('GET', '/api/meetings', undefined, tok)).data[0].id, meet.id);
  assert.match((await api('GET', `/api/meetings/${meet.id}`, undefined, S.token)).data.url, /^https:\/\/meet\.jit\.si\//);

  // --- live monitor (SSE) ---
  await api('POST', '/api/live', { title: 'Fox story', progress: 40, state: 'struggling', wpm: 120, focus: 88 }, S.token);
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/live/stream?classId=${cls.id}&token=${T.token}`, { signal: ctrl.signal });
  const chunk = new TextDecoder().decode((await res.body.getReader().read()).value);
  ctrl.abort();
  const live = JSON.parse(chunk.replace(/^data: /, ''));
  assert.equal(live[0].online, true);
  assert.equal(live[0].state, 'struggling');

  // --- AI assist (offline fallback) ---
  const ai = (await api('POST', '/api/ai/assist', { mode: 'summarize', text }, S.token)).data;
  assert.equal(ai.source, 'offline');
  assert.match(ai.text, /Summary/);

  // --- leaving / logout ---
  assert.equal((await api('DELETE', `/api/classes/${cls.id}/students/${S.user.id}`, undefined, S.token)).status, 200);
  assert.equal((await api('GET', `/api/students/${S.user.id}/analytics`, undefined, T.token)).status, 403);
  await api('POST', '/api/auth/logout', undefined, S.token);
  assert.equal((await api('GET', '/api/me', undefined, S.token)).status, 401);
});

test('online class: teacher controls, attendance, sessions linked to the class, after-class report, live status kept in the database', async () => {
  const T = (await signup('teacher', 'Olga')).data, S = (await signup('student', 'Omar')).data, S2 = (await signup('student', 'Ola')).data, X = (await signup('student', 'Out')).data;
  const cls = (await api('POST', '/api/classes', { name: 'Grade 8 English' }, T.token)).data;
  for (const s of [S, S2]) await api('POST', '/api/classes/join', { code: cls.code }, s.token);
  const mat = (await api('POST', '/api/materials', { title: 'Leaves', content: 'Every green leaf is a tiny kitchen. Plants make their own food.', classId: cls.id }, T.token)).data;
  const meet = (await api('POST', `/api/classes/${cls.id}/meetings`, { title: 'Guided reading', startsAt: Date.now(), durationMin: 30, materialId: mat.id }, T.token)).data;
  const got = (await api('GET', `/api/meetings/${meet.id}`, undefined, S.token)).data;
  assert.equal(got.phase, 'lesson'); assert.equal(got.live, true); assert.equal(got.embed, false, 'free meet.jit.si rooms are not embedded (5-minute limit)');

  // attendance: heartbeats, only for students of the class
  const p1 = await api('POST', `/api/meetings/${meet.id}/presence`, {}, S.token);
  assert.equal(p1.status, 200); assert.equal(p1.data.phase, 'lesson');
  assert.equal((await api('POST', `/api/meetings/${meet.id}/presence`, {}, X.token)).status, 404, 'a student of another class cannot join');
  // teacher starts reading time, highlights a paragraph, sends a message; students see it in their next heartbeat
  assert.equal((await api('POST', `/api/meetings/${meet.id}/state`, { phase: 'reading' }, S.token)).status, 403);
  assert.equal((await api('POST', `/api/meetings/${meet.id}/state`, { phase: 'party' }, T.token)).status, 400);
  await api('POST', `/api/meetings/${meet.id}/state`, { phase: 'reading', focus: { from: 0, to: 6 }, message: 'Read paragraph 1 slowly' }, T.token);
  const p2 = (await api('POST', `/api/meetings/${meet.id}/presence`, {}, S.token)).data;
  assert.equal(p2.phase, 'reading'); assert.deepEqual([p2.focus.from, p2.focus.to], [0, 6]); assert.equal(p2.message.text, 'Read paragraph 1 slowly');

  // a session read during the class is linked to it (and only by a student of the class)
  const sess = { materialId: mat.id, title: 'Leaves', mode: 'voice', startedAt: Date.now(), durationS: 60, metrics: { wordsTotal: 11, wordsRead: 11, wpm: 110, focus: 95, struggle: 10 }, detail: { integrity: { count: 1 } } };
  assert.equal((await api('POST', '/api/sessions', { ...sess, meetingId: meet.id }, S.token)).status, 201);
  assert.equal((await api('POST', '/api/sessions', { ...sess, meetingId: meet.id }, X.token)).status, 404);

  // after-class report: everyone in the class, who joined, and what they read in this class
  assert.equal((await api('GET', `/api/meetings/${meet.id}/report`, undefined, S.token)).status, 403);
  const rep = (await api('GET', `/api/meetings/${meet.id}/report`, undefined, T.token)).data;
  const omar = rep.students.find((s) => s.name === 'Omar'), ola = rep.students.find((s) => s.name === 'Ola');
  assert.ok(omar.joined_at && omar.sessions.length === 1 && omar.sessions[0].mode === 'voice' && omar.sessions[0].interruptions === 1, JSON.stringify(omar));
  assert.ok(!ola.joined_at && !ola.sessions.length, 'absent student listed without attendance');
  assert.equal(rep.meeting.phase, 'reading');

  // live status survives in the database
  await api('POST', '/api/live', { title: 'Leaves', progress: 40, state: 'struggling', mode: 'voice', paused: 'silent', violations: 2 }, S.token);
  const { db } = await import('../server/db.js');
  const row = db.prepare('SELECT data FROM live WHERE student_id = ?').get(S.user.id);
  assert.deepEqual((({ progress, state, mode, paused, violations }) => ({ progress, state, mode, paused, violations }))(JSON.parse(row.data)), { progress: 40, state: 'struggling', mode: 'voice', paused: 'silent', violations: 2 });
});
