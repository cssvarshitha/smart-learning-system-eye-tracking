// Charts + the shared "student analytics" panel used by the student, teacher and parent dashboards.
// Chart.js is loaded as a UMD <script> (window.Chart). Rules: one measure per chart (no dual
// axes), single series => no legend (the title names it), recessive grid, 2px lines, hover tooltips.
import { api, esc, fmt, icon, stateTag, STATE_LABEL } from './api.js';

export const STATE_ORDER = ['focused', 'struggling', 'skimming', 'overloaded', 'zoning_out'];
export const STATE_COLOR = { focused: '#2a78d6', struggling: '#eb6834', skimming: '#1baf7a', overloaded: '#eda100', zoning_out: '#e87ba4' };
const BRAND = '#0f6e66', INK2 = '#52606d', GRID = '#edf0f3';

let ready = false;
function setup() {
  if (ready || !window.Chart) return;
  ready = true;
  const d = Chart.defaults;
  d.font.family = 'Inter, system-ui, sans-serif';
  d.font.size = 12;
  d.color = INK2;
  d.maintainAspectRatio = false;
  d.plugins.legend.display = false;
  Object.assign(d.plugins.tooltip, { backgroundColor: '#0e1726', padding: 10, cornerRadius: 8, displayColors: false, titleFont: { weight: '600' } });
  d.scale.grid.color = GRID;
  d.scale.border.display = false;
}

const charts = new WeakMap();
function make(canvas, config) {
  setup();
  charts.get(canvas)?.destroy();
  const c = new Chart(canvas, config);
  charts.set(canvas, c);
  return c;
}

// Single-series line over time (crosshair-style index tooltip).
export function lineChart(canvas, labels, data, { label, suffix = '', min, max, color = BRAND, fill = true } = {}) {
  return make(canvas, {
    type: 'line',
    data: { labels, datasets: [{ label, data, borderColor: color, borderWidth: 2, tension: 0.3, spanGaps: true,
      backgroundColor: fill ? color + '14' : 'transparent', fill,
      pointRadius: data.length > 30 ? 0 : 4, pointHoverRadius: 6, pointBackgroundColor: color, pointBorderColor: '#fff', pointBorderWidth: 2 }] },
    options: {
      interaction: { mode: 'index', intersect: false },
      scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 8, maxRotation: 0 } }, y: { min, max, ticks: { maxTicksLimit: 5, callback: (v) => v + suffix } } },
      plugins: { tooltip: { callbacks: { label: (c) => `${label}: ${c.formattedValue}${suffix}` } } },
    },
  });
}

export function barChart(canvas, labels, data, { label, suffix = '', color = BRAND } = {}) {
  return make(canvas, {
    type: 'bar',
    data: { labels, datasets: [{ label, data, backgroundColor: color, borderRadius: 4, borderSkipped: 'start', maxBarThickness: 26, categoryPercentage: 0.8 }] },
    options: {
      interaction: { mode: 'index', intersect: false },
      scales: { x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 10 } }, y: { beginAtZero: true, ticks: { maxTicksLimit: 5, callback: (v) => v + suffix } } },
      plugins: { tooltip: { callbacks: { label: (c) => `${label}: ${c.formattedValue}${suffix}` } } },
    },
  });
}

// Cognitive-state distribution as labelled horizontal bars (text label + value on every bar).
export function stateBars(states) {
  const total = STATE_ORDER.reduce((s, k) => s + (states[k] || 0), 0);
  if (!total) return '<p class="muted small">No reading-state data yet.</p>';
  return STATE_ORDER.map((k) => {
    const pct = ((states[k] || 0) / total) * 100;
    return `<div class="hbar st-${k}"><span>${stateTag(k)}</span><span class="track"><i style="width:${pct.toFixed(1)}%"></i></span><span class="v">${Math.round(pct)}%</span></div>`;
  }).join('');
}

