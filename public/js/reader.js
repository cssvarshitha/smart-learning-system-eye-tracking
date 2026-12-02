// Student reader: renders text/PDF as word spans, maps gaze (or pointer) to the exact word,
// drives the moving pointer + highlight, records the session and offers smart assistance.
import { api, requireUser, home, esc, toast, modal, icon, prefs, fmt, $, $$, stateTag } from './api.js';
import { GazeSmoother, WordTracker, GAZE_TRACKER, tokenize, cleanWord } from './gaze/engine.js';
import { SessionRecorder } from './gaze/metrics.js';
import * as eye from './gaze/tracker.js';
import { follow, indexText, readingScore, restarts, voiceStruggle, fluency, CLEAR } from './speech.js';

const user = requireUser();
const isStudent = user.role === 'student';
const params = new URLSearchParams(location.search);
const MAX_PAGES = 60;
// Class mode: the reading was opened from an online class. No forced full screen (the class video sits
// beside it); the focus rules only apply while the teacher has started reading time.
const MEETING = isStudent ? params.get('meeting') : null;
const DEFAULTS = { fontSize: 26, lineHeight: 2.1, width: 860, font: 'atkinson', theme: 'light', highlight: true, pointer: true, trail: true, ruler: false,
  gazeDot: false, autoScroll: true, assist: true, preview: true, noise: false, pdfView: 'text', autoCheck: true,
  struggleSec: 3, askThreshold: true, grade: 0 }; // struggle threshold (s) the student sets; grade for reading-aloud targets
const set = { ...DEFAULTS, ...prefs.get('reader', {}) };
const FONTS = { atkinson: '"Atkinson Hyperlegible", Verdana, sans-serif', lexend: 'Lexend, Verdana, sans-serif', serif: 'Literata, Georgia, serif', verdana: 'Verdana, Geneva, sans-serif' };
const doc = $('#doc'), pointerEl = $('#pointer'), rulerEl = $('#ruler'), dotEl = $('#gazeDot');
// When the head leaves the positions the gaze model was trained on (turned, leaned in), the reader
// teaches the new position on 4 highlighted words of the text (real logs: ~354 -> ~145 px), at most
// this often.
const ADJUST_EVERY = 15000;
// Automatic accuracy check: when the pointer moves on to a new paragraph and nothing has taught the
// tracker for this long, the reader looks at the paragraph's highlighted first word (~1.8 s) and the
// gaze model learns from it. Webcam calibrations drift within minutes; in tests/sim.mjs checks at most
// every 30 s lift line accuracy under strong drift from ~72% to ~87%. A weaker calibration (> 100 px)
// is checked twice as often, so it improves sooner instead of the student having to recalibrate.
const checkEvery = () => (S.calib?.error > 100 ? 15000 : 30000);
// Eye-tracking mode reads with wider lines unless the student picked a spacing themselves: a jump of
// a few lines is then far enough to be followed (tests/sim.mjs, ~90 px calibration, 2.1 -> 2.6: jumps
// between paragraphs like the logged sessions 60% -> 72% correct line and 86% -> 93% correct paragraph;
// 2-5 line jumps 56% -> 63% / 85% -> 89%; ordinary reading 84.5% -> 87%).
const GAZE_LINE_HEIGHT = 2.6;
// Focus mode (students): full screen; leaving the page, leaving full screen, walking away from the
// camera or not reading pauses the session until the student resumes, and every interruption is
// recorded for the report and shown live to the teacher.
const STRICT = isStudent;
const FOCUS = { blurMs: 1000, noFaceMs: 5000, offTextMs: 15000, idleMs: 45000, silentMs: 30000 };
// Read-aloud mode: the browser's speech recognition (Chrome/Edge; Chrome sends the audio to Google's
// speech service, so it needs internet). The word is exact - it is the word the student just said.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const S = {
  material: null, title: 'Reading', paragraphs: null, pdfData: null, pdf: null, lib: null,
  tokens: [], spans: [], blockEls: [], blocks: [], words: [],
  mode: null, running: false, calib: null, baseline: null,
  tracker: new WordTracker(), smoother: new GazeSmoother(), dotSmoother: new GazeSmoother({ minCutoff: 0.8, beta: 0.004 }),
  rec: null, cur: -1, onText: false, face: true, gaze: null, dot: null, lastT: 0, startedAt: 0,
  target: null, pos: null, lastScroll: 0, manualScroll: 0, eyeYs: [], autoScrolling: 0, cards: 0, alerts: 0, mouse: null, timers: [], lastCheck: 0,
  active: false, pause: null, violations: [], noFaceSince: 0, offSince: 0, lastMove: 0, lastAdjust: 0,
};

// ---------- setup ----------
$('#backBtn').href = MEETING ? `/classroom?id=${encodeURIComponent(MEETING)}` : home(user.role);
$('#backBtn').innerHTML = icon('back') + '<span class="lbl">Dashboard</span>';
$('#assistBtn').innerHTML = icon('sparkles') + '<span class="lbl">Assist</span>';
$('#recenterBtn').innerHTML = icon('crosshair') + '<span class="lbl">Re-center</span>';
$('#calibBtn').innerHTML = icon('target') + '<span class="lbl">Calibrate</span>';
$('#settingsBtn').innerHTML = icon('sliders') + '<span class="lbl">Settings</span>';
applySettings();

try { await loadSource(); } catch (e) { $('#start').innerHTML = `<div class="card empty">${icon('alert')}<p>${esc(e.message)}</p><a class="btn" href="${home(user.role)}">Back</a></div>`; throw e; }
renderStart();
if (MEETING) followClass();

// ---------- class mode: follow the teacher (reading time, highlighted paragraph, messages) ----------
// The heartbeat also records attendance while the student reads.
function followClass() {
  let seenFocus = 0, seenMsg = 0;
  const beat = async () => {
    let st;
    try { st = await api(`/api/meetings/${encodeURIComponent(MEETING)}/presence`, { method: 'POST', body: {} }); } catch { return; }
    if (S.classPhase && st.phase !== S.classPhase) toast(st.phase === 'reading' ? 'Your teacher started reading time - focus rules are on.' : 'Reading time ended - you can watch the lesson.');
    S.classPhase = st.phase;
    $('#classChip').textContent = st.phase === 'reading' ? 'Class: reading time' : 'Class: lesson';
    $('#classChip').hidden = false;
    if (S.spans.length && (st.focus?.at || 0) !== seenFocus) { // (applied once the text is on screen)
      seenFocus = st.focus?.at || 0;
      $$('.w.class-focus').forEach((s) => s.classList.remove('class-focus'));
      if (st.focus && S.spans.length) {
        for (let i = st.focus.from; i <= st.focus.to && i < S.spans.length; i++) S.spans[i].classList.add('class-focus');
        S.spans[st.focus.from]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        toast('Your teacher highlighted a paragraph.');
      }
    }
    if (st.message && st.message.at !== seenMsg) {
      seenMsg = st.message.at;
      card(`<h4>${icon('message')} Message from your teacher</h4><p style="margin:.3rem 0 0">${esc(st.message.text)}</p>`, 'warn');
    }
  };
  beat();
  setInterval(beat, 4000);
}

async function loadSource() {
  const mid = params.get('m');
  if (mid) {
    const m = await api('/api/materials/' + encodeURIComponent(mid));
    S.material = m;
    S.title = m.title;
    if (m.kind === 'pdf') S.pdfData = await (await api(`/api/materials/${m.id}/file`, { raw: true })).arrayBuffer();
    else S.paragraphs = tokenize(m.content);
  }
  if (isStudent) api(`/api/students/${user.id}/analytics`).then((a) => (S.baseline = a.baseline)).catch(() => {});
  document.title = `${S.material ? S.title : 'Reader'} · GazeLearn`;
  $('#docTitle').textContent = S.material ? S.title : 'Reader';
}

