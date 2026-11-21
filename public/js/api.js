// Shared client helpers: API calls, auth guard, app shell, router, small UI utilities.

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } },
};
export const session = {
  get token() { return store.get('gl_token'); },
  get user() { try { return JSON.parse(store.get('gl_user')); } catch { return null; } },
  set(token, user) { store.set('gl_token', token); store.set('gl_user', JSON.stringify(user)); },
  clear() { store.set('gl_token', null); store.set('gl_user', null); },
};
export const prefs = {
  get(k, d) { try { return JSON.parse(store.get('gl_pref_' + k)) ?? d; } catch { return d; } },
  set(k, v) { store.set('gl_pref_' + k, JSON.stringify(v)); },
};

export async function api(path, { method = 'GET', body, raw = false } = {}) {
  const headers = {};
  if (session.token) headers.Authorization = 'Bearer ' + session.token;
  let payload;
  if (body instanceof Blob || body instanceof ArrayBuffer) { payload = body; headers['Content-Type'] = 'application/pdf'; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(path, { method, headers, body: payload });
  if (res.status === 401 && !path.startsWith('/api/auth')) {
    session.clear();
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
    throw new Error('Session expired');
  }
  if (raw) { if (!res.ok) throw new Error(`Request failed (${res.status})`); return res; }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export const home = (role) => ({ student: '/student', teacher: '/teacher', parent: '/parent' })[role] || '/';

export function requireUser(...roles) {
  const u = session.user;
  if (!u || !session.token) location.replace('/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash));
  else if (roles.length && !roles.includes(u.role)) location.replace(home(u.role));
  else return u;
  // Stop the page script while the browser navigates away, without logging an uncaught error.
  addEventListener('error', (e) => e.message?.includes('redirecting') && e.preventDefault());
  throw new Error('redirecting');
}

export async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* already logged out */ }
  session.clear();
  location.href = '/';
}

// ---------- small UI utilities ----------
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function toast(msg, bad = false) {
  let box = $('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; box.setAttribute('aria-live', 'polite'); document.body.append(box); }
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '');
  t.textContent = msg;
  box.append(t);
  setTimeout(() => t.remove(), 3800);
}

export function modal(html, { wide = false, onClose } = {}) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.append(bg);
  const key = (e) => e.key === 'Escape' && close();
  const close = () => { bg.remove(); document.removeEventListener('keydown', key); onClose?.(); };
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', key);
  setTimeout(() => $('input, select, textarea', bg)?.focus(), 30);
  return { el: bg.firstElementChild, close };
}

// Wires a <form> to an async handler with error display + busy state.
export function onSubmit(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', form), err = $('.error', form);
    if (err) err.textContent = '';
    btn && (btn.disabled = true);
    try { await handler(Object.fromEntries(new FormData(form)), form); }
    catch (ex) { if (err) err.textContent = ex.message; else toast(ex.message, true); }
    finally { btn && (btn.disabled = false); }
  });
}

export const fmt = {
  date: (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
  dateTime: (t) => new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }),
  dur: (s) => (s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`),
  mins: (m) => (m < 60 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`),
  ago(t) {
    const s = (Date.now() - t) / 1000;
    if (s < 0) { const m = -s / 60; return m < 60 ? `in ${Math.round(m)} min` : m < 1440 ? `in ${Math.round(m / 60)} h` : `in ${Math.round(m / 1440)} days`; }
    return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
  },
};

export const STATE_LABEL = { focused: 'Focused', skimming: 'Skimming', struggling: 'Struggling', overloaded: 'Overloaded', zoning_out: 'Zoning out' };
export const stateTag = (s) => `<span class="state st-${esc(s)}">${STATE_LABEL[s] || esc(s)}</span>`;

// ---------- icons (Lucide-style strokes) ----------
const P = {
  home: '<path d="M3 10.5 12 3l9 7.5V21a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>',
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  chart: '<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/>',
  bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  video: '<path d="m22 8-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  play: '<path d="m6 3 14 9-14 9z"/>',
  trash: '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>',
  sparkles: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 17v4M17 19h4"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  live: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49M7.76 16.24a6 6 0 0 1 0-8.49M19.07 4.93a10 10 0 0 1 0 14.14M4.93 19.07a10 10 0 0 1 0-14.14"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  crosshair: '<circle cx="12" cy="12" r="10"/><path d="M22 12h-4M6 12H2M12 6V2M12 22v-4"/>',
  mouse: '<rect x="5" y="2" width="14" height="20" rx="7"/><path d="M12 6v4"/>',
  cap: '<path d="M22 10 12 5 2 10l10 5 10-5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/>',
  heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8z"/>',
  board: '<path d="M2 3h20M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3M7 21l5-5 5 5"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  phone: '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
};
export const icon = (n, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n] || ''}</svg>`;
export const LOGO = '<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#0f6e66"/><path d="M5 16s4-7 11-7 11 7 11 7-4 7-11 7S5 16 5 16z" fill="none" stroke="#fff" stroke-width="2"/><circle cx="16" cy="16" r="3.6" fill="#ffe08a"/><path d="M11 26h10" stroke="#ffe08a" stroke-width="2" stroke-linecap="round"/></svg>';

// ---------- dashboard shell + hash router ----------
export function shell(user, items) {
  const roleLabel = { student: 'Student', teacher: 'Teacher', parent: 'Parent' }[user.role];
  document.body.innerHTML = `
    <div class="topbar"><a class="brand" href="/">${LOGO}GazeLearn</a><button class="btn ghost sm" id="menuBtn" aria-label="Menu">${icon('menu')}</button></div>
    <div class="shell">
      <aside class="side" id="side">
        <a class="brand" href="/">${LOGO}GazeLearn</a>
        <nav class="nav">${items.map(([hash, label, ic]) => `<a href="#${hash}" data-hash="${hash}">${icon(ic)}${label}</a>`).join('')}</nav>
        <div class="me"><b>${esc(user.name)}</b><span class="muted">${roleLabel} · ${esc(user.email)}</span>
          <button class="btn ghost sm" id="logoutBtn" style="margin-top:.6rem;padding-left:0">${icon('logout')} Log out</button></div>
      </aside>
      <main class="main" id="view"></main>
    </div>`;
  $('#logoutBtn').onclick = logout;
  $('#menuBtn').onclick = () => $('#side').classList.toggle('open');
  return $('#view');
}

export function router(routes, view) {
  const go = async () => {
    const [key, ...args] = (location.hash.slice(1) || Object.keys(routes)[0]).split('/');
    $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.hash === key));
    $('#side')?.classList.remove('open');
    view.innerHTML = '<div class="empty">Loading…</div>';
    try { await routes[key in routes ? key : Object.keys(routes)[0]](view, args); } // method call keeps `this` = routes
    catch (e) { if (e.message !== 'Session expired') view.innerHTML = `<div class="card empty">${icon('alert')}<p>${esc(e.message)}</p></div>`; }
    window.scrollTo(0, 0);
  };
  addEventListener('hashchange', go);
  go();
  return go;
}

export const pageHead = (title, sub = '', actions = '') =>
  `<div class="page-head"><div><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div><div class="row">${actions}</div></div>`;

// PWA: make the app installable on desktop, tablets and phones.
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('/sw.js').catch(() => {});