export function sparkline(values, color = BRAND) {
  const v = values.filter((x) => x != null);
  if (v.length < 2) return '<span class="muted small">-</span>';
  const min = Math.min(...v), max = Math.max(...v), span = max - min || 1;
  const pts = v.map((x, i) => `${((i / (v.length - 1)) * 86 + 2).toFixed(1)},${(22 - ((x - min) / span) * 18).toFixed(1)}`);
  const last = pts[pts.length - 1].split(',');
  return `<svg class="spark" viewBox="0 0 90 26" role="img" aria-label="Trend ${v[0]} to ${v[v.length - 1]}"><polyline fill="none" stroke="#94a3b8" stroke-width="1.5" points="${pts.join(' ')}"/><circle cx="${last[0]}" cy="${last[1]}" r="3" fill="${color}"/></svg>`;
}

export const delta = (v, suffix = '', invert = false) => {
  if (!v) return '';
  const good = invert ? v < 0 : v > 0;
  return `<span class="delta ${good ? 'up' : 'down'}">${v > 0 ? '▲' : '▼'} ${Math.abs(v)}${suffix} vs earlier</span>`;
};

export const stat = (label, value, unit = '', extra = '') =>
  `<div class="card stat"><div class="label">${label}</div><div class="value">${value}${unit ? `<small>${unit}</small>` : ''}</div>${extra}</div>`;

export function sessionsTable(sessions, { empty = 'No reading sessions yet.' } = {}) {
  if (!sessions.length) return `<div class="empty">${icon('book')}<p>${empty}</p></div>`;
  return `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Reading</th><th class="num">Time</th><th class="num">Speed</th><th class="num">Focus</th>
    <th class="num">Re-reading</th><th class="num">Struggle</th><th class="num">Quiz</th></tr></thead><tbody>
    ${sessions.map((s) => `<tr class="click" data-href="/report?id=${s.id}" tabindex="0">
      <td>${fmt.date(s.started_at)}</td><td>${esc(s.title)}</td><td class="num">${fmt.dur(s.duration_s)}</td>
      <td class="num">${Math.round(s.wpm || 0)} wpm</td><td class="num">${Math.round(s.focus || 0)}%${s.interruptions ? ` <span class="badge bad" title="Session paused ${s.interruptions} time(s): left the page, the camera or the text">${s.interruptions}× paused</span>` : ''}</td>
      <td class="num">${Math.round((s.regression_rate || 0) * 100)}%</td>
      <td class="num"><span class="badge ${s.struggle >= 50 ? 'bad' : s.struggle >= 30 ? 'warn' : 'ok'}">${Math.round(s.struggle || 0)}</span></td>
      <td class="num">${s.quiz_score == null ? '<span class="muted">-</span>' : Math.round(s.quiz_score) + '%'}</td></tr>`).join('')}
    </tbody></table></div>`;
}

export function wireRowLinks(root) {
  root.querySelectorAll('tr[data-href]').forEach((tr) => {
    const go = () => (location.href = tr.dataset.href);
    tr.onclick = go;
    tr.onkeydown = (e) => e.key === 'Enter' && go();
  });
}