function renderStart() {
  const m = S.material;
  const mobile = matchMedia('(pointer: coarse)').matches && innerWidth < 900;
  const meta = m ? [m.level && `<span class="badge brand">${esc(m.level)}</span>`, m.word_count && `<span class="badge">${m.word_count} words</span>`,
    m.kind === 'pdf' && '<span class="badge">PDF</span>', m.questions?.length && `<span class="badge">${m.questions.length}-question quiz</span>`,
    m.class_name && `<span class="badge">${esc(m.class_name)}</span>`].filter(Boolean).join(' ') : '';
  $('#start').innerHTML = `
    <h1>${m ? esc(S.title) : 'Read anything with eye tracking'}</h1>
    ${m ? `<div class="row">${meta}</div>` : '<p class="muted">Paste text or open a PDF / text file. Everything is processed in your browser.</p>'}
    ${m ? '' : `<div class="card stack" style="margin-top:1rem">
      <div class="tabs"><button class="on" data-src="paste">Paste text</button><button data-src="file">Open a file</button></div>
      <div data-pane="paste"><div class="field"><label for="srcTitle">Title</label><input id="srcTitle" placeholder="My reading"></div>
        <label for="srcText">Text</label><textarea id="srcText" rows="7" placeholder="Paste any passage, article or notes here…"></textarea></div>
      <div data-pane="file" hidden><input type="file" id="srcFile" accept=".pdf,.txt,application/pdf,text/plain"><p class="small muted" style="margin-top:.5rem">PDF or plain-text files.</p></div>
      ${isStudent ? '<label class="check"><input type="checkbox" id="srcSave"> Save to my library</label>' : ''}
    </div>`}
    <div class="pdf-opt" ${m && m.kind !== 'pdf' ? 'hidden' : ''} style="margin-top:1.25rem">
      <label>PDF view</label>
      <div class="seg" id="pdfView"><button data-v="text">Reading view (reflowed, best accuracy)</button><button data-v="pages">Original pages</button></div>
    </div>
    <h2 style="margin-top:1.75rem;font-size:1.15rem">How would you like to read?</h2>
    <div class="modes">
      <button class="mode" data-mode="gaze">${icon('eye')}<h3>Eye tracking</h3><p>Uses your webcam. The pointer follows your eyes and highlights the exact word you are reading.</p>
        <span class="badge ${mobile ? 'warn' : 'brand'}" style="margin-top:.6rem">${mobile ? 'Experimental on phones' : 'Recommended on laptops & desktops'}</span></button>
      <button class="mode" data-mode="voice" ${SR ? '' : 'disabled'}>${icon('mic')}<h3>Read aloud</h3><p>Read the text aloud. Speech recognition follows the exact word you say and measures your reading fluency (words correct per minute).</p>
        <span class="badge ${SR ? 'ok' : 'warn'}" style="margin-top:.6rem">${SR ? 'Exact word · uses the microphone' : 'Needs Chrome or Edge'}</span></button>
      <button class="mode" data-mode="pointer">${icon('mouse')}<h3>Mouse / touch pointer</h3><p>Point at words with your mouse or finger. Great for phones, tablets, demos, or when no camera is available.</p>
        ${mobile ? '<span class="badge brand" style="margin-top:.6rem">Recommended on this device</span>' : ''}</button>
    </div>
    <p class="small muted">${icon('shield', '').replace('<svg', '<svg style="width:15px;vertical-align:-3px"')} Privacy: camera video never leaves your device. Only reading statistics are saved${isStudent ? '' : ' (preview mode - sessions are saved for students only)'}.</p>`;
  $$('[data-src]').forEach((b) => (b.onclick = () => { $$('[data-src]').forEach((x) => x.classList.toggle('on', x === b)); $$('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.src)); }));
  const seg = () => $$('#pdfView button').forEach((b) => b.classList.toggle('on', b.dataset.v === set.pdfView));
  $$('#pdfView button').forEach((b) => (b.onclick = () => { set.pdfView = b.dataset.v; prefs.set('reader', set); seg(); }));
  seg();
  $('#srcFile')?.addEventListener('change', () => { $('.pdf-opt').hidden = !/\.pdf$/i.test($('#srcFile').files[0]?.name || ''); });
  if (!m) $('.pdf-opt').hidden = true;
  $$('.mode').forEach((b) => (b.onclick = () => begin(b.dataset.mode).catch((e) => toast(e.message, true))));
}

// Reads the paste/file picker into S (and optionally saves it to the library).
async function takeLocalSource() {
  const save = $('#srcSave')?.checked;
  const fileMode = !$('[data-pane="file"]').hidden;
  if (fileMode) {
    const f = $('#srcFile').files[0];
    if (!f) throw new Error('Choose a PDF or text file first.');
    S.title = f.name.replace(/\.[^.]+$/, '');
    if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') {
      S.pdfData = await f.arrayBuffer();
      if (save) S.material = { id: (await api(`/api/materials/pdf?title=${encodeURIComponent(S.title)}`, { method: 'POST', body: S.pdfData.slice(0) })).id, questions: [] };
    } else {
      S.paragraphs = tokenize(await f.text());
    }
  } else {
    const text = $('#srcText').value.trim();
    if (text.length < 20) throw new Error('Paste at least a couple of sentences to read.');
    S.title = $('#srcTitle').value.trim() || 'My reading';
    S.paragraphs = tokenize(text);
  }
  if (save && S.paragraphs) {
    S.material = { id: (await api('/api/materials', { method: 'POST', body: { title: S.title, content: S.paragraphs.map((p) => p.join(' ')).join('\n\n') } })).id, questions: [] };
  }
  if (S.paragraphs && !S.paragraphs.flat().length) throw new Error('No readable text found.');
  $('#docTitle').textContent = S.title;
}

async function begin(mode) {
  $$('.mode').forEach((b) => (b.disabled = true));
  const fs = enterFullscreen(); // must start inside the click; calibration then happens in full screen too
  try {
    if (!S.paragraphs && !S.pdfData) await takeLocalSource();
    await fs;
    S.mode = mode;
    if (mode === 'gaze' && !set.spacingChosen && set.lineHeight < GAZE_LINE_HEIGHT) { set.lineHeight = GAZE_LINE_HEIGHT; applySettings(); }
    $('#start').hidden = true;
    doc.classList.remove('hidden');
    await renderDoc();
    window.scrollTo(0, 0);
    measure();
    if (mode === 'gaze') {
      $('#modeChip').textContent = 'Starting camera…';
      try { await eye.start(onGaze); }
      catch (e) { resetToStart(); throw e; }
      document.body.classList.toggle('no-preview', !set.preview);
      S.tracker = new WordTracker(GAZE_TRACKER);
      measure();
      applyCalib(await eye.calibrate({ textTargets, quick: await eye.hasSavedModel(), linePitch: linePitch() }));
      await askThreshold();
      await anchorStart(0);
    } else if (mode === 'voice') {
      await askThreshold();
      startVoice();
    } else {
      await askThreshold();
      startPointer();
    }
    startSession();
  } catch (e) { exitFullscreen(); throw e; } finally { $$('.mode').forEach((b) => (b.disabled = false)); }
}

// The student's own struggle threshold, asked after calibration (eye tracking) or before reading
// (read aloud, pointer); remembered, and changeable in Settings.
function askThreshold() {
  if (!set.askThreshold) return Promise.resolve();
  const what = { gaze: 'keep looking at one word', voice: 'pause before the next word', pointer: 'keep the pointer on one word' }[S.mode];
  return new Promise((resolve) => {
    const m = modal(`<h2>When are you struggling?</h2>
      <p>If you ${what} for longer than this, GazeLearn treats it as struggling: it offers help with that word, shows "Struggling" and records it in your report.</p>
      <div class="row" style="align-items:center;gap:1rem;margin:1rem 0"><input type="range" id="thrSec" min="1" max="10" step="0.5" value="${set.struggleSec}" style="flex:1" aria-label="Struggle threshold in seconds"><b id="thrVal" style="min-width:4rem">${set.struggleSec} s</b></div>
      <p class="small muted">${S.mode === 'gaze' ? 'Eye tracking is never exact to the word, so 2.5 s or more works best.' : 'Lower = help sooner, higher = only clear struggles.'} You can change it any time in Settings.</p>
      <label class="check small"><input type="checkbox" id="thrAsk" ${set.askThreshold ? 'checked' : ''}> Ask me before every session</label>
      <div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn primary" data-close>Start reading</button></div>`,
    { onClose: () => { set.struggleSec = +m.el.querySelector('#thrSec').value; set.askThreshold = m.el.querySelector('#thrAsk').checked; prefs.set('reader', set); resolve(); } });
    const r = m.el.querySelector('#thrSec');
    r.oninput = () => (m.el.querySelector('#thrVal').textContent = r.value + ' s');
  });
}

function resetToStart() {
  doc.classList.add('hidden'); doc.innerHTML = '';
  $('#start').hidden = false;
  Object.assign(S, { tokens: [], spans: [], blockEls: [], blocks: [], words: [] });
  $('#modeChip').textContent = '';
}

// The gaze model already learned from the validation looks, so no extra bias offset is applied;
// the measured error only sets how much the word tracker trusts each gaze sample.
function applyCalib(stats) {
  if (!stats) {
    toast(eye.status().ready ? 'Using your previous calibration.' : 'Running without calibration - use "Calibrate" for word-level tracking.', !eye.status().ready);
    if (!eye.status().ready) S.tracker.setSigma(160, 160);
    return;
  }
  S.calib = stats;
  S.tracker.setSigma(stats.sigmaX, stats.sigmaY);
  S.tracker.offset = { x: 0, y: 0 };
  S.tracker.post.fill(0);
}

const linePitch = () => {
  const ys = [...new Set(S.words.slice(0, 200).map((w) => Math.round(w.y)))].sort((a, b) => a - b);
  const gaps = ys.slice(1).map((y, i) => y - ys[i]).filter((g) => g > 5).sort((a, b) => a - b);
  return gaps[gaps.length >> 1] || set.fontSize * set.lineHeight;
};

// The reader is looking at word i (clicked it / re-center / highlighted word): teach the gaze model
// with the last `ms` of this look, correct whatever error is left with the tracker offset, and
// continue from that word.
// kind/w: see eye.train ('c' look while reading, 'm' teaching a new head position). move: put the
// pointer on that word (not while teaching a position - the reader returns to their own place).
function lookingAt(i, ms, kind = 'c', w = 3, move = true) {
  const r = S.spans[i].getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  // only a word that is on the screen can have been looked at (a real log had a target below the screen)
  const p = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth ? eye.train(cx, cy, ms, kind, w) : null;
  if (p) { S.tracker.observe(p.x, p.y, cx, cy); S.lastCheck = performance.now(); }
  if (move) { S.tracker.anchor(i); setCurrent(i); }
  return !!p;
}

// "Look at the highlighted word": a calibration slowly drifts (posture, eyelids, light), so the
// model re-learns on a known word and the pointer continues from there. Used to begin reading and
// for the automatic accuracy checks.
async function anchorStart(i, text = 'Look at the highlighted word to begin') {
  if (!S.spans[i]) return;
  S.autoScrolling = performance.now();
  S.spans[i].scrollIntoView({ block: 'nearest' });
  measure();
  const s = S.spans[i];
  s.classList.add('calib-word');
  const note = document.createElement('div');
  note.className = 'banner';
  note.textContent = text;
  document.body.append(note);
  const t0 = performance.now();
  await sleep(1800);
  s.classList.remove('calib-word');
  note.remove();
  if (S.manualScroll > t0) { S.tracker.anchor(i); setCurrent(i); return; } // the page moved: the eyes were not on the word
  if (!lookingAt(i, 1100)) toast("Couldn't see your eyes - if the pointer is off, click the word you are reading.", true);
}

// The head left the positions the model knows (turned, leaned in): teach the new position on 4 words
// spread over the visible text, then continue where the reader was.
async function adjustToPosition() {
  S.lastAdjust = performance.now();
  measure();
  const [lo, hi] = visibleRange(), seen = [];
  for (let i = lo; i <= hi; i++) {
    const r = S.spans[i].getBoundingClientRect();
    if (r.top > 70 && r.bottom < innerHeight - 20 && cleanWord(S.tokens[i]).length >= 3) seen.push([i, r]);
  }
  if (seen.length < 4) return;
  const top = seen[0][1].top, bottom = seen[seen.length - 1][1].top;
  const row = (y) => seen.filter(([, r]) => Math.abs(r.top - y) < 10);
  const targets = [row(top)[0], row(top).at(-1), row(bottom)[0], row(bottom).at(-1)].map((x) => x[0]);
  S.running = false;
  const note = document.createElement('div');
  note.className = 'banner';
  note.textContent = 'You changed position - look at each highlighted word (4 seconds)';
  document.body.append(note);
  const t0 = performance.now();
  let taught = 0;
  for (const i of targets) {
    if (S.pause || S.manualScroll > t0) break;
    S.spans[i].classList.add('calib-word');
    await sleep(1100);
    S.spans[i].classList.remove('calib-word');
    if (!S.pause && S.manualScroll <= t0 && lookingAt(i, 600, 'm', 2, false)) taught++;
  }
  note.remove();
  if (S.cur >= 0) S.tracker.anchor(S.cur);
  if (taught) toast('Adjusted to your new position.');
  S.lastAdjust = performance.now();
  S.lastT = 0;
  S.running = !S.pause;
}

// Pointer just moved forward onto the first words of a new paragraph: quick accuracy check there.
async function autoCheck(i, prev) {
  if (S.mode !== 'gaze' || !set.autoCheck || !S.running || performance.now() - S.lastCheck < checkEvery()) return;
  const b = S.blocks.find((x) => i >= x.lo && i <= x.lo + 2);
  if (!b || prev >= b.lo) return;
  S.running = false;
  await anchorStart(b.lo, 'Quick accuracy check - look at the highlighted word');
  S.lastT = 0;
  S.running = !S.pause;
}
// First word of the line nearest the top quarter of the screen (where reading resumes).
function lineStartNearTop() {
  const [lo, hi] = visibleRange(), target = scrollY + innerHeight * 0.25;
  let best = lo, bd = Infinity;
  for (let i = lo; i <= hi; i++) {
    if (i > 0 && S.words[i].y <= S.words[i - 1].y + S.words[i - 1].h / 2) continue; // not a line start
    const d = Math.abs(S.words[i].y - target);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

// ---------- document rendering ----------
async function renderDoc() {
  doc.innerHTML = '';
  Object.assign(S, { tokens: [], spans: [], blockEls: [] });
  if (S.paragraphs) return renderParagraphs(S.paragraphs);
  doc.innerHTML = '<p class="muted">Loading PDF…</p>';
  const pdf = await openPdf();
  doc.innerHTML = '';
  if (pdf.numPages > MAX_PAGES) toast(`Showing the first ${MAX_PAGES} of ${pdf.numPages} pages.`);
  if (set.pdfView === 'pages') { document.body.classList.add('pdfmode'); return renderPdfPages(pdf); }
  renderParagraphs(await pdfParagraphs(pdf));
}

function addWord(parent, w) {
  const s = document.createElement('span');
  s.className = 'w';
  s.textContent = w;
  s.dataset.i = S.tokens.length;
  S.tokens.push(w);
  S.spans.push(s);
  parent.append(s);
}

function renderParagraphs(paras) {
  const frag = document.createDocumentFragment();
  const h = document.createElement('h1');
  h.textContent = S.title;
  frag.append(h);
  for (const para of paras) {
    const p = document.createElement('p');
    const lo = S.tokens.length;
    for (const w of para) { addWord(p, w); p.append(' '); }
    frag.append(p);
    S.blockEls.push({ lo, hi: S.tokens.length - 1 });
  }
  doc.append(frag);
}

async function openPdf() {
  if (S.pdf) return S.pdf;
  S.lib = await import('/vendor/pdfjs/pdf.mjs');
  S.lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';
  S.pdf = await S.lib.getDocument({ data: S.pdfData.slice(0) }).promise; // pdf.js detaches the buffer it is given
  return S.pdf;
}

// Reflowed "reading view": rebuild lines/paragraphs from the PDF text layer.
async function pdfParagraphs(pdf) {
  const paras = [];
  for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
    const tc = await (await pdf.getPage(n)).getTextContent();
    const lines = [];
    let line = '', lastY = null;
    for (const it of tc.items) {
      if (!('str' in it)) continue;
      const y = it.transform[5];
      if (lastY !== null && Math.abs(y - lastY) > 2 && line.trim()) { lines.push({ text: line, y: lastY }); line = ''; }
      line += it.str;
      lastY = y;
      if (it.hasEOL) { lines.push({ text: line, y }); line = ''; }
    }
    if (line.trim()) lines.push({ text: line, y: lastY });
    const gaps = lines.slice(1).map((l, i) => Math.abs(lines[i].y - l.y)).filter((g) => g > 0).sort((a, b) => a - b);
    const med = gaps[gaps.length >> 1] || 14;
    let cur = [];
    lines.forEach((l, i) => {
      const gap = i ? Math.abs(lines[i - 1].y - l.y) : 0;
      if ((!l.text.trim() || gap > med * 1.6) && cur.length) { paras.push(cur.join(' ')); cur = []; }
      if (l.text.trim()) cur.push(l.text.trim());
    });
    if (cur.length) paras.push(cur.join(' '));
  }
  return paras.map((p) => p.replace(/([a-z])- ([a-z])/g, '$1$2').split(/\s+/).filter(Boolean)).filter((p) => p.length);
}

// Original-layout view: canvas + pdf.js text layer whose spans are split into word spans.
async function renderPdfPages(pdf) {
  const width = Math.min(set.width + 120, innerWidth - 32);
  for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
    const page = await pdf.getPage(n);
    const vp = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page';
    Object.assign(wrap.style, { width: vp.width + 'px', height: vp.height + 'px' });
    wrap.style.setProperty('--scale-factor', vp.scale);
    const canvas = document.createElement('canvas'), dpr = devicePixelRatio || 1;
    canvas.width = Math.floor(vp.width * dpr); canvas.height = Math.floor(vp.height * dpr);
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    wrap.append(canvas, layer);
    doc.append(wrap);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined }).promise;
    await new S.lib.TextLayer({ textContentSource: await page.getTextContent(), container: layer, viewport: vp }).render();
    const lo = S.tokens.length;
    for (const span of layer.querySelectorAll('span[role="presentation"]')) {
      const text = span.textContent;
      span.textContent = '';
      for (const part of text.split(/(\s+)/)) part.trim() ? addWord(span, part) : part && span.append(part);
    }
    S.blockEls.push({ lo, hi: S.tokens.length - 1 });
  }
}

// Word boxes in page coordinates (stable while scrolling; re-measured on layout changes).
function measure() {
  const sx = scrollX, sy = scrollY;
  S.words = S.spans.map((s) => { const r = s.getBoundingClientRect(); return { x: r.left + sx, y: r.top + sy, w: r.width, h: r.height }; });
  S.blocks = S.blockEls.filter((b) => b.hi >= b.lo).map((b) => {
    let top = Infinity, bottom = -Infinity;
    for (let i = b.lo; i <= b.hi; i++) { top = Math.min(top, S.words[i].y); bottom = Math.max(bottom, S.words[i].y + S.words[i].h); }
    return { ...b, top, bottom };
  });
  S.tracker.setLayout(S.words);
  if (S.cur >= 0 && S.words[S.cur]) placePointer(S.cur);
}
let measureQueued = false;
const remeasure = () => { if (measureQueued) return; measureQueued = true; requestAnimationFrame(() => { measureQueued = false; if (S.spans.length) measure(); }); };
new ResizeObserver(remeasure).observe(doc);
addEventListener('resize', remeasure);
document.fonts?.ready.then(remeasure);

function visibleRange() {
  const top = scrollY - 80, bottom = scrollY + innerHeight + 80;
  let lo = Infinity, hi = -1;
  for (const b of S.blocks) if (b.bottom >= top && b.top <= bottom) { lo = Math.min(lo, b.lo); hi = Math.max(hi, b.hi); }
  return hi < 0 ? [0, -1] : [lo, hi];
}

// Words spread over the visible lines, for the calibration's text fine-tuning step.
function textTargets() {
  measure();
  const [lo, hi] = visibleRange();
  const lines = new Map();
  for (let i = lo; i <= hi; i++) {
    const r = S.spans[i].getBoundingClientRect();
    if (r.top < 70 || r.bottom > innerHeight - 20 || cleanWord(S.tokens[i]).length < 3) continue;
    const key = Math.round(r.top / 10);
    (lines.get(key) || lines.set(key, []).get(key)).push(S.spans[i]);
  }
  const rows = [...lines.values()];
  const pick = rows.filter((_, k) => k % Math.max(1, Math.floor(rows.length / 6)) === 0).slice(0, 6);
  return pick.flatMap((row) => (row.length > 1 ? [row[0], row[row.length - 1]] : row));
}

// ---------- gaze / pointer input ----------
function onGaze(p, t) {
  if (!S.running || document.body.classList.contains('calibrating')) return;
  const dt = S.lastT ? t - S.lastT : 33;
  S.lastT = t;
  if (document.hidden) return S.rec.sample(t, -1, 'away');
  if (S.mode === 'pointer' && performance.now() - S.lastMove > FOCUS.idleMs) pauseSession('idle');
  if (!p) {
    S.face = false; S.onText = false;
    S.rec.sample(t, -1, S.mode === 'gaze' ? 'away' : 'off');
    if (S.mode === 'gaze') { S.noFaceSince ||= t; if (t - S.noFaceSince > FOCUS.noFaceMs) pauseSession('no_face'); }
    return;
  }
  S.face = true; S.noFaceSince = 0;
  const f = S.smoother.push(p.x, p.y, t);
  S.gaze = f;
  S.dot = set.gazeDot ? S.dotSmoother.push(p.x, p.y, t) : null;
  // where the eyes are on screen (with the tracker's drift correction), for auto-scroll
  S.eyeYs.push([t, S.tracker.ay * f.y + S.tracker.offset.y]);
  while (S.eyeYs.length && t - S.eyeYs[0][0] > 1200) S.eyeYs.shift();
  const [lo, hi] = visibleRange();
  const r = S.tracker.update(f.x + scrollX, f.y + scrollY, dt, lo, hi, scrollY);
  S.onText = r.onText;
  S.rec.sample(t, r.onText ? r.index : -1, r.onText ? 'on' : 'off');
  if (r.onText || S.mode !== 'gaze' || onHelpCards()) S.offSince = 0;
  else { S.offSince ||= t; if (t - S.offSince > FOCUS.offTextMs) return pauseSession('not_reading'); }
  if (r.onText && r.index >= 0 && r.index !== S.cur) { const prev = S.cur; setCurrent(r.index); autoCheck(r.index, prev); }
}

const gauss = () => Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random());
let drift = { x: 0, y: 0 };
function startPointer() {
  document.body.classList.add('pointer-mode');
  S.tracker.setSigma(...(set.noise ? [120, 110] : [16, 12]));
  const at = (e) => { S.mouse = { x: e.clientX, y: e.clientY }; S.lastMove = performance.now(); };
  addEventListener('pointermove', at, { passive: true });
  addEventListener('pointerdown', at, { passive: true });
  document.documentElement.addEventListener('mouseleave', () => (S.mouse = null));
  // 30 Hz sampling like a camera, so a resting cursor still counts as reading time.
  S.timers.push(setInterval(() => {
    let m = S.mouse;
    if (m && set.noise) { // simulated webcam error, to demonstrate the filtering live
      drift = { x: Math.max(-30, Math.min(30, drift.x + gauss() * 2)), y: Math.max(-30, Math.min(30, drift.y + gauss() * 2)) };
      m = { x: m.x + drift.x + gauss() * 45, y: m.y + drift.y + gauss() * 45 };
    }
    onGaze(m, performance.now());
  }, 33));
}

