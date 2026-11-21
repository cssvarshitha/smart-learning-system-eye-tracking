// End-to-end browser test. Start the app first (`npm run seed && npm start`), then `npm run test:e2e`.
// Uses an installed Chrome/Edge (set CHROME_PATH if it is elsewhere). Screenshots -> tests/e2e-shots/.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = fileURLToPath(new URL('./e2e-shots/', import.meta.url));
const CHROME = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
fs.mkdirSync(SHOTS, { recursive: true });
const errors = [];
const results = [];
const ok = (name, cond, info = '') => { results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${info ? '  - ' + info : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--window-size=1400,900', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1400, height: 900 },
});

async function newPage(ctx, label, viewport) {
  const page = await ctx.newPage();
  if (viewport) await page.setViewport(viewport);
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|dictionaryapi|fonts\.g|ERR_INTERNET|net::ERR/.test(m.text())) errors.push(`[${label}] console: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[${label}] pageerror: ${e.message}`));
  page.on('dialog', (d) => d.accept());
  return page;
}
const shot = (page, name) => page.screenshot({ path: SHOTS + name + '.png' });
// The struggle-threshold card shown before a session: optionally set the seconds, then start reading.
async function threshold(page, sec) {
  const shown = await page.waitForSelector('#thrSec', { timeout: 10000 }).then(() => true, () => false);
  if (shown && sec) await page.$eval('#thrSec', (r, v) => { r.value = v; r.dispatchEvent(new Event('input')); }, sec);
  if (shown) await page.click('.modal [data-close]');
  return shown;
}

async function login(ctx, email, label) {
  const page = await newPage(ctx, label);
  await page.goto(BASE + '/login', { waitUntil: 'networkidle2' });
  await page.click(`[data-demo^="${email}"]`);
  await page.waitForNavigation({ waitUntil: 'networkidle2' });
  return page;
}

