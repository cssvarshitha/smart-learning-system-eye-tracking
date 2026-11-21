// Homepage: content grids + a live demo that runs the real gaze engine on noisy (webcam-like) input.
import { session, home, icon, LOGO, esc, $ } from './api.js';
import { GazeSmoother, WordTracker } from './gaze/engine.js';

$('#brand').innerHTML = LOGO + 'GazeLearn';
if (session.user) $('#navCta').innerHTML = `<a class="btn primary" href="${home(session.user.role)}">Open my dashboard</a>`;

$('#trust').innerHTML = [['monitor', 'Any laptop webcam'], ['shield', 'Video never leaves the device'], ['phone', 'Web, desktop & mobile']]
  .map(([i, t]) => `<span>${icon(i)}${t}</span>`).join('');

const FEATURES = [
  ['eye', 'Word-level eye tracking', 'Identifies the exact word being read in real time, with a reading-aware model that keeps the pointer on the right line.'],
  ['crosshair', 'Moving pointer & highlight', 'A smooth pointer sits under the current word while it is highlighted, so readers never lose their place.'],
  ['file', 'PDFs & any text', 'Assignments, the built-in library, pasted text or PDFs, in reflowed reading view or original page layout.'],
  ['sparkles', 'Smart assistance', 'Definitions and pronunciation for hard words, read-aloud with word highlighting, and AI explanations for tough passages.'],
  ['alert', 'Struggle detection', 'Long fixations, repeated re-reading and slow progress are detected live and compared with each reader’s own baseline.'],
  ['target', 'Focus monitoring', 'Knows when eyes leave the text or the face leaves the camera, marks the place, and measures overall focus.'],
  ['chart', 'Dashboards for every role', 'Speed, focus, re-reading, comprehension and trends for students, class-level insight for teachers, progress for parents.'],
  ['video', 'Online classes', 'Scheduled video lessons with an attached reading activity and a live monitor of every student’s progress.'],
  ['check', 'Quizzes & recommendations', 'Comprehension quizzes graded on the server, a personal word bank, and reading suggestions matched to each student.'],
];
$('#featureGrid').innerHTML = FEATURES.map(([i, t, d]) => `<div class="feature">${icon(i)}<h3>${t}</h3><p>${d}</p></div>`).join('');

const AUD = [
  ['cap', 'Students', ['Read with a pointer that follows your eyes', 'Instant help with hard words and sentences', 'Your speed, focus and progress over time', 'A personal word bank and reading suggestions'], 'student'],
  ['board', 'Teachers', ['Create classes and share a join code', 'Assign texts, PDFs and comprehension quizzes', 'See who is struggling, and exactly where', 'Monitor reading live during online classes'], 'teacher'],
  ['heart', 'Parents', ["Link to your child's account with their code", 'Follow reading time, speed and focus', 'See difficult words and learning progress', 'Send encouragement and read teacher notes'], 'parent'],
];
$('#audGrid').innerHTML = AUD.map(([i, t, items, role]) => `<div class="card">${icon(i)}<h3>For ${t.toLowerCase()}</h3>
  <ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><a class="btn" href="/login?mode=signup&role=${role}">Sign up as a ${t.slice(0, -1).toLowerCase()}</a></div>`).join('');

const PLAT = [
  ['monitor', 'Web browser', 'Runs in Chrome, Edge and Firefox on any laptop or desktop with a webcam. This is where eye tracking is most accurate.'],
  ['zap', 'Desktop app', 'Install it as an app from the browser, or use the Electron desktop build with its own window and camera access.'],
  ['phone', 'Tablets & phones', 'Fully responsive and installable. Touch-pointer mode is recommended; webcam tracking is available but experimental.'],
];
$('#platGrid').innerHTML = PLAT.map(([i, t, d]) => `<div class="card">${icon(i)}<h3>${t}</h3><p>${d}</p></div>`).join('');

// ---------- live demo ----------
const box = $('#demoText');
const words = box.textContent.trim().split(/\s+/);
box.textContent = '';
const spans = words.map((w) => { const s = document.createElement('span'); s.className = 'w'; s.textContent = w; box.append(s, ' '); return s; });
const ptr = Object.assign(document.createElement('div'), { className: 'demo-ptr' });
const raw = Object.assign(document.createElement('div'), { className: 'demo-raw' });
box.append(raw, ptr);

const tracker = new WordTracker({ sigmaX: 105, sigmaY: 95 });
const smoother = new GazeSmoother();
let layout = [];
const measure = () => {
  const b = box.getBoundingClientRect();
  layout = spans.map((s) => { const r = s.getBoundingClientRect(); return { x: r.left - b.left, y: r.top - b.top, w: r.width, h: r.height }; });
  tracker.setLayout(layout);
};
new ResizeObserver(measure).observe(box);
document.fonts?.ready.then(measure);

const gauss = () => Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random());
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
let mouse = null, lastMouse = 0, cur = -1, visible = true, t = 0;
let sim = { i: 0, until: 0 }, drift = { x: 0, y: 0 }, target = null, pos = null;

box.addEventListener('mousemove', (e) => { const b = box.getBoundingClientRect(); mouse = { x: e.clientX - b.left, y: e.clientY - b.top }; lastMouse = performance.now(); });
box.addEventListener('mouseleave', () => (mouse = null));
new IntersectionObserver(([e]) => (visible = e.isIntersecting)).observe(box);

function trueGaze(now) {
  if (mouse && now - lastMouse < 2500) { $('#demoMode').textContent = 'Your mouse + simulated webcam noise'; return mouse; }
  $('#demoMode').textContent = 'Simulated reader';
  if (reduce || !layout.length) return null;
  if (now > sim.until) { // next fixation: mostly forward, sometimes a regression, loop at the end
    sim.i = Math.random() < 0.08 && sim.i > 3 ? sim.i - 2 : (sim.i + 1) % words.length;
    sim.until = now + 200 + words[sim.i].length * 22 + Math.random() * 150;
  }
  const w = layout[sim.i];
  return { x: w.x + w.w * 0.45, y: w.y + w.h / 2 };
}

setInterval(() => {
  if (!visible || !layout.length) return;
  const now = performance.now();
  const g = trueGaze(now);
  if (!g) return;
  drift = { x: Math.max(-25, Math.min(25, drift.x + gauss() * 1.5)), y: Math.max(-25, Math.min(25, drift.y + gauss() * 1.5)) };
  const r = { x: g.x + drift.x + gauss() * 38, y: g.y + drift.y + gauss() * 38 }; // webcam-like error
  raw.style.transform = `translate(${r.x}px, ${r.y}px)`;
  const f = smoother.push(r.x, r.y, (t += 33));
  const res = tracker.update(f.x, f.y, 33);
  if (res.onText && res.index !== cur && res.index >= 0) {
    spans[cur]?.classList.replace('cur', 'read');
    cur = res.index;
    if (cur === 0) spans.forEach((s) => s.classList.remove('read'));
    spans[cur].classList.add('cur');
    const w = layout[cur];
    target = { x: w.x + w.w / 2, y: w.y + w.h + 4 };
    pos ||= { ...target };
  }
}, 33);

(function frame() {
  if (target) {
    pos.x += (target.x - pos.x) * 0.3;
    pos.y += (target.y - pos.y) * 0.3;
    ptr.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
  }
  requestAnimationFrame(frame);
})();