// ---------- read aloud ----------
// Interim recognition results move the highlight at once; final results also grade the words
// (read clearly / unclear / skipped). The pointer only moves forward from the last confirmed word.
function startVoice() {
  if (!SR) throw new Error('Read-aloud mode needs Chrome or Edge (speech recognition).');
  document.body.classList.add('voice-mode');
  const expected = S.tokens.map(cleanWord);
  // hes/reps: hesitations past the threshold, repetitions + false starts; trouble: time of the last one
  const V = (S.voice = { pos: 0, status: Array(S.tokens.length).fill('.'), expected, at: indexText(expected), heard: performance.now(),
    started: false, stallAt: -1, hes: 0, reps: 0, trouble: -1e9 });
  const rec = (V.rec = new SR());
  rec.lang = navigator.language || 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (e) => {
    if (!S.running) return;
    for (let k = e.resultIndex; k < e.results.length; k++) {
      // the student may start or jump anywhere: the words decide where the pointer goes
      const res = e.results[k], { pos, matches, from, extras = [] } = follow(V.expected, V.at, V.pos, res[0].transcript.trim().split(/\s+/));
      if (!matches.length) continue;
      V.heard = performance.now(); V.started = true;
      const last = matches[matches.length - 1].i;
      if (last !== S.cur) setCurrent(last);
      if (!res.isFinal) continue;
      const got = new Map(matches.map((m) => [m.i, m.score]));
      for (let i = from; i <= last; i++) { // (a jump does not mark the words in between as skipped)
        const s = got.get(i), ch = s === undefined ? 's' : s >= CLEAR ? 'c' : 'u';
        V.status[i] = ch;
        S.spans[i].classList.toggle('skipped', ch === 's');
        S.spans[i].classList.toggle('hard', ch === 'u');
        if (ch !== 's') S.spans[i].classList.add('read');
        if (ch === 'u') { S.rec.flagged[i] = 1; V.trouble = V.heard; if (set.assist && autoCard()) wordCard(i, true); } // listed with the difficult words
      }
      for (const i of restarts(V.expected, extras)) { // "the the plant", "pl... plant"
        if (i < 0) continue;
        V.reps++; V.trouble = V.heard; S.rec.flagged[i] = 1;
        S.rec.emit('repeat', V.heard, { word: i, text: cleanWord(S.tokens[i]) }, true);
      }
      V.pos = pos;
    }
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('Microphone access was denied. Allow the microphone in the address bar and try again.', true);
    else if (e.error === 'network') toast('Speech recognition needs an internet connection.', true);
  };
  rec.onend = () => { if (S.active && S.mode === 'voice') try { rec.start(); } catch { /* already running */ } };
  rec.start();
  setCurrent(0);
  S.timers.push(setInterval(() => {
    if (!S.running) return;
    const t = performance.now(), gap = t - V.heard;
    S.rec.sample(t, S.cur, gap < 4000 ? 'on' : 'off'); // reading time = time spent speaking
    // Hesitation: no next word for longer than the student's threshold (x1.5 after a full stop) ->
    // struggling with the coming word: it is flagged, help for it pops up, and it is recorded.
    const thr = set.struggleSec * 1000 * (/[.!?]["')\]]*$/.test(S.tokens[V.pos - 1] || '') ? 1.5 : 1);
    if (V.started && gap > thr && gap < FOCUS.silentMs && V.pos < S.tokens.length && V.stallAt !== V.pos) {
      const i = V.pos;
      V.stallAt = i; V.hes++; V.trouble = t; S.rec.flagged[i] = 1;
      S.spans[i].classList.add('hard');
      S.rec.emit('difficult_word', t, { word: i, text: cleanWord(S.tokens[i]), ms: Math.round(gap), hesitation: true }, true);
      if (set.assist && autoCard()) wordCard(i, true);
    }
    // states come from speech: hesitating / just stumbled = struggling, long silence = zoning out
    S.rec.force(gap > 10000 ? 'zoning_out' : V.started && (gap > thr || t - V.trouble < 3000) ? 'struggling' : 'focused', t);
    if (gap > FOCUS.silentMs) pauseSession('silent');
  }, 33));
}
function stopVoice() { if (S.voice?.rec) { S.voice.rec.onend = null; try { S.voice.rec.stop(); } catch { /* not running */ } } }

function setCurrent(i) {
  const prev = S.spans[S.cur];
  if (prev) { prev.classList.remove('cur'); prev.classList.add('read'); }
  S.cur = i;
  S.spans[i].classList.add('cur');
  placePointer(i);
  maybeAutoScroll(i);
}

// Auto-scroll only on steady forward reading near the bottom of the screen, and never within 5 s of
// the reader scrolling by hand - otherwise a mistaken pointer and auto-scroll fight the reader.
const progress = [];
function maybeAutoScroll(i) {
  const t = performance.now();
  progress.push([t, i]);
  while (progress.length && t - progress[0][0] > 3000) progress.shift();
  if (!set.autoScroll || t - S.manualScroll < 5000 || t - S.lastScroll < 2000) return;
  const vy = S.words[i].y - scrollY;
  if (vy < innerHeight * 0.75) return;
  const idx = progress.map((p) => p[1]);
  if (i - Math.min(...idx) < 4 || i < Math.max(...idx)) return; // must be advancing, at the reading frontier
  // ...and the eyes themselves must be low on the screen for the last second, not only the pointer:
  // on short lines (tables, lists) the pointer can run down line after line, and scrolling on the
  // pointer alone then scrolls on and on while the reader is still higher up.
  const eyes = S.eyeYs.filter(([te]) => t - te < 1000);
  if (eyes.length < 10 || eyes.filter(([, y]) => y > innerHeight * 0.6).length < eyes.length * 0.7) return;
  S.lastScroll = S.autoScrolling = t;
  S.eyeYs = []; // after a scroll, wait to see the eyes low again
  scrollBy({ top: vy - innerHeight * 0.35, behavior: 'smooth' });
}
const markManual = () => (S.manualScroll = performance.now());
addEventListener('wheel', markManual, { passive: true });
addEventListener('touchmove', markManual, { passive: true });
addEventListener('keydown', (e) => { if (['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End', ' '].includes(e.key)) markManual(); });
addEventListener('scroll', () => { if (performance.now() - S.autoScrolling > 1200) markManual(); }, { passive: true });

function placePointer(i) {
  const w = S.words[i];
  S.target = { x: w.x + w.w / 2, y: w.y + w.h + 5 };
  S.pos ||= { ...S.target };
  Object.assign(rulerEl.style, { top: w.y - 8 + 'px', height: w.h + 16 + 'px' });
}

// Smooth pointer motion between words (separate from detection, so it never jitters).
function frame() {
  if (S.target) {
    S.pos.x += (S.target.x - S.pos.x) * 0.35;
    S.pos.y += (S.target.y - S.pos.y) * 0.35;
    pointerEl.style.transform = `translate(${S.pos.x}px, ${S.pos.y}px)`;
  }
  pointerEl.classList.toggle('on', set.pointer && S.running && S.cur >= 0);
  pointerEl.classList.toggle('off-text', !S.onText);
  if (S.dot) dotEl.style.transform = `translate(${S.dot.x}px, ${S.dot.y}px)`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------- focus mode (students): any interruption pauses the session until they resume ----------
const PAUSE_TEXT = {
  left_page: ['You left the reading page', 'Switching to another tab, window or app pauses your session.'],
  exit_fullscreen: ['You left full screen', 'Reading sessions run in full screen. Return to it to continue.'],
  no_face: ["We can't see you", 'Leaving the camera pauses your session. Sit in front of the camera to continue.'],
  not_reading: ['You stopped reading', 'Your eyes have been away from the text for a while.'],
  idle: ['Are you still reading?', 'The pointer has not moved for a while.'],
  silent: ['You stopped reading aloud', 'Nothing was read aloud for a while. Keep reading the text aloud to continue.'],
};
function enterFullscreen() {
  if (!STRICT || MEETING || document.fullscreenElement || !document.documentElement.requestFullscreen) return Promise.resolve();
  return document.documentElement.requestFullscreen().catch(() => {});
}
function exitFullscreen() { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }

function pauseSession(reason) {
  if (!STRICT || !S.active || S.pause || document.body.classList.contains('calibrating')) return;
  if (MEETING && S.classPhase !== 'reading') return; // lesson time in an online class: watching the video is fine
  S.pause = { reason, at: performance.now() };
  S.running = false;
  speechSynthesis?.cancel();
  const [title, text] = PAUSE_TEXT[reason];
  const ov = document.createElement('div');
  ov.className = 'calib focus-lock';
  ov.innerHTML = `<div class="calib-card" role="alertdialog" aria-live="assertive"><h2>${title}</h2><p>${text}</p>
    <p class="muted small">Your session is paused. This is interruption ${S.violations.length + 1}; it is recorded in your report and shown to your teacher.</p>
    <div class="row" style="justify-content:center;flex-wrap:wrap"><button class="btn" data-finish>Finish session</button>
      <button class="btn primary lg" data-resume>${S.fullscreen ? 'Return to full screen and resume' : 'Resume reading'}</button></div></div>`;
  document.body.append(ov);
  ov.querySelector('[data-resume]').onclick = () => resumeSession(ov);
  ov.querySelector('[data-finish]').onclick = () => { ov.remove(); endPause(); S.running = true; finish(); };
  ping();
}
// Record the interruption; the paused time counts as time away from the text.
function endPause() {
  const p = S.pause, now = performance.now();
  if (!p) return;
  for (let t = p.at; t < now; t += 200) S.rec.sample(t, -1, 'away');
  const v = { type: p.reason, at: Math.round(p.at - S.rec.t0), durS: Math.round((now - p.at) / 100) / 10 };
  S.violations.push(v);
  S.rec.events.push({ type: 'violation', t: v.at, kind: v.type, durS: v.durS });
  S.pause = null; S.noFaceSince = S.offSince = 0; S.lastMove = now;
  if (S.voice) S.voice.heard = now;
  focusBack(); // clear the soft "focus check" banner so it does not cover the resume prompt
}
async function resumeSession(ov) {
  if (S.fullscreen) await enterFullscreen(); // the click allows it
  ov.remove();
  endPause();
  if (S.mode === 'gaze' && S.cur >= 0) await anchorStart(S.cur, 'Look at the highlighted word to continue');
  S.lastT = 0;
  S.running = !S.pause;
  ping();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseSession('left_page'); });
let blurTimer = 0; // another window/app took focus (brief focus glitches are ignored)
addEventListener('blur', () => { clearTimeout(blurTimer); blurTimer = setTimeout(() => { if (!document.hasFocus()) pauseSession('left_page'); }, FOCUS.blurMs); });
addEventListener('focus', () => clearTimeout(blurTimer));
document.addEventListener('fullscreenchange', () => { if (S.fullscreen && !document.fullscreenElement) pauseSession('exit_fullscreen'); });
// Gaze on the help cards counts as reading (explanations can take a while to read).
function onHelpCards() {
  const box = $('#assist'), b = box.getBoundingClientRect();
  return !!S.gaze && box.children.length > 0 && S.gaze.x > b.left - 100 && S.gaze.x < b.right + 100 && S.gaze.y > b.top - 100 && S.gaze.y < b.bottom + 100;
}

// ---------- session ----------
function startSession() {
  S.rec = new SessionRecorder(S.tokens, { baseline: S.baseline || {}, onEvent, stuckMs: set.struggleSec * 1000, auto: S.mode !== 'voice' });
  S.running = S.active = true;
  S.fullscreen = !!document.fullscreenElement;
  S.lastMove = performance.now();
  S.startedAt = Date.now();
  S.lastT = 0;
  $('#live').hidden = false;
  $('#tools').hidden = false;
  $('#recenterBtn').hidden = S.mode !== 'gaze';
  $('#calibBtn').hidden = S.mode !== 'gaze';
  S.timers.push(setInterval(tick, 500));
  if (isStudent) S.timers.push(setInterval(ping, 3000));
  toast(S.mode === 'gaze' ? 'Tracking started. If the pointer is ever on the wrong word, click the word you are reading.' : 'Point at the words as you read.');
}

function tick() {
  if (!S.rec) return;
  const L = S.rec.live();
  $('#mWpm').textContent = S.voice ? voiceSpeed().wpm : L.wpm;
  $('#mFocus').textContent = L.focus;
  $('#mProg').textContent = L.progress;
  $('#stateChip').innerHTML = stateTag(L.state);
  $('#progressLine').style.width = L.progress + '%';
  const chip = $('#modeChip');
  if (S.mode === 'pointer') { chip.textContent = set.noise ? 'Pointer (simulated noise)' : 'Pointer mode'; chip.style.setProperty('--c', '#4f7cc4'); }
  else if (S.mode === 'voice') {
    const on = performance.now() - S.voice.heard < 4000;
    chip.textContent = on ? 'Read aloud · listening' : 'Read aloud · start reading anywhere';
    chip.style.setProperty('--c', on ? '#15803d' : '#e8a33d');
  }
  else if (!S.face) { chip.textContent = 'Face not detected'; chip.style.setProperty('--c', '#c2410c'); }
  else if (eye.status().moved) {
    chip.textContent = 'New position - adjusting'; chip.style.setProperty('--c', '#c2410c');
    if (S.running && !document.body.classList.contains('calibrating') && performance.now() - S.lastAdjust > ADJUST_EVERY) adjustToPosition();
  }
  else if (!S.onText) { chip.textContent = 'Looking away from text'; chip.style.setProperty('--c', '#e8a33d'); }
  else { chip.textContent = 'Eye tracking' + (S.calib ? ` · ±${S.calib.error}px` : ''); chip.style.setProperty('--c', '#15803d'); }
}

function ping() {
  if (!S.active || !isStudent) return;
  const L = S.rec.live();
  api('/api/live', { method: 'POST', body: { title: S.title, progress: L.progress, state: L.state, wpm: S.voice ? voiceSpeed().wpm : L.wpm, focus: L.focus, word: cleanWord(S.tokens[S.cur] || ''), alerts: S.alerts, mode: S.mode,
    paused: S.pause?.reason || '', violations: S.violations.length + (S.pause ? 1 : 0) } }).catch(() => {});
}

// ---------- smart assistance ----------
function card(html, cls = '') {
  const box = $('#assist');
  while (box.children.length >= 3) box.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'acard ' + cls;
  el.innerHTML = `<button class="x" data-x aria-label="Dismiss">${icon('x')}</button>${html}`;
  box.append(el);
  el.querySelector('[data-x]').onclick = () => el.remove();
  let hover = false;
  el.onmouseenter = () => (hover = true);
  el.onmouseleave = () => (hover = false);
  const kill = () => (hover ? setTimeout(kill, 4000) : el.remove());
  setTimeout(kill, 25000);
  return el;
}
const autoCard = () => S.cards < 12 && ++S.cards && ++S.alerts;

function onEvent(e) {
  // Read aloud: recognition delivers words in bursts, so dwell-based struggle and focus signals do not
  // apply (silence is handled by the focus mode); unclear words offer help instead.
  if (S.mode === 'voice') return;
  if (e.type === 'state') { if (e.state === 'overloaded' && set.assist && autoCard()) offerSummary(); return; }
  if (e.type === 'focus_back') return focusBack(e.word);
  if (e.type === 'focus_lost') return focusLost(e.word);
  if (!set.assist) return;
  if (e.type === 'difficult_word' && autoCard()) { S.spans[e.word]?.classList.add('hard'); wordCard(e.word, true); }
  if (e.type === 'reread' && autoCard()) rereadCard(e.from, e.to);
}

const dict = new Map();
async function define(word) {
  if (dict.has(word)) return dict.get(word);
  const tryWord = async (w) => {
    const r = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(w));
    if (!r.ok) return null;
    const m = (await r.json())[0]?.meanings?.[0];
    const d = m?.definitions?.[0];
    return d && `<i>${esc(m.partOfSpeech)}</i> - ${esc(d.definition)}${d.example ? `<br><span class="muted small">e.g. “${esc(d.example)}”</span>` : ''}`;
  };
  let html = null;
  try { html = (await tryWord(word)) || (await tryWord(word.replace(/(ies)$/, 'y').replace(/(es|s|ed|ing|ly)$/, ''))); } catch { /* offline */ }
  html ||= 'No definition found (you may be offline). Tap <b>Pronounce</b> to hear it, or ask your teacher.';
  dict.set(word, html);
  return html;
}
const syllabify = (w) => (w.match(/[^aeiouy]*[aeiouy]+(?:[^aeiouy]*$|[^aeiouy](?=[^aeiouy]))?/gi) || [w]).join('·');

function speak(text) {
  if (!('speechSynthesis' in window)) return toast('Speech is not supported in this browser.', true);
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 0.85;
  speechSynthesis.speak(u);
}

// Read a word range aloud, highlighting each word as it is spoken.
function readAloud(from, to) {
  if (!('speechSynthesis' in window)) return toast('Speech is not supported in this browser.', true);
  speechSynthesis.cancel();
  const words = S.tokens.slice(from, to + 1), starts = [];
  let pos = 0;
  for (const w of words) { starts.push(pos); pos += w.length + 1; }
  const clear = () => $$('.w.speak').forEach((x) => x.classList.remove('speak'));
  const u = new SpeechSynthesisUtterance(words.join(' '));
  u.rate = 0.9;
  u.onboundary = (e) => {
    if (e.name !== 'word') return;
    let k = 0;
    while (k + 1 < starts.length && starts[k + 1] <= e.charIndex) k++;
    clear();
    S.spans[from + k]?.classList.add('speak');
  };
  u.onend = clear;
  speechSynthesis.speak(u);
}

async function wordCard(i, auto) {
  const word = cleanWord(S.tokens[i]);
  if (!word) return;
  const el = card(`<h4>${icon('bookmark')} ${auto ? 'Stuck on a word?' : 'Word helper'}</h4>
    <div class="word">${esc(word)}</div><div class="muted small">${esc(syllabify(word))}</div>
    <div class="def">Looking up…</div><div class="row"><button class="btn sm" data-say>${icon('volume')} Pronounce</button></div>`);
  el.querySelector('[data-say]').onclick = () => speak(word);
  el.querySelector('.def').innerHTML = await define(word);
}

const endsSentence = (w) => /[.!?]["')\]]*$/.test(w || '');
function sentence(from, to) {
  let a = from, b = to;
  while (a > 0 && from - a < 40 && !endsSentence(S.tokens[a - 1])) a--;
  while (b < S.tokens.length - 1 && b - to < 40 && !endsSentence(S.tokens[b])) b++;
  return [a, b];
}
function paragraphAround(i) {
  const blk = S.blocks.find((b) => i >= b.lo && i <= b.hi);
  if (blk && blk.hi - blk.lo < 250) return [blk.lo, blk.hi];
  return [sentence(Math.max(0, i - 60), i)[0], sentence(i, Math.min(S.tokens.length - 1, i + 60))[1]];
}
const textOf = ([a, b]) => S.tokens.slice(a, b + 1).join(' ');

function aiInto(el, mode, range) {
  const out = el.querySelector('.ai');
  out.textContent = 'Thinking…';
  const [a] = range;
  const prev = S.blocks.find((b) => b.hi === a - 1);
  api('/api/ai/assist', { method: 'POST', body: { mode, text: textOf(range), context: prev ? textOf([prev.lo, prev.hi]).slice(0, 2000) : '' } })
    .then((r) => { out.textContent = r.text; })
    .catch((e) => { out.textContent = e.message; });
}

function rereadCard(from, to) {
  const range = sentence(from, to);
  const snippet = S.tokens.slice(range[0], range[0] + 16).join(' ') + (range[1] - range[0] > 16 ? '…' : '');
  const el = card(`<h4>${icon('sparkles')} Re-reading this sentence?</h4><p class="muted small">“${esc(snippet)}”</p><div class="ai" hidden></div>
    <div class="row"><button class="btn sm" data-read>${icon('volume')} Read aloud</button><button class="btn sm primary" data-explain>Explain simply</button></div>`, 'warn');
  el.querySelector('[data-read]').onclick = () => readAloud(...range);
  el.querySelector('[data-explain]').onclick = () => { el.querySelector('.ai').hidden = false; aiInto(el, 'explain', range); };
}

function offerSummary() {
  const range = paragraphAround(Math.max(0, S.cur));
  const el = card(`<h4>${icon('sparkles')} Dense passage?</h4><p class="small muted">Your reading slowed down a lot here. Want a quick summary?</p><div class="ai" hidden></div>
    <div class="row"><button class="btn sm primary" data-sum>Summarise</button><button class="btn sm" data-simp>Simplify</button></div>`);
  el.querySelector('[data-sum]').onclick = () => { el.querySelector('.ai').hidden = false; aiInto(el, 'summarize', range); };
  el.querySelector('[data-simp]').onclick = () => { el.querySelector('.ai').hidden = false; aiInto(el, 'simplify', range); };
}

let banner = null;
function focusLost(i) {
  if (banner) return;
  S.alerts++;
  banner = document.createElement('div');
  banner.className = 'banner';
  banner.textContent = S.mode === 'gaze' && !S.face ? "We can't see your face - check the camera. Your place is marked." : 'Focus check: your eyes left the text. Your place is marked.';
  document.body.append(banner);
  S.spans[i]?.classList.add('flash');
}
function focusBack() {
  banner?.remove();
  banner = null;
  $$('.w.flash').forEach((s) => { s.classList.remove('flash'); s.classList.add('resume'); setTimeout(() => s.classList.remove('resume'), 2800); });
}

$('#assistBtn').onclick = () => {
  const range = paragraphAround(Math.max(0, S.cur));
  const el = card(`<h4>${icon('sparkles')} Smart assist</h4><p class="small muted">For the paragraph at your pointer.</p><div class="ai" hidden></div>
    <div class="row"><button class="btn sm" data-m="explain">Explain</button><button class="btn sm" data-m="simplify">Simplify</button>
    <button class="btn sm" data-m="summarize">Summarise</button><button class="btn sm" data-read>${icon('volume')} Read aloud</button></div>`);
  $$('[data-m]', el).forEach((b) => (b.onclick = () => { el.querySelector('.ai').hidden = false; aiInto(el, b.dataset.m, range); }));
  el.querySelector('[data-read]').onclick = () => readAloud(Math.max(0, S.cur), range[1]);
};

// Clicking a word: show help, and in gaze mode use it as a correction + training sample.
doc.addEventListener('click', (e) => {
  const s = e.target.closest('.w');
  if (!s || !S.running) return;
  const i = +s.dataset.i;
  if (S.mode === 'gaze') lookingAt(i);
  else if (S.mode === 'voice') { S.voice.pos = i; setCurrent(i); } // continue reading aloud from here
  wordCard(i, false);
});

// Re-center: flash a word near the middle of the screen, measure where the user's gaze lands.
async function recenter() {
  if (S.mode !== 'gaze' || !S.running) return;
  const [lo, hi] = visibleRange();
  const cy = scrollY + innerHeight * 0.45, cx = scrollX + innerWidth / 2;
  let best = -1, bd = Infinity;
  for (let i = lo; i <= hi; i++) { const w = S.words[i], d = Math.hypot(w.x + w.w / 2 - cx, (w.y + w.h / 2 - cy) * 2); if (d < bd && cleanWord(S.tokens[i]).length >= 3) { bd = d; best = i; } }
  if (best < 0) return;
  const s = S.spans[best];
  s.classList.add('calib-word');
  toast('Look at the highlighted word…');
  await new Promise((r) => setTimeout(r, 1300));
  s.classList.remove('calib-word');
  if (!lookingAt(best)) return toast('No gaze data - is your face visible?', true);
  toast('Pointer re-centred - the tracker learned from this.');
}
$('#recenterBtn').onclick = recenter;
$('#calibBtn').onclick = async () => {
  S.running = false;
  applyCalib(await eye.calibrate({ textTargets, linePitch: linePitch() }) || S.calib);
  await anchorStart(lineStartNearTop());
  S.lastT = 0;
  S.running = !S.pause;
};

addEventListener('keydown', (e) => {
  if (!S.running || e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'r') recenter();
  else if (k === 'f') { set.ruler = !set.ruler; applySettings(); }
  else if (k === 'h') { set.highlight = !set.highlight; applySettings(); }
  else if (k === 'escape') $('#assist').innerHTML = '';
});

// ---------- settings drawer ----------
function applySettings() {
  doc.style.setProperty('--fs', set.fontSize + 'px');
  doc.style.setProperty('--lh', set.lineHeight);
  doc.style.setProperty('--width', set.width + 'px');
  doc.style.setProperty('--rfont', FONTS[set.font]);
  document.body.dataset.theme = set.theme;
  const cls = document.body.classList;
  cls.toggle('hl', set.highlight); cls.toggle('trail', set.trail); cls.toggle('ruler-on', set.ruler);
  cls.toggle('gazedot-on', set.gazeDot); cls.toggle('no-preview', !set.preview);
  if (S.mode === 'pointer') S.tracker.setSigma(...(set.noise ? [120, 110] : [16, 12]));
  if (S.rec) S.rec.stuckMs = set.struggleSec * 1000;
  prefs.set('reader', set);
}

function renderDrawer() {
  const seg = (key, opts) => `<div class="seg" data-key="${key}">${opts.map(([v, l]) => `<button data-v="${v}" class="${set[key] == v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const chk = (key, label) => `<label class="check"><input type="checkbox" data-key="${key}" ${set[key] ? 'checked' : ''}> ${label}</label>`;
  $('#drawer').innerHTML = `
    <div class="row spread"><h2 style="margin:0;font-size:1.15rem">Reading settings</h2><button class="btn ghost sm drawer-close" data-close-drawer aria-label="Close settings" title="Close (Esc)">${icon('x')}</button></div>
    <h3>Text size <span id="fsv">${set.fontSize}px</span></h3><input type="range" min="18" max="44" step="1" value="${set.fontSize}" data-key="fontSize">
    <h3>Line spacing</h3><input type="range" min="1.5" max="2.8" step="0.1" value="${set.lineHeight}" data-key="lineHeight">
    <h3>Column width</h3><input type="range" min="560" max="1200" step="20" value="${set.width}" data-key="width">
    <p class="small muted">Comfortable text size and spacing make it easier to follow the highlight.</p>
    <h3>Font</h3>${seg('font', [['atkinson', 'Hyperlegible'], ['lexend', 'Lexend'], ['serif', 'Serif'], ['verdana', 'Verdana']])}
    <h3>Theme</h3>${seg('theme', [['light', 'Light'], ['sepia', 'Sepia'], ['dark', 'Dark']])}
    <h3>Visual aids</h3>
    ${chk('highlight', 'Highlight the current word (H)')}${chk('pointer', 'Show moving pointer')}${chk('trail', 'Shade words already read')}
    ${chk('ruler', 'Focus ruler on current line (F)')}${chk('autoScroll', 'Auto-scroll as I read')}
    <h3>Assistance</h3>${chk('assist', 'Smart help when I struggle')}
    <h3>Struggle threshold <span id="thv">${set.struggleSec} s</span></h3><input type="range" min="1" max="10" step="0.5" value="${set.struggleSec}" data-key="struggleSec">
    <p class="small muted">Staying on one word (or, reading aloud, pausing before the next word) longer than this counts as struggling.</p>
    ${chk('askThreshold', 'Ask before every session')}
    <h3>My grade</h3><select data-key="grade" style="width:auto"><option value="0">Not set</option>${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}" ${set.grade === i + 1 ? 'selected' : ''}>Grade ${i + 1}</option>`).join('')}</select>
    <p class="small muted">Used to compare reading-aloud fluency with the usual words per minute for your grade.</p>
    <h3>Eye tracking</h3>${chk('autoCheck', 'Quick accuracy check at new paragraphs (keeps the pointer accurate)')}${chk('preview', 'Show camera preview')}${chk('gazeDot', 'Show raw gaze point (debug)')}
    ${chk('noise', 'Pointer mode: simulate webcam noise')}
    <p class="small muted" style="margin-top:1rem">Shortcuts: R re-center · F ruler · H highlight${STRICT ? '' : ' · Esc close help'}</p>`;
  $('[data-close-drawer]').onclick = closeDrawer;
  $$('#drawer input[type=range]').forEach((inp) => (inp.oninput = () => { set[inp.dataset.key] = +inp.value; if (inp.dataset.key === 'lineHeight') set.spacingChosen = true; $('#fsv').textContent = set.fontSize + 'px'; $('#thv').textContent = set.struggleSec + ' s'; applySettings(); }));
  $$('#drawer select').forEach((sel) => (sel.onchange = () => { set[sel.dataset.key] = +sel.value; applySettings(); }));
  $$('#drawer input[type=checkbox]').forEach((inp) => (inp.onchange = () => { set[inp.dataset.key] = inp.checked; applySettings(); }));
  $$('#drawer .seg').forEach((sg) => $$('button', sg).forEach((b) => (b.onclick = () => { set[sg.dataset.key] = b.dataset.v; $$('button', sg).forEach((x) => x.classList.toggle('on', x === b)); applySettings(); })));
}
const closeDrawer = () => $('#drawer').classList.remove('open');
// The Settings button toggles the drawer; Esc or a click outside it also closes it.
$('#settingsBtn').onclick = (e) => {
  e.stopPropagation();
  if ($('#drawer').classList.contains('open')) return closeDrawer();
  renderDrawer(); $('#drawer').classList.add('open');
};
addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#drawer').classList.contains('open')) closeDrawer(); });
addEventListener('pointerdown', (e) => { if ($('#drawer').classList.contains('open') && !e.target.closest('#drawer, .modal-bg')) closeDrawer(); });

// ---------- finish: quiz, save, results ----------
function quiz(questions) {
  return new Promise((resolve) => {
    const m = modal(`<h2>Quick comprehension check</h2><p class="muted">${questions.length} questions about what you just read.</p>
      <form id="quizForm">${questions.map((q, i) => `<div class="quiz-q"><b>${i + 1}. ${esc(q.q)}</b>
        ${q.options.map((o, j) => `<label><input type="radio" name="q${i}" value="${j}" required> ${esc(o)}</label>`).join('')}</div>`).join('')}
        <div class="row" style="justify-content:flex-end;margin-top:1rem"><button type="button" class="btn" data-skip>Skip quiz</button><button class="btn primary" type="submit">Submit answers</button></div></form>`,
    { wide: true, onClose: () => resolve(null) });
    m.el.querySelector('[data-skip]').onclick = () => { resolve(null); m.close(); };
    m.el.querySelector('#quizForm').onsubmit = (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      resolve(questions.map((_, i) => Number(f.get('q' + i))));
      m.close();
    };
  });
}

function stopInput() {
  S.running = S.active = false;
  speechSynthesis?.cancel();
  if (S.mode === 'gaze') eye.pause();
  if (S.mode === 'voice') stopVoice();
}

async function finish() {
  if (!S.running) return;
  stopInput();
  const sum = S.rec.summary(performance.now());
  if (S.voice) Object.assign(sum.metrics, voiceSpeed(), { struggle: voiceResult().struggle }); // judged from what was said
  if (isStudent) api('/api/live', { method: 'DELETE' }).catch(() => {});
  if (sum.durationS < 10 || sum.metrics.wordsRead < 5) {
    const m = modal(`<h2>Session too short</h2><p>Read a little more so there is enough data for a meaningful report.</p>
      <div class="row" style="justify-content:flex-end"><a class="btn" href="${home(user.role)}">Leave without saving</a><button class="btn primary" data-close>Keep reading</button></div>`,
    { onClose: () => {
      if (S.mode === 'gaze') eye.resume();
      S.lastT = 0; S.running = S.active = true;
      if (S.mode === 'voice') { S.voice.heard = performance.now(); S.voice.rec.onend = () => { if (S.active) try { S.voice.rec.start(); } catch { /* running */ } }; try { S.voice.rec.start(); } catch { /* running */ } }
    } });
    return m;
  }
  const answers = isStudent && S.material?.questions?.length ? await quiz(S.material.questions) : null;
  let saved = null;
  if (isStudent) {
    try {
      saved = await api('/api/sessions', { method: 'POST', body: {
        materialId: S.material?.id, title: S.title, mode: S.mode, startedAt: S.startedAt, durationS: sum.durationS, meetingId: MEETING || undefined,
        metrics: { ...sum.metrics, calibError: S.calib?.error }, states: sum.states, difficult: sum.difficult, detail: { ...sum.detail, integrity: integrity(), threshold: set.struggleSec, ...(S.voice && { voice: voiceResult() }) }, quizAnswers: answers,
      } });
    } catch (e) { toast('Could not save the session: ' + e.message, true); }
  }
  if (S.mode === 'gaze') eye.stop();
  exitFullscreen();
  results(sum, saved, answers);
}
// words read aloud (clearly or not) per speaking minute
// read aloud: dwell-based states do not apply - speaking recently = focused, silent = zoning out
function voiceSpeed() {
  const wordsRead = S.voice.status.filter((c) => c === 'c' || c === 'u').length, mins = S.rec.on / 60000;
  return { wordsRead, wpm: mins > 0.05 ? Math.round(wordsRead / mins) : 0 };
}
// read-aloud score; reading time = time spent speaking (the recorder's on-text time)
// grade for the fluency target: from the class the reading was assigned in ("Grade 8 English"), else Settings
const grade = () => Number(/grade\s*(\d+)/i.exec(S.material?.class_name || '')?.[1]) || set.grade || null;
function voiceResult() {
  const V = S.voice, score = readingScore(V.status.join(''), S.rec.on / 60000);
  return { ...score, status: V.status.join(''), hesitations: V.hes, repeats: V.reps, fluency: fluency(score.wcpm, grade()),
    struggle: voiceStruggle({ read: score.correct + score.unclear, unclear: score.unclear, skipped: score.skipped, hesitations: V.hes, repeats: V.reps }),
    unclearWords: [...new Set(V.status.map((c, i) => (c === 'u' ? cleanWord(S.tokens[i]) : '')).filter(Boolean))].slice(0, 30) };
}
const integrity = () => ({ count: S.violations.length, pausedS: Math.round(S.violations.reduce((a, v) => a + v.durS, 0)), violations: S.violations });
$('#finishBtn').onclick = finish;

function results(sum, saved, answers) {
  const m = sum.metrics;
  const stat = (label, value, unit = '') => `<div class="card stat"><div class="label">${label}</div><div class="value">${value}<small>${unit}</small></div></div>`;
  const qs = S.material?.questions || [];
  modal(`<h2>${icon('check').replace('<svg', '<svg style="width:22px;vertical-align:-4px;color:var(--ok)"')} Session complete</h2>
    <p class="muted">${esc(S.title)} · ${fmt.dur(sum.durationS)}${saved ? '' : isStudent ? ' · not saved' : ' · preview (not saved)'}</p>
    <div class="grid g4" style="margin:1rem 0">
      ${stat('Reading speed', m.wpm, 'wpm')}${stat('Focus', m.focus, '%')}${stat('Re-reading', Math.round(m.regressionRate * 100), '%')}${stat('Progress', m.progress, '%')}
    </div>
    ${S.voice ? (() => { const v = voiceResult(), f = v.fluency; return `<h3>Reading aloud</h3><div class="grid g4" style="margin:.5rem 0 1rem">${stat('Words correct / min', v.wcpm)}${stat('Read clearly', v.accuracy, '%')}${stat('Unclear / skipped', `${v.unclear} / ${v.skipped}`)}${stat('Hesitations / repeats', `${v.hesitations} / ${v.repeats}`)}</div>
      ${f ? `<p class="small"><span class="badge ${f.level === 'below' ? 'warn' : 'ok'}">${f.level}</span> Grade ${f.grade} end-of-year median is about ${f.target} words correct per minute (Hasbrouck &amp; Tindal norms).</p>` : '<p class="small muted">Set your grade in Settings to compare with the usual reading speed for your grade.</p>'}
      ${v.unclearWords.length ? `<p class="small">Practise: ${v.unclearWords.map((w) => `<span class="chip">${esc(w)}</span>`).join(' ')}</p>` : ''}`; })() : ''}
    <p class="small muted">Struggle threshold: ${set.struggleSec} s on one word${S.voice ? ' (or a pause before the next word)' : ''} - change it in Settings.</p>
    ${STRICT ? `<p class="small">${S.violations.length ? `<span class="badge warn">${S.violations.length} interruption${S.violations.length === 1 ? '' : 's'}</span> paused for ${fmt.dur(integrity().pausedS)} in total - recorded in your report.` : '<span class="badge ok">No interruptions</span> you stayed focused for the whole session.'}</p>` : ''}
    ${saved?.quizScore != null ? `<h3>Quiz: ${saved.quizScore}%</h3>${qs.map((q, i) => `<div class="quiz-q"><b>${esc(q.q)}</b>
      ${q.options.map((o, j) => `<label class="${j === saved.correct[i] ? 'right' : j === answers[i] ? 'wrong' : ''}">${j === saved.correct[i] ? icon('check').replace('<svg', '<svg style="width:16px"') : ''} ${esc(o)}</label>`).join('')}</div>`).join('')}` : ''}
    ${sum.difficult.length ? `<h3 style="margin-top:1rem">Words that slowed you down</h3><div class="chips">${sum.difficult.slice(0, 12).map((d) => `<span class="chip">${esc(d.word)}</span>`).join('')}</div>` : ''}
    <div class="row" style="justify-content:flex-end;margin-top:1.5rem">
      <a class="btn" href="${location.pathname + location.search}">Read again</a>
      ${saved ? `<a class="btn" href="/report?id=${saved.id}">Full report</a>` : ''}
      <a class="btn primary" href="${home(user.role)}">Back to dashboard</a>
    </div>`, { wide: true, onClose: () => (location.href = home(user.role)) });
}

addEventListener('beforeunload', (e) => { if (S.running && isStudent) { e.preventDefault(); e.returnValue = ''; } });