// The full analytics panel for one student. `opts.compact` hides the recommendations block.
export async function renderStudentAnalytics(el, studentId, { you = false } = {}) {
  const a = await api(`/api/students/${studentId}/analytics`);
  const t = a.totals;
  const rec = a.recommendations;
  el.innerHTML = `
    <div class="grid g4">
      ${stat('Sessions', t.sessions, '', `<span class="muted small">${t.streak ? `${t.streak}-day streak 🔥` : 'No current streak'}</span>`)}
      ${stat('Reading time', fmt.mins(t.minutes).split(' ')[0], fmt.mins(t.minutes).split(' ')[1], `<span class="muted small">${t.words.toLocaleString()} words read</span>`)}
      ${stat('Avg. speed', Math.round(t.wpm), 'wpm', delta(a.change.wpm))}
      ${stat('Avg. focus', Math.round(t.focus), '%', delta(a.change.focus, '%'))}
      ${stat('Re-reading', Math.round(t.regression * 100), '%', '<span class="muted small">of eye movements go back</span>')}
      ${stat('Struggle score', Math.round(t.struggle), '/100', delta(a.change.struggle, '', true))}
      ${stat('Quiz average', t.quiz == null ? '-' : Math.round(t.quiz), t.quiz == null ? '' : '%')}
      ${stat('Last active', t.lastActive ? fmt.ago(t.lastActive) : 'Never')}
    </div>
    <div class="grid g2" style="margin-top:1rem">
      <div class="card"><div class="card-head"><h3>Reading speed per session</h3><span class="muted small">words / minute</span></div><div class="chart"><canvas id="cWpm" aria-label="Reading speed per session" role="img"></canvas></div></div>
      <div class="card"><div class="card-head"><h3>Focus per session</h3><span class="muted small">% of time on the text</span></div><div class="chart"><canvas id="cFocus" aria-label="Focus per session" role="img"></canvas></div></div>
      <div class="card"><div class="card-head"><h3>Reading time, last 14 days</h3><span class="muted small">minutes</span></div><div class="chart"><canvas id="cDaily" aria-label="Minutes read per day" role="img"></canvas></div></div>
      <div class="card"><div class="card-head"><h3>Reading behaviour</h3><span class="muted small">share of reading time</span></div>${stateBars(a.states)}
        <p class="muted small" style="margin-top:.75rem">Detected from eye movements: long fixations, re-reading, fast skipping and looking away.</p></div>
    </div>
    <div class="grid g2" style="margin-top:1rem">
      <div class="card"><div class="card-head"><h3>${icon('sparkles').replace('<svg', '<svg style="width:18px;vertical-align:-3px;color:var(--brand)"')} ${you ? 'Personalised tips for you' : 'Insights & recommendations'}</h3></div>
        <div class="list">${rec.tips.map((r) => `<div class="item"><div class="ico">${icon(r.kind === 'praise' ? 'check' : r.kind === 'vocab' ? 'bookmark' : r.kind === 'focus' ? 'target' : 'sparkles')}</div><div><h4>${esc(r.title)}</h4><p>${esc(r.detail)}</p></div></div>`).join('')}</div>
        ${rec.materials.length ? `<h4 style="margin:1rem 0 .5rem">Suggested next ${rec.struggling ? '(easier, to build confidence)' : '(a bit more challenging)'}</h4>
          <div class="list">${rec.materials.map((m) => `<div class="item"><div class="ico">${icon('book')}</div><div class="grow"><h4>${esc(m.title)}</h4><p>${esc(m.level || '')}</p></div>${you ? `<a class="btn sm" href="/reader?m=${m.id}">Read</a>` : ''}</div>`).join('')}</div>` : ''}
      </div>
      <div class="card"><div class="card-head"><h3>${icon('bookmark').replace('<svg', '<svg style="width:18px;vertical-align:-3px;color:var(--brand)"')} Word bank</h3><span class="muted small">words that slowed reading down</span></div>
        ${a.wordBank.length ? `<div class="chips">${a.wordBank.slice(0, 30).map((w) => `<span class="chip" title="Difficult in ${w.count} session(s)">${esc(w.word)}${w.count > 1 ? ` <b>×${w.count}</b>` : ''}</span>`).join('')}</div>` : '<p class="muted">No difficult words detected yet.</p>'}
      </div>
    </div>
    <div class="card" style="margin-top:1rem"><div class="card-head"><h3>Recent reading sessions</h3><span class="muted small">select a row for the full report</span></div>${sessionsTable(a.sessions)}</div>`;
  const labels = a.trend.map((x) => fmt.date(x.t));
  lineChart(el.querySelector('#cWpm'), labels, a.trend.map((x) => Math.round(x.wpm || 0)), { label: 'Speed', suffix: ' wpm' });
  lineChart(el.querySelector('#cFocus'), labels, a.trend.map((x) => Math.round(x.focus || 0)), { label: 'Focus', suffix: '%', min: 0, max: 100 });
  barChart(el.querySelector('#cDaily'), a.daily.map((d) => new Date(d.day).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })), a.daily.map((d) => d.minutes), { label: 'Reading', suffix: ' min' });
  wireRowLinks(el);
  return a;
}

export { STATE_LABEL };
