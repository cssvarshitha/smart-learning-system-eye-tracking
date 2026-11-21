// Teacher dashboard: classes & codes, class analytics, student drill-down, materials/quizzes,
// live reading monitor and online classes.
import { api, session, requireUser, shell, router, pageHead, esc, fmt, icon, toast, modal, onSubmit, stateTag, $, $$ } from './api.js';
import { renderStudentAnalytics, lineChart, stateBars, sparkline, stat } from './charts.js';

// Focus-mode pause reasons sent by the reader (live monitor).
const PAUSED = { left_page: 'Left the reading page (other tab or app)', exit_fullscreen: 'Left full screen', no_face: 'Away from the camera', not_reading: 'Stopped reading', idle: 'Not moving the pointer', silent: 'Stopped reading aloud' };

const user = requireUser('teacher');
const view = shell(user, [
  ['overview', 'Overview', 'home'], ['classes', 'Classes', 'users'], ['materials', 'Materials & quizzes', 'book'],
  ['live', 'Live monitor', 'live'], ['meetings', 'Online classes', 'video'],
]);

const flagBadges = (f) => f.map((x) => `<span class="badge ${x === 'No reading yet' ? '' : 'bad'}">${esc(x)}</span>`).join(' ') || '<span class="badge ok">On track</span>';
let es = null; // live EventSource
const closeLive = () => { es?.close(); es = null; };

