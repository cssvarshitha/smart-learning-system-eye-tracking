// Parent dashboard: linked children, each child's progress/insights, notes, class schedule.
import { api, requireUser, shell, router, pageHead, esc, fmt, icon, toast, modal, onSubmit, $, $$ } from './api.js';
import { renderStudentAnalytics, stat } from './charts.js';

const user = requireUser('parent');
const view = shell(user, [['overview', 'My children', 'heart'], ['schedule', 'Class schedule', 'calendar']]);

router({
  async overview(el) {
    const kids = await api('/api/children');
    el.innerHTML = pageHead(`Hello, ${esc(user.name.split(' ')[0])}`, "Follow your child's reading progress, focus and learning insights.",
      `<button class="btn primary" id="linkBtn">${icon('link')} Link a child</button>`) +
      (kids.length ? `<div class="grid g2">${kids.map((k) => `<div class="card">
        <div class="card-head"><h3>${esc(k.name)}</h3><span class="muted small">${esc(k.grade || '')}</span></div>
        <div class="grid g3" style="gap:.6rem">
          ${stat('Sessions', k.totals.sessions)}${stat('Avg. speed', Math.round(k.totals.wpm), 'wpm')}${stat('Avg. focus', Math.round(k.totals.focus), '%')}
        </div>
        <p class="small muted" style="margin:.8rem 0">${k.totals.lastActive ? `Last read ${fmt.ago(k.totals.lastActive)}` : 'Has not read yet'}${k.totals.streak ? ` · ${k.totals.streak}-day streak 🔥` : ''}
          ${k.classes.length ? `<br>Classes: ${k.classes.map((c) => `${esc(c.name)} (${esc(c.teacher)})`).join(', ')}` : ''}</p>
        <div class="row"><a class="btn primary sm" href="#child/${k.id}">View full progress</a><button class="btn sm ghost danger" data-unlink="${k.id}">Unlink</button></div>
      </div>`).join('')}</div>`
        : `<div class="card empty">${icon('heart')}<h3>Link your child's account</h3><p>Ask your child for the <b>link code</b> on their Profile page (it looks like STU-AB12CD).</p>
           <button class="btn primary" id="linkBtn2">${icon('link')} Link a child</button></div>`);
    const link = () => {
      const m = modal(`<h2>Link a child</h2><p class="muted">Enter the link code from your child's profile page.</p><form>
        <div class="field"><label>Link code</label><input name="code" required placeholder="STU-XXXXXX" style="text-transform:uppercase"></div><p class="error"></p>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Link</button></div></form>`);
      onSubmit(m.el.querySelector('form'), async (f) => { const s = await api('/api/children/link', { method: 'POST', body: f }); m.close(); toast(`${s.name} linked`); this.overview(el); });
    };
    $('#linkBtn').onclick = link;
    if ($('#linkBtn2')) $('#linkBtn2').onclick = link;
    $$('[data-unlink]', el).forEach((b) => (b.onclick = async () => {
      if (!confirm('Unlink this child from your account?')) return;
      await api('/api/children/' + b.dataset.unlink, { method: 'DELETE' }); this.overview(el);
    }));
  },

  async child(el, [id]) {
    const s = await api(`/api/students/${id}`);
    el.innerHTML = pageHead(`${esc(s.name)}'s progress`, `${esc(s.grade || '')}${s.classes.length ? ' · ' + s.classes.map((c) => `${esc(c.name)} with ${esc(c.teacher)}`).join(', ') : ''}`,
      `<a class="btn" href="#overview">${icon('back')} All children</a><button class="btn primary" id="noteBtn">${icon('message')} Send encouragement</button>`) +
      `<div id="an"></div><div class="card" style="margin-top:1rem"><h3>Notes from teachers & family</h3><div id="notes"></div></div>`;
    const loadNotes = async () => {
      const notes = await api(`/api/students/${id}/notes`);
      $('#notes').innerHTML = notes.length ? `<div class="list">${notes.map((n) => `<div class="item" style="align-items:flex-start"><div class="ico">${icon(n.author_role === 'teacher' ? 'board' : 'heart')}</div>
        <div><h4>${esc(n.author)} <span class="badge">${n.author_role}</span> <span class="muted small">${fmt.ago(n.created_at)}</span></h4><p style="color:var(--ink-2)">${esc(n.text)}</p></div></div>`).join('')}</div>` : '<p class="muted">No notes yet.</p>';
    };
    $('#noteBtn').onclick = () => {
      const m = modal(`<h2>Message for ${esc(s.name)}</h2><p class="muted small">Your child and their teachers will see this note.</p><form>
        <div class="field"><textarea name="text" required placeholder="Well done on reading every day this week!"></textarea></div><p class="error"></p>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Send</button></div></form>`);
      onSubmit(m.el.querySelector('form'), async (f) => { await api(`/api/students/${id}/notes`, { method: 'POST', body: f }); m.close(); toast('Sent'); loadNotes(); });
    };
    await Promise.all([renderStudentAnalytics($('#an'), id), loadNotes()]);
  },

  async schedule(el) {
    const meets = await api('/api/meetings');
    el.innerHTML = pageHead('Class schedule', "Upcoming online classes for your children's classes.") +
      `<div class="card">${meets.length ? `<div class="list">${meets.map((m) => `<div class="item"><div class="ico">${icon('video')}</div><div class="grow"><h4>${esc(m.title)}</h4>
        <p>${esc(m.class_name)} with ${esc(m.teacher)} · ${fmt.dateTime(m.starts_at)} · ${m.duration_min} min</p></div><span class="badge">${fmt.ago(m.starts_at)}</span></div>`).join('')}</div>`
        : `<div class="empty">${icon('calendar')}<p>No upcoming online classes.</p></div>`}</div>`;
  },
}, view);