try {
  // ---------- homepage ----------
  {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx, 'home');
    await page.goto(BASE + '/', { waitUntil: 'networkidle2' });
    await sleep(3500);
    const demo = await page.evaluate(() => ({ cur: document.querySelectorAll('#demoText .w.cur').length, read: document.querySelectorAll('#demoText .w.read').length, features: document.querySelectorAll('.feature').length }));
    ok('homepage demo highlights a word & advances', demo.cur === 1 && demo.read > 2, JSON.stringify(demo));
    ok('homepage feature grid rendered', demo.features === 9);
    await shot(page, '01-home');
    await page.screenshot({ path: SHOTS + '01-home-full.png', fullPage: true });
    const mob = await newPage(ctx, 'home-mobile', { width: 390, height: 844, isMobile: true, hasTouch: true });
    await mob.goto(BASE + '/', { waitUntil: 'networkidle2' });
    const overflow = await mob.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    ok('homepage has no horizontal scroll on phone', overflow <= 0, `overflow ${overflow}px`);
    await shot(mob, '02-home-mobile');
    await ctx.close();
  }

  // ---------- student ----------
  let sessionId;
  {
    const ctx = await browser.createBrowserContext();
    const page = await login(ctx, 'student@demo.com', 'student');
    ok('student login redirects to /student', page.url().endsWith('/student'), page.url());
    await page.waitForSelector('#cWpm', { timeout: 8000 });
    await sleep(800);
    const kpis = await page.$$eval('.stat .value', (els) => els.map((e) => e.textContent.trim()));
    ok('student overview KPIs', kpis.length >= 8 && kpis[0] !== '0', kpis.slice(0, 4).join(' | '));
    await shot(page, '03-student-overview');
    for (const r of ['read', 'classes', 'words', 'notes', 'profile']) {
      await page.goto(BASE + '/student#' + r, { waitUntil: 'networkidle2' });
      await sleep(600);
      const h = await page.$eval('.page-head h1', (e) => e.textContent).catch(() => null);
      ok(`student #${r} renders`, !!h, h);
      if (r === 'read' || r === 'profile') await shot(page, '04-student-' + r);
    }
    const code = await page.$eval('.code-box', (e) => e.textContent);
    ok('student profile shows parent link code', code === 'STU-AARAV1', code);

    // reader, pointer mode
    const mats = await page.evaluate(async () => (await fetch('/api/materials', { headers: { Authorization: 'Bearer ' + localStorage.getItem('gl_token') } })).json());
    const mat = mats.find((m) => m.title === 'How Plants Make Their Own Food');
    const reader = await newPage(ctx, 'reader');
    await reader.goto(`${BASE}/reader?m=${mat.id}`, { waitUntil: 'networkidle2' });
    await shot(reader, '05-reader-start');
    await reader.click('[data-mode="pointer"]');
    ok('struggle threshold card is shown before reading (set to 2 s)', await threshold(reader, 2));
    await reader.waitForSelector('#doc .w');
    await sleep(500);
    const n = await reader.$$eval('#doc .w', (e) => e.length);
    ok('reader rendered word spans', n > 100, `${n} words`);
    // simulate reading: move the mouse word by word over the first 60 words
    let hits = 0;
    for (let i = 0; i < 60; i++) {
      const box = await reader.$eval(`#doc .w[data-i="${i}"]`, (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
      await reader.mouse.move(box.x, box.y, { steps: 3 });
      await sleep(i === 25 ? 2600 : 260); // long dwell on word 25 -> difficult word help
      if (await reader.$eval(`#doc .w[data-i="${i}"]`, (el) => el.classList.contains('cur'))) hits++;
    }
    ok('pointer highlight follows the word being pointed at', hits >= 55, `${hits}/60 exact`);
    const ptr = await reader.$eval('#pointer', (el) => ({ on: el.classList.contains('on'), t: el.style.transform }));
    ok('moving pointer visible and positioned', ptr.on && ptr.t.includes('translate'), ptr.t);
    const cards = await reader.$$eval('.acard h4', (els) => els.map((e) => e.textContent.trim()));
    ok('smart assist appears on long dwell', cards.some((c) => /word/i.test(c)), cards.join(' | '));
    const live = await reader.evaluate(() => ({ wpm: document.querySelector('#mWpm').textContent, focus: document.querySelector('#mFocus').textContent, prog: document.querySelector('#mProg').textContent }));
    ok('live metrics update', +live.prog > 0 && +live.wpm > 0, JSON.stringify(live));
    await shot(reader, '06-reader-reading');
    // settings drawer
    await reader.click('#settingsBtn');
    await sleep(400);
    await shot(reader, '07-reader-settings');
    await reader.click('[data-close-drawer]');
    await sleep(600);
    // finish -> quiz -> results
    await reader.click('#finishBtn');
    await reader.waitForSelector('#quizForm', { timeout: 5000 });
    for (let q = 0; q < 3; q++) await reader.click(`input[name="q${q}"][value="1"]`);
    await shot(reader, '08-reader-quiz');
    await reader.click('#quizForm button[type=submit]');
    await reader.waitForSelector('a[href^="/report?id="]', { timeout: 8000 });
    await sleep(400);
    await shot(reader, '09-reader-results');
    sessionId = await reader.$eval('a[href^="/report?id="]', (a) => a.getAttribute('href').split('=')[1]);
    const quizTxt = await reader.$eval('.modal h3', (e) => e.textContent).catch(() => '');
    ok('session saved with server-graded quiz', !!sessionId && /Quiz: \d+%/.test(quizTxt), `session ${sessionId}, ${quizTxt}`);

    // report
    await reader.goto(`${BASE}/report?id=${sessionId}`, { waitUntil: 'networkidle2' });
    await sleep(800);
    const rep = await reader.evaluate(() => ({ heat: document.querySelectorAll('#heat > span[class^="h"]').length, tl: document.querySelectorAll('#tl span').length }));
    ok('report heatmap + state timeline', rep.heat > 20 && rep.tl > 5, JSON.stringify(rep));
    await reader.click('#replay');
    ok('report replay highlights words', await reader.waitForSelector('#heat .now', { timeout: 5000 }).then(() => true, () => false));
    await reader.screenshot({ path: SHOTS + '10-report.png', fullPage: true });

    // PDF material in both views
    const pdf = mats.find((m) => m.kind === 'pdf');
    for (const v of ['text', 'pages']) {
      const pr = await newPage(ctx, 'pdf-' + v);
      await pr.goto(`${BASE}/reader?m=${pdf.id}`, { waitUntil: 'networkidle2' });
      await pr.click(`#pdfView [data-v="${v}"]`);
      await pr.click('[data-mode="pointer"]');
      await threshold(pr);
      await pr.waitForSelector('#doc .w', { timeout: 15000 });
      await sleep(800);
      const words = await pr.$$eval('#doc .w', (e) => e.length);
      const box = await pr.$eval('#doc .w[data-i="5"]', (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
      await pr.mouse.move(box.x, box.y, { steps: 3 });
      await sleep(600);
      const cur = await pr.$eval('#doc .w.cur', (e) => e.dataset.i).catch(() => null);
      ok(`PDF ${v} view renders words & tracks`, words > 100 && cur === '5', `${words} words, current ${cur}`);
      await shot(pr, `11-pdf-${v}`);
      await pr.close();
    }

    // student mobile dashboard
    const mob = await newPage(ctx, 'student-mobile', { width: 390, height: 844, isMobile: true, hasTouch: true });
    await mob.goto(BASE + '/student', { waitUntil: 'networkidle2' });
    await sleep(1000);
    ok('student dashboard fits phone width', (await mob.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0);
    await shot(mob, '12-student-mobile');
    const mr = await newPage(ctx, 'reader-mobile', { width: 390, height: 844, isMobile: true, hasTouch: true });
    await mr.goto(`${BASE}/reader?m=${mat.id}`, { waitUntil: 'networkidle2' });
    await shot(mr, '13-reader-mobile-start');
    await ctx.close();
  }

  // ---------- gaze mode with Chrome's fake camera (no face): engine + calibration UI + graceful failure ----------
  {
    const ctx = await browser.createBrowserContext();
    const page = await login(ctx, 'student@demo.com', 'gaze');
    await page.goto(BASE + '/reader?m=1', { waitUntil: 'networkidle2' });
    await page.evaluate(() => localStorage.removeItem('gl_gaze_model_v3'));
    await page.click('[data-mode="gaze"]');
    await page.waitForSelector('.calib .calib-checks li', { timeout: 60000 });
    await sleep(1500);
    const st = await page.evaluate(() => ({ faceMesh: typeof window.FaceMesh, video: !!document.querySelector('#gazeCam video')?.srcObject,
      inSlot: document.querySelector('#gazeCam')?.classList.contains('in-slot'), checks: [...document.querySelectorAll('.calib-checks li')].map((l) => l.className) }));
    ok('iris gaze engine starts (camera + FaceMesh) and shows setup checklist', st.faceMesh === 'function' && st.video && st.inSlot && st.checks.length === 6, JSON.stringify(st));
    ok('checklist reports no face for a camera without a face', st.checks[0] === 'bad');
    await shot(page, '14-calibration-intro');
    await page.click('#calGo');
    await page.waitForSelector('.calib-target', { timeout: 5000 });
    await sleep(500);
    await shot(page, '15-calibration-target');
    ok('look-only calibration target shown', !!(await page.$('.calib-target')));
    await page.waitForFunction(() => /another try/.test(document.querySelector('.calib-card h2')?.textContent || ''), { timeout: 150000 });
    ok('calibration without a visible face fails gracefully (no bad model saved)', !(await page.evaluate(() => localStorage.getItem('gl_gaze_model_v3'))));
    await shot(page, '17-calibration-result');
    await ctx.close();
  }

  // ---------- teacher ----------
  {
    const ctx = await browser.createBrowserContext();
    const page = await login(ctx, 'teacher@demo.com', 'teacher');
    ok('teacher login redirects', page.url().endsWith('/teacher'));
    await sleep(800);
    await shot(page, '20-teacher-overview');
    const classes = await page.evaluate(async () => (await fetch('/api/classes', { headers: { Authorization: 'Bearer ' + localStorage.getItem('gl_token') } })).json());
    await page.goto(BASE + '/teacher#class/' + classes.find((c) => c.code === 'ENG8RD').id, { waitUntil: 'networkidle2' });
    await sleep(1200);
    const rows = await page.$$eval('tbody tr', (r) => r.length);
    ok('class page lists students', rows >= 4, `${rows} rows`);
    await page.screenshot({ path: SHOTS + '21-teacher-class.png', fullPage: true });
    await page.click('tbody tr');
    await sleep(1500);
    ok('student drill-down opens', /#student\//.test(page.url()));
    await shot(page, '22-teacher-student');
    for (const r of ['materials', 'meetings', 'classes']) {
      await page.goto(BASE + '/teacher#' + r, { waitUntil: 'networkidle2' });
      await sleep(700);
      await shot(page, '23-teacher-' + r);
    }
    // quiz builder modal
    await page.goto(BASE + '/teacher#materials', { waitUntil: 'networkidle2' });
    await sleep(500);
    await page.click('#textBtn');
    await page.click('#addQ');
    await sleep(300);
    await shot(page, '24-teacher-quiz-builder');
    // live monitor: a student pings, teacher sees it
    const sctx = await browser.createBrowserContext();
    const sp = await login(sctx, 'student@demo.com', 'student-live');
    await sp.evaluate(async () => fetch('/api/live', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('gl_token') }, body: JSON.stringify({ title: 'How Plants Make Their Own Food', progress: 42, state: 'struggling', wpm: 131, focus: 87, word: 'chlorophyll', alerts: 2, mode: 'gaze' }) }));
    await page.goto(BASE + '/teacher#live/' + classes.find((c) => c.code === 'ENG8RD').id, { waitUntil: 'domcontentloaded' });
    await sleep(3000);
    const liveTxt = await page.$eval('#liveGrid', (e) => e.textContent);
    ok('teacher live monitor shows the reading student', /Aarav/.test(liveTxt) && /42% done/.test(liveTxt) && /chlorophyll/.test(liveTxt));
    await shot(page, '25-teacher-live');
    // classroom: schedule a class now (the seeded ones may be in the past) and open it as the teacher
    const meetId = await page.evaluate(async (classId) => {
      const h = { Authorization: 'Bearer ' + localStorage.getItem('gl_token'), 'Content-Type': 'application/json' };
      const mats = await (await fetch('/api/materials', { headers: h })).json();
      const mat = mats.find((x) => x.title === 'How Plants Make Their Own Food');
      return (await (await fetch(`/api/classes/${classId}/meetings`, { method: 'POST', headers: h, body: JSON.stringify({ title: 'E2E guided reading', startsAt: Date.now(), durationMin: 30, materialId: mat.id }) })).json()).id;
    }, classes.find((c) => c.code === 'ENG8RD').id);
    await page.goto(BASE + '/classroom?id=' + meetId, { waitUntil: 'domcontentloaded' });
    await sleep(3500);
    const room = await page.evaluate(() => ({ video: !!document.querySelector('#openVideo2'), iframe: !!document.querySelector('.video iframe'), controls: /Start reading time/.test(document.querySelector('#controls')?.textContent || ''),
      paras: document.querySelectorAll('#para option').length, live: document.querySelector('#live')?.textContent || '', att: document.querySelector('#att')?.textContent || '' }));
    ok('classroom: class video opens beside the page, teacher controls, live reading, attendance', room.video && !room.iframe && room.controls && room.paras >= 3 && /Aarav/.test(room.live) && /joined/.test(room.att), JSON.stringify({ ...room, live: room.live.slice(0, 40), att: room.att.slice(0, 40) }));
    await shot(page, '26-classroom-teacher');
    await sctx.close();
    await ctx.close();
  }

  // ---------- parent ----------
  {
    const ctx = await browser.createBrowserContext();
    const page = await login(ctx, 'parent@demo.com', 'parent');
    ok('parent login redirects', page.url().endsWith('/parent'));
    await sleep(600);
    await shot(page, '30-parent-overview');
    await page.click('a[href^="#child/"]');
    await page.waitForSelector('#cWpm');
    await sleep(1000);
    await page.screenshot({ path: SHOTS + '31-parent-child.png', fullPage: true });
    const forbidden = await page.evaluate(async () => (await fetch('/api/students/3/analytics', { headers: { Authorization: 'Bearer ' + localStorage.getItem('gl_token') } })).status);
    ok('parent cannot see an unlinked student', forbidden === 403, String(forbidden));
    await page.goto(BASE + '/teacher', { waitUntil: 'networkidle2' });
    ok('parent is redirected away from teacher dashboard', page.url().endsWith('/parent'), page.url());
    await ctx.close();
  }
} catch (e) {
  results.push('FAIL  script error: ' + e.stack);
} finally {
  await browser.close();
  console.log(results.join('\n'));
  console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} passed`);
  console.log(errors.length ? '\nBrowser errors (the 403 from the access-control check is expected):\n' + [...new Set(errors)].join('\n') : '\nNo browser console errors.');
  process.exitCode = results.every((r) => r.startsWith('PASS')) ? 0 : 1;
}