router({
  async overview(el) {
    closeLive();
    const [classes, meets] = await Promise.all([api('/api/classes'), api('/api/meetings')]);
    const overviews = await Promise.all(classes.map((c) => api(`/api/classes/${c.id}/overview`)));
    const students = new Map();
    overviews.forEach((o) => o.students.forEach((s) => students.set(s.id, { ...s, cls: o.class.name, cid: o.class.id })));
    const all = [...students.values()];
    const attention = all.filter((s) => s.sessions && s.flags.length).sort((a, b) => b.struggle - a.struggle);
    const weekAgo = Date.now() - 7 * 864e5;
    const weekSessions = overviews.reduce((n, o) => n + o.daily.filter((d) => d.day >= weekAgo).reduce((m, d) => m + d.sessions, 0), 0);
    el.innerHTML = pageHead(`Welcome, ${esc(user.name.split(' ')[0])}`, 'How your students are reading across all classes.',
      `<a class="btn" href="#meetings">${icon('video')} Schedule online class</a><a class="btn primary" href="#materials">${icon('plus')} Assign reading</a>`) + `
      <div class="grid g4">${stat('Classes', classes.length)}${stat('Students', all.length)}${stat('Sessions this week', weekSessions)}${stat('Need attention', attention.length)}</div>
      <div class="grid g2" style="margin-top:1rem">
        <div class="card"><div class="card-head"><h3>${icon('alert').replace('<svg', '<svg style="width:18px;vertical-align:-3px;color:var(--bad)"')} Students needing attention</h3></div>
          ${attention.length ? `<div class="list">${attention.slice(0, 8).map((s) => `<div class="item"><div class="ico">${icon('user')}</div><div class="grow">
            <h4><a href="#student/${s.id}">${esc(s.name)}</a> <span class="muted small">${esc(s.cls)}</span></h4><p>${flagBadges(s.flags)}</p></div>
            <span class="muted small">struggle ${Math.round(s.struggle)}</span></div>`).join('')}</div>` : '<p class="muted">Nobody is flagged right now.</p>'}</div>
        <div class="card"><div class="card-head"><h3>Upcoming online classes</h3><a class="small" href="#meetings">Manage →</a></div>
          ${meets.length ? `<div class="list">${meets.slice(0, 4).map((m) => `<div class="item"><div class="ico">${icon('video')}</div><div class="grow"><h4>${esc(m.title)}</h4>
            <p>${esc(m.class_name)} · ${fmt.dateTime(m.starts_at)}</p></div><a class="btn sm primary" href="/classroom?id=${m.id}">Start</a></div>`).join('')}</div>` : '<p class="muted">None scheduled.</p>'}
          <h3 style="margin-top:1.25rem">Your classes</h3>
          <div class="list">${overviews.map((o) => `<div class="item"><div class="ico">${icon('users')}</div><div class="grow"><h4><a href="#class/${o.class.id}">${esc(o.class.name)}</a></h4>
            <p>${o.totals.students} students · avg ${o.totals.wpm} wpm · focus ${o.totals.focus}%</p></div><span class="badge brand mono">${esc(o.class.code)}</span></div>`).join('') || '<p class="muted">Create your first class.</p>'}</div>
        </div>
      </div>`;
  },

  async classes(el) {
    closeLive();
    const classes = await api('/api/classes');
    el.innerHTML = pageHead('Classes', 'Share a class code with students so they can join.', `<button class="btn primary" id="newClass">${icon('plus')} New class</button>`) +
      `<div class="grid g3">${classes.map((c) => `<div class="card"><div class="card-head"><h3>${esc(c.name)}</h3><span class="badge">${c.students} students</span></div>
        <p class="muted small">${esc(c.subject || 'No subject')}</p><div class="code-box">${esc(c.code)}</div>
        <div class="row" style="margin-top:1rem"><a class="btn sm primary" href="#class/${c.id}">Open</a><button class="btn sm" data-copy="${esc(c.code)}">Copy code</button>
        <button class="btn sm ghost danger" data-del="${c.id}">${icon('trash')}</button></div></div>`).join('') ||
        `<div class="card empty">${icon('users')}<p>No classes yet. Create one to get a class code.</p></div>`}</div>`;
    $('#newClass').onclick = () => {
      const m = modal(`<h2>New class</h2><form><div class="field"><label>Class name</label><input name="name" required placeholder="e.g. Grade 8 English"></div>
        <div class="field"><label>Subject</label><input name="subject" placeholder="English"></div><p class="error"></p>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Create</button></div></form>`);
      onSubmit(m.el.querySelector('form'), async (f) => { const c = await api('/api/classes', { method: 'POST', body: f }); m.close(); toast(`Class created - code ${c.code}`); this.classes(el); });
    };
    $$('[data-copy]', el).forEach((b) => (b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => toast('Code copied'))));
    $$('[data-del]', el).forEach((b) => (b.onclick = async () => {
      if (!confirm('Delete this class? Students will be removed from it (their reading history is kept).')) return;
      await api('/api/classes/' + b.dataset.del, { method: 'DELETE' }); this.classes(el);
    }));
  },

  async class(el, [id]) {
    closeLive();
    const o = await api(`/api/classes/${id}/overview`);
    const c = o.class;
    el.innerHTML = pageHead(esc(c.name), `${esc(c.subject || '')} · class code <b class="mono">${esc(c.code)}</b>`,
      `<a class="btn" href="#live/${c.id}">${icon('live')} Live monitor</a><a class="btn primary" href="#materials">${icon('plus')} Assign reading</a>`) + `
      <div class="grid g4">${stat('Students', o.totals.students)}${stat('Sessions', o.totals.sessions)}${stat('Avg. speed', o.totals.wpm, 'wpm')}${stat('Avg. focus', o.totals.focus, '%')}</div>
      <div class="grid g2" style="margin-top:1rem">
        <div class="card"><div class="card-head"><h3>Class reading speed by day</h3><span class="muted small">average wpm, last 21 days</span></div><div class="chart"><canvas id="cW"></canvas></div></div>
        <div class="card"><div class="card-head"><h3>Class focus by day</h3><span class="muted small">average %, last 21 days</span></div><div class="chart"><canvas id="cF"></canvas></div></div>
      </div>
      <div class="card" style="margin-top:1rem"><div class="card-head"><h3>Students</h3><span class="muted small">select a student for the full report</span></div>
        ${o.students.length ? `<div class="table-wrap"><table><thead><tr><th>Student</th><th class="num">Sessions</th><th class="num">Speed</th><th>Trend</th><th class="num">Focus</th>
          <th class="num">Re-reading</th><th class="num">Struggle</th><th class="num">Quiz</th><th>Last active</th><th>Status</th></tr></thead><tbody>
          ${o.students.map((s) => `<tr class="click" data-href="#student/${s.id}" tabindex="0"><td><b>${esc(s.name)}</b></td><td class="num">${s.sessions}</td>
            <td class="num">${Math.round(s.wpm)}</td><td>${sparkline(s.spark)}</td><td class="num">${Math.round(s.focus)}%</td><td class="num">${Math.round(s.regression * 100)}%</td>
            <td class="num">${Math.round(s.struggle)}</td><td class="num">${s.quiz == null ? '-' : Math.round(s.quiz) + '%'}</td>
            <td>${s.lastActive ? fmt.ago(s.lastActive) : '-'}</td><td>${flagBadges(s.flags)}</td></tr>`).join('')}</tbody></table></div>`
          : `<div class="empty">${icon('users')}<p>No students yet. Share the code <b class="mono">${esc(c.code)}</b>.</p></div>`}</div>
      <div class="grid g3" style="margin-top:1rem">
        <div class="card"><h3>Assignments</h3>${o.assignments.length ? o.assignments.map((a) => `<div style="margin:.8rem 0"><div class="row spread small"><span>${esc(a.title)}</span><span class="muted">${a.completed}/${a.total}</span></div>
          <div class="progress"><i style="width:${a.total ? (a.completed / a.total) * 100 : 0}%"></i></div></div>`).join('') : '<p class="muted">No readings assigned.</p>'}</div>
        <div class="card"><h3>Class reading behaviour</h3>${stateBars(o.states)}</div>
        <div class="card"><h3>Difficult words in this class</h3>${o.words.length ? `<div class="chips">${o.words.map((w) => `<span class="chip">${esc(w.word)} <b>×${w.count}</b></span>`).join('')}</div>` : '<p class="muted">None yet.</p>'}
          <p class="muted small" style="margin-top:.75rem">Good candidates for a vocabulary lesson.</p></div>
      </div>`;
    const days = o.daily.map((d) => new Date(d.day).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }));
    lineChart($('#cW'), days, o.daily.map((d) => d.wpm), { label: 'Speed', suffix: ' wpm' });
    lineChart($('#cF'), days, o.daily.map((d) => d.focus), { label: 'Focus', suffix: '%', min: 0, max: 100 });
    $$('tr[data-href]', el).forEach((tr) => { tr.onclick = () => (location.hash = tr.dataset.href); tr.onkeydown = (e) => e.key === 'Enter' && tr.onclick(); });
  },

  async student(el, [id]) {
    closeLive();
    const s = await api(`/api/students/${id}`);
    el.innerHTML = pageHead(esc(s.name), `${esc(s.grade || '')} · ${s.classes.map((c) => esc(c.name)).join(', ')}${s.parents.length ? ` · parents: ${s.parents.map(esc).join(', ')}` : ''}`,
      `<button class="btn" onclick="history.back()">${icon('back')} Back</button><button class="btn primary" id="noteBtn">${icon('message')} Send note</button>`) +
      `<div id="an"></div><div class="card" style="margin-top:1rem"><h3>Notes</h3><div id="notes"></div></div>`;
    const loadNotes = async () => {
      const notes = await api(`/api/students/${id}/notes`);
      $('#notes').innerHTML = notes.length ? `<div class="list">${notes.map((n) => `<div class="item" style="align-items:flex-start"><div class="ico">${icon(n.author_role === 'teacher' ? 'board' : 'heart')}</div>
        <div><h4>${esc(n.author)} <span class="muted small">${fmt.ago(n.created_at)}</span></h4><p style="color:var(--ink-2)">${esc(n.text)}</p></div></div>`).join('')}</div>` : '<p class="muted">No notes yet.</p>';
    };
    $('#noteBtn').onclick = () => {
      const m = modal(`<h2>Note to ${esc(s.name)}</h2><p class="muted small">Visible to the student and their linked parents.</p><form><div class="field"><textarea name="text" required placeholder="Encouragement, feedback or advice…"></textarea></div><p class="error"></p>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Send</button></div></form>`);
      onSubmit(m.el.querySelector('form'), async (f) => { await api(`/api/students/${id}/notes`, { method: 'POST', body: f }); m.close(); toast('Note sent'); loadNotes(); });
    };
    await Promise.all([renderStudentAnalytics($('#an'), id), loadNotes()]);
  },

  async materials(el) {
    closeLive();
    const [mats, classes] = await Promise.all([api('/api/materials'), api('/api/classes')]);
    const classOpts = `<option value="">Not assigned (my library)</option>${classes.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}`;
    const levelOpts = '<option value="">Auto (readability)</option><option>Easy</option><option>Medium</option><option>Hard</option>';
    const row = (m, own) => `<div class="item"><div class="ico">${icon(m.kind === 'pdf' ? 'file' : 'book')}</div><div class="grow"><h4>${esc(m.title)}</h4>
      <p>${[m.class_name ? `assigned to ${esc(m.class_name)}` : own ? 'private' : 'built-in library', m.level, m.word_count && `${m.word_count} words`, m.readability != null && `readability ${Math.round(m.readability)}`, m.has_quiz && 'quiz', m.due_at && `due ${fmt.date(m.due_at)}`].filter(Boolean).join(' · ')}</p></div>
      <a class="btn sm" href="/reader?m=${m.id}">${icon('eye')} Preview</a>${own ? `<button class="btn sm ghost danger" data-del="${m.id}">${icon('trash')}</button>` : ''}</div>`;
    el.innerHTML = pageHead('Materials & quizzes', 'Assign texts or PDFs to a class, with an optional comprehension quiz.',
      `<button class="btn" id="pdfBtn">${icon('upload')} Upload PDF</button><button class="btn primary" id="textBtn">${icon('plus')} New text + quiz</button>`) +
      `<div class="card" style="margin-bottom:1rem"><h3>My materials</h3><div class="list">${mats.filter((m) => m.owner_id === user.id).map((m) => row(m, true)).join('') || '<p class="muted">Nothing yet.</p>'}</div></div>
       <div class="card"><h3>Built-in library</h3><p class="muted small">Available to every student.</p><div class="list">${mats.filter((m) => m.owner_id == null).map((m) => row(m, false)).join('')}</div></div>`;
    const reload = () => this.materials(el);
    $$('[data-del]', el).forEach((b) => (b.onclick = async () => { if (confirm('Delete this material?')) { await api('/api/materials/' + b.dataset.del, { method: 'DELETE' }); reload(); } }));

    $('#textBtn').onclick = () => {
      const m = modal(`<h2>New reading</h2><form>
        <div class="field"><label>Title</label><input name="title" required></div>
        <div class="field"><label>Text</label><textarea name="content" rows="8" required placeholder="Paste the passage. Leave a blank line between paragraphs."></textarea></div>
        <div class="form-grid"><div class="field"><label>Assign to class</label><select name="classId">${classOpts}</select></div>
          <div class="field"><label>Level</label><select name="level">${levelOpts}</select></div>
          <div class="field"><label>Due date</label><input type="date" name="due"></div></div>
        <h3 style="margin-top:.5rem">Comprehension quiz <span class="muted small">(optional)</span></h3><div id="qs"></div>
        <button type="button" class="btn sm" id="addQ">${icon('plus')} Add question</button>
        <p class="error"></p><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Save</button></div></form>`, { wide: true });
      let n = 0;
      const addQ = () => {
        const i = n++;
        m.el.querySelector('#qs').insertAdjacentHTML('beforeend', `<div class="card" style="margin-bottom:.75rem;padding:1rem" data-q="${i}">
          <div class="field"><label>Question ${i + 1}</label><input data-text placeholder="Question"></div>
          ${[0, 1, 2, 3].map((j) => `<div class="row" style="margin-bottom:.4rem;flex-wrap:nowrap"><input type="radio" name="ans${i}" value="${j}" ${j === 0 ? 'checked' : ''} style="width:auto" aria-label="Correct answer ${j + 1}"><input data-opt placeholder="Option ${j + 1}${j > 1 ? ' (optional)' : ''}"></div>`).join('')}
          <p class="small muted" style="margin:0">Select the radio button next to the correct answer.</p></div>`);
      };
      m.el.querySelector('#addQ').onclick = addQ;
      onSubmit(m.el.querySelector('form'), async (f) => {
        const questions = $$('[data-q]', m.el).map((q) => {
          const opts = $$('[data-opt]', q).map((o, j) => ({ v: o.value.trim(), j })).filter((o) => o.v);
          const ans = Number($(`input[name=ans${q.dataset.q}]:checked`, q).value);
          return { q: $('[data-text]', q).value.trim(), options: opts.map((o) => o.v), answer: opts.findIndex((o) => o.j === ans) };
        }).filter((q) => q.q);
        if (questions.some((q) => q.answer < 0)) throw new Error('The correct answer must be one of the filled-in options.');
        await api('/api/materials', { method: 'POST', body: { title: f.title, content: f.content, classId: f.classId || null, level: f.level || null, dueAt: f.due ? new Date(f.due + 'T23:59').getTime() : null, questions } });
        m.close(); toast('Reading saved'); reload();
      });
    };

    $('#pdfBtn').onclick = () => {
      const m = modal(`<h2>Upload PDF</h2><form>
        <div class="field"><label>PDF file</label><input type="file" name="file" accept="application/pdf,.pdf" required></div>
        <div class="field"><label>Title</label><input name="title" required></div>
        <div class="form-grid"><div class="field"><label>Assign to class</label><select name="classId">${classOpts}</select></div>
          <div class="field"><label>Level</label><select name="level"><option value="">-</option><option>Easy</option><option>Medium</option><option>Hard</option></select></div>
          <div class="field"><label>Due date</label><input type="date" name="due"></div></div>
        <p class="error"></p><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Upload</button></div></form>`);
      const fileIn = m.el.querySelector('input[type=file]');
      fileIn.onchange = () => { const t = m.el.querySelector('[name=title]'); if (!t.value) t.value = fileIn.files[0]?.name.replace(/\.pdf$/i, '') || ''; };
      onSubmit(m.el.querySelector('form'), async (f) => {
        const file = fileIn.files[0];
        if (!file) throw new Error('Choose a PDF file.');
        if (file.size > 25 * 1024 * 1024) throw new Error('PDF must be under 25 MB.');
        const q = new URLSearchParams({ title: f.title, ...(f.classId && { classId: f.classId }), ...(f.level && { level: f.level }), ...(f.due && { dueAt: new Date(f.due + 'T23:59').getTime() }) });
        await api('/api/materials/pdf?' + q, { method: 'POST', body: file });
        m.close(); toast('PDF uploaded'); reload();
      });
    };
  },

  async live(el, [id]) {
    closeLive();
    const classes = await api('/api/classes');
    const cid = id || classes[0]?.id;
    el.innerHTML = pageHead('Live reading monitor', 'See who is reading right now, their progress and whether they are struggling. Camera video is never shared.',
      classes.length ? `<select id="pick" style="width:auto">${classes.map((c) => `<option value="${c.id}" ${c.id == cid ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : '') +
      `<div id="liveGrid" class="grid g3">${classes.length ? '<div class="empty">Connecting…</div>' : `<div class="card empty">${icon('users')}<p>Create a class first.</p></div>`}</div>`;
    if (!cid) return;
    $('#pick').onchange = (e) => (location.hash = 'live/' + e.target.value);
    es = new EventSource(`/api/live/stream?classId=${cid}&token=${encodeURIComponent(session.token)}`);
    es.onmessage = (e) => {
      const list = JSON.parse(e.data);
      const grid = $('#liveGrid');
      if (!grid) return closeLive();
      const on = list.filter((s) => s.online);
      grid.innerHTML = list.length ? list.sort((a, b) => b.online - a.online).map((s) => s.online ? `
        <div class="card" style="border-left:4px solid ${s.paused || s.state === 'struggling' || s.state === 'zoning_out' ? 'var(--bad)' : 'var(--ok)'}">
          <div class="card-head"><h3>${esc(s.name)}</h3>${s.paused ? `<span class="badge bad">Paused</span>` : stateTag(s.state)}</div>
          ${s.paused ? `<p class="small" style="margin:-.4rem 0 .6rem;color:var(--bad)"><b>${PAUSED[s.paused]}</b></p>` : ''}
          <p class="small muted" style="margin:-.5rem 0 .6rem">${esc(s.title)} · ${{ gaze: 'eye tracking', voice: 'reading aloud' }[s.mode] || 'pointer'}</p>
          <div class="progress"><i style="width:${s.progress}%"></i></div>
          <div class="row spread small" style="margin-top:.6rem"><span>${s.progress}% done</span><span>${s.wpm} wpm</span><span>focus ${s.focus}%</span></div>
          <p class="small" style="margin:.5rem 0 0">${s.word ? `Reading: <b>${esc(s.word)}</b>` : ''}${s.alerts ? ` · <span class="badge warn">${s.alerts} help prompts</span>` : ''}${s.violations ? ` · <span class="badge bad">${s.violations} interruption${s.violations === 1 ? '' : 's'}</span>` : ''}</p>
        </div>` : `<div class="card" style="opacity:.6"><div class="card-head"><h3>${esc(s.name)}</h3><span class="badge">offline</span></div><p class="small muted">Not reading right now.</p></div>`).join('')
        : `<div class="card empty">${icon('users')}<p>No students in this class yet.</p></div>`;
      grid.insertAdjacentHTML('afterbegin', `<p class="muted small" style="grid-column:1/-1;margin:0">${on.length} of ${list.length} students reading now · updates every 2 seconds</p>`);
    };
    es.onerror = () => { if ($('#liveGrid') && es?.readyState === 2) $('#liveGrid').innerHTML = '<div class="card empty">Connection lost. Refresh to retry.</div>'; };
  },

  async meetings(el) {
    closeLive();
    const [meets, classes, mats] = await Promise.all([api('/api/meetings'), api('/api/classes'), api('/api/materials')]);
    el.innerHTML = pageHead('Online classes', 'Video lessons with an integrated reading activity and live monitoring.', `<button class="btn primary" id="newM">${icon('plus')} Schedule class</button>`) +
      `<div class="card">${meets.length ? `<div class="list">${meets.map((m) => `<div class="item"><div class="ico">${icon('video')}</div><div class="grow"><h4>${esc(m.title)}</h4>
        <p>${esc(m.class_name)} · ${fmt.dateTime(m.starts_at)} · ${m.duration_min} min${m.material_title ? ` · reading: ${esc(m.material_title)}` : ''}</p></div>
        <span class="badge">${fmt.ago(m.starts_at)}</span><a class="btn sm primary" href="/classroom?id=${m.id}">Start</a><button class="btn sm ghost danger" data-del="${m.id}">${icon('trash')}</button></div>`).join('')}</div>`
        : `<div class="empty">${icon('video')}<p>No online classes scheduled.</p></div>`}</div>`;
    $$('[data-del]', el).forEach((b) => (b.onclick = async () => { if (confirm('Cancel this online class?')) { await api('/api/meetings/' + b.dataset.del, { method: 'DELETE' }); this.meetings(el); } }));
    $('#newM').onclick = () => {
      if (!classes.length) return toast('Create a class first.', true);
      const soon = new Date(Date.now() + 3600000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      const m = modal(`<h2>Schedule online class</h2><form>
        <div class="field"><label>Title</label><input name="title" required placeholder="Guided reading session"></div>
        <div class="form-grid"><div class="field"><label>Class</label><select name="classId">${classes.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
          <div class="field"><label>Starts</label><input type="datetime-local" name="start" value="${soon}" required></div>
          <div class="field"><label>Duration (min)</label><input type="number" name="durationMin" value="45" min="5" max="480"></div></div>
        <div class="field"><label>Reading activity <span class="muted">(optional)</span></label><select name="materialId"><option value="">None</option>${mats.filter((x) => x.kind === 'text' || x.owner_id === user.id).map((x) => `<option value="${x.id}">${esc(x.title)}</option>`).join('')}</select></div>
        <div class="field"><label>Meeting link <span class="muted">(optional - a free Jitsi room is created if empty; Zoom/Meet links work too)</span></label><input name="url" placeholder="https://"></div>
        <p class="error"></p><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Schedule</button></div></form>`);
      onSubmit(m.el.querySelector('form'), async (f) => {
        await api(`/api/classes/${f.classId}/meetings`, { method: 'POST', body: { title: f.title, startsAt: new Date(f.start).getTime(), durationMin: Number(f.durationMin), materialId: f.materialId || null, url: f.url || null } });
        m.close(); toast('Online class scheduled'); this.meetings(el);
      });
    };
  },
}, view);
