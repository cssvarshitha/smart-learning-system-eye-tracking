// Student dashboard: overview & insights, reading library, classes & online classes, word bank, notes, profile.
import { api, requireUser, shell, router, pageHead, esc, fmt, icon, toast, modal, onSubmit, $, $$ } from './api.js';
import { renderStudentAnalytics } from './charts.js';

const user = requireUser('student');
const view = shell(user, [
  ['overview', 'Overview', 'home'], ['read', 'Reading library', 'book'], ['classes', 'Classes', 'video'],
  ['words', 'Word bank', 'bookmark'], ['notes', 'Messages', 'message'], ['profile', 'Profile', 'user'],
]);

const levelBadge = (l) => (l ? `<span class="badge ${l === 'Easy' ? 'ok' : l === 'Hard' ? 'bad' : 'warn'}">${esc(l)}</span>` : '');
const due = (t) => (t ? `<span class="badge ${t < Date.now() ? 'bad' : t - Date.now() < 2 * 864e5 ? 'warn' : ''}">${icon('clock').replace('<svg', '<svg style="width:12px"')} due ${fmt.ago(t)}</span>` : '');

function meetingItem(m) {
  const live = m.starts_at <= Date.now() + 10 * 60000 && Date.now() < m.starts_at + m.duration_min * 60000;
  return `<div class="item"><div class="ico">${icon('video')}</div><div class="grow"><h4>${esc(m.title)}</h4>
    <p>${esc(m.class_name)} · ${fmt.dateTime(m.starts_at)} · ${m.duration_min} min${m.material_title ? ` · reading: ${esc(m.material_title)}` : ''}</p></div>
    ${live ? '<span class="badge bad">LIVE</span>' : `<span class="badge">${fmt.ago(m.starts_at)}</span>`}
    <a class="btn sm ${live ? 'primary' : ''}" href="/classroom?id=${m.id}">Join</a></div>`;
}

router({
  async overview(el) {
    const [mats, meets] = await Promise.all([api('/api/materials'), api('/api/meetings')]);
    const todo = mats.filter((m) => m.class_id && !m.reads);
    el.innerHTML = pageHead(`Hi ${esc(user.name.split(' ')[0])} 👋`, 'Your reading progress, insights and what to read next.',
      `<a class="btn primary" href="/reader">${icon('eye')} Start reading</a>`) +
      `<div class="grid g2" style="margin-bottom:1rem">
        <div class="card"><div class="card-head"><h3>To do</h3><a href="#read" class="small">Library →</a></div>
          ${todo.length ? `<div class="list">${todo.slice(0, 4).map((m) => `<div class="item"><div class="ico">${icon(m.kind === 'pdf' ? 'file' : 'book')}</div>
            <div class="grow"><h4>${esc(m.title)}</h4><p>${esc(m.class_name)} ${levelBadge(m.level)} ${due(m.due_at)}</p></div>
            <a class="btn sm primary" href="/reader?m=${m.id}">${icon('play')} Read</a></div>`).join('')}</div>` : '<p class="muted">All assignments done. Great work!</p>'}</div>
        <div class="card"><div class="card-head"><h3>Online classes</h3><a href="#classes" class="small">All classes →</a></div>
          ${meets.length ? `<div class="list">${meets.slice(0, 3).map(meetingItem).join('')}</div>` : '<p class="muted">No upcoming online classes.</p>'}</div>
      </div><div id="analytics"></div>`;
    await renderStudentAnalytics($('#analytics'), user.id, { you: true });
  },

  async read(el) {
    const mats = await api('/api/materials');
    const group = (title, list, opts = {}) => `<div class="card" style="margin-bottom:1rem"><div class="card-head"><h3>${title}</h3><span class="muted small">${list.length} item(s)</span></div>
      ${list.length ? `<div class="list">${list.map((m) => `<div class="item"><div class="ico">${icon(m.kind === 'pdf' ? 'file' : 'book')}</div>
        <div class="grow"><h4>${esc(m.title)}</h4><p>${[m.class_name && esc(m.class_name), m.word_count && `${m.word_count} words`, m.has_quiz ? 'quiz' : '', m.reads ? `read ${m.reads}×` : ''].filter(Boolean).join(' · ')}
        ${levelBadge(m.level)} ${opts.due ? due(m.due_at) : ''}</p></div>
        ${opts.own ? `<button class="btn sm ghost danger" data-del="${m.id}" aria-label="Delete">${icon('trash')}</button>` : ''}
        <a class="btn sm ${m.reads ? '' : 'primary'}" href="/reader?m=${m.id}">${icon('play')} ${m.reads ? 'Read again' : 'Read'}</a></div>`).join('')}</div>` : `<p class="muted">${opts.empty || 'Nothing here yet.'}</p>`}</div>`;
    el.innerHTML = pageHead('Reading library', 'Assigned readings, the built-in library and your own texts.',
      `<a class="btn primary" href="/reader">${icon('upload')} Read your own text / PDF</a>`) +
      group('Assigned by your teachers', mats.filter((m) => m.class_id), { due: true, empty: 'Join a class to get assignments.' }) +
      group('Library', mats.filter((m) => m.owner_id == null)) +
      group('My texts', mats.filter((m) => m.owner_id === user.id && !m.class_id), { own: true, empty: 'Open the reader and tick "Save to my library" to keep your own texts here.' });
    $$('[data-del]', el).forEach((b) => (b.onclick = async () => {
      if (!confirm('Delete this text from your library?')) return;
      await api('/api/materials/' + b.dataset.del, { method: 'DELETE' });
      toast('Deleted'); this.read(el);
    }));
  },

  async classes(el) {
    const [classes, meets] = await Promise.all([api('/api/classes'), api('/api/meetings')]);
    el.innerHTML = pageHead('Classes', 'Join a class with the code from your teacher.') + `
      <div class="grid g2">
        <div class="card"><div class="card-head"><h3>Join a class</h3></div>
          <form id="join" class="row"><input name="code" placeholder="Class code, e.g. ENG8RD" required style="text-transform:uppercase;max-width:220px" aria-label="Class code">
          <button class="btn primary" type="submit">Join</button><p class="error" style="width:100%;margin:0"></p></form>
          <h3 style="margin-top:1.25rem">My classes</h3>
          ${classes.length ? `<div class="list">${classes.map((c) => `<div class="item"><div class="ico">${icon('users')}</div><div class="grow"><h4>${esc(c.name)}</h4><p>${esc(c.subject || '')} · ${esc(c.teacher)}</p></div>
            <button class="btn sm ghost danger" data-leave="${c.id}">Leave</button></div>`).join('')}</div>` : '<p class="muted">You have not joined any classes yet.</p>'}
        </div>
        <div class="card"><div class="card-head"><h3>Online classes</h3></div>
          ${meets.length ? `<div class="list">${meets.map(meetingItem).join('')}</div>` : '<p class="muted">No upcoming online classes.</p>'}
          <p class="muted small" style="margin-top:1rem">During an online class your teacher can see your live reading progress and focus (never your camera).</p></div>
      </div>`;
    onSubmit($('#join'), async (f) => { const c = await api('/api/classes/join', { method: 'POST', body: f }); toast(`Joined ${c.name}`); this.classes(el); });
    $$('[data-leave]', el).forEach((b) => (b.onclick = async () => {
      if (!confirm('Leave this class?')) return;
      await api(`/api/classes/${b.dataset.leave}/students/${user.id}`, { method: 'DELETE' });
      this.classes(el);
    }));
  },

  async words(el) {
    const a = await api(`/api/students/${user.id}/analytics`);
    el.innerHTML = pageHead('Word bank', 'Words where your eyes paused for a long time or kept coming back. Review them to read faster next time.') +
      `<div class="card">${a.wordBank.length ? `<div class="table-wrap"><table><thead><tr><th>Word</th><th class="num">Sessions</th><th class="num">Time looking</th><th></th></tr></thead><tbody>
        ${a.wordBank.map((w) => `<tr><td><b>${esc(w.word)}</b></td><td class="num">${w.count}</td><td class="num">${(w.dwell / 1000).toFixed(1)}s</td>
        <td class="num"><button class="btn sm" data-say="${esc(w.word)}">${icon('volume')} Hear</button> <button class="btn sm" data-def="${esc(w.word)}">Meaning</button></td></tr>`).join('')}
        </tbody></table></div>` : `<div class="empty">${icon('bookmark')}<p>No difficult words yet. They are collected automatically while you read.</p></div>`}</div>`;
    $$('[data-say]', el).forEach((b) => (b.onclick = () => { speechSynthesis.cancel(); speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(b.dataset.say), { rate: 0.85 })); }));
    $$('[data-def]', el).forEach((b) => (b.onclick = async () => {
      const m = modal(`<h2>${esc(b.dataset.def)}</h2><div id="defBody" class="muted">Looking up…</div><div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" data-close>Close</button></div>`);
      try {
        const r = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(b.dataset.def));
        const data = r.ok ? await r.json() : [];
        const meanings = data[0]?.meanings || [];
        m.el.querySelector('#defBody').innerHTML = meanings.length ? meanings.slice(0, 3).map((mn) => `<p><i>${esc(mn.partOfSpeech)}</i> - ${esc(mn.definitions[0]?.definition)}</p>`).join('') : 'No definition found.';
      } catch { m.el.querySelector('#defBody').textContent = 'Could not reach the dictionary (offline?).'; }
    }));
  },

  async notes(el) {
    const notes = await api(`/api/students/${user.id}/notes`);
    el.innerHTML = pageHead('Messages', 'Notes from your teachers and parents.') +
      `<div class="card">${notes.length ? `<div class="list">${notes.map((n) => `<div class="item" style="align-items:flex-start"><div class="ico">${icon(n.author_role === 'teacher' ? 'board' : 'heart')}</div>
        <div><h4>${esc(n.author)} <span class="badge">${n.author_role}</span> <span class="muted small">${fmt.ago(n.created_at)}</span></h4><p style="color:var(--ink-2);font-size:.93rem">${esc(n.text)}</p></div></div>`).join('')}</div>`
        : `<div class="empty">${icon('message')}<p>No messages yet.</p></div>`}</div>`;
  },

  async profile(el) {
    const me = await api(`/api/students/${user.id}`);
    el.innerHTML = pageHead('Profile') + `<div class="grid g2">
      <div class="card"><h3>Parent link code</h3><p class="muted">Share this code with your parent or guardian so they can follow your progress.</p>
        <div class="code-box">${esc(me.link_code)}</div>
        <p class="small muted" style="margin-top:1rem">Linked parents: ${me.parents.length ? me.parents.map(esc).join(', ') : 'none yet'}</p></div>
      <div class="card"><h3>Account</h3><p><b>${esc(me.name)}</b><br><span class="muted">${esc(me.email)}</span></p>
        <p>${me.grade ? esc(me.grade) + ' · ' : ''}member since ${fmt.date(me.created_at)}</p>
        <p class="muted small">Classes: ${me.classes.map((c) => esc(c.name)).join(', ') || 'none'}</p>
        <button class="btn" id="resetCal">${icon('target')} Reset saved eye-tracking calibration</button></div></div>`;
    $('#resetCal').onclick = () => {
      try { localStorage.removeItem('gl_gaze_model_v3'); localStorage.removeItem('gl_gaze_model_v2'); localStorage.removeItem('gl_gaze_model'); localStorage.removeItem('gl_pref_calib'); } catch { /* ignore */ }
      toast('Calibration reset. You will do a full calibration next time.');
    };
  },
}, view);
