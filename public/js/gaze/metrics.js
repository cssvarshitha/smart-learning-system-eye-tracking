// Reading-behaviour analysis for one session. Fed one sample per gaze frame with the word the
// tracker selected; produces live state, struggle events and the final session summary.
// Cognitive states follow AI-GARA (focused / skimming / struggling / overloaded / zoning_out),
// using transparent rules normalised against the reader's own baseline.
import { cleanWord } from './engine.js';

export const STATES = ['focused', 'skimming', 'struggling', 'overloaded', 'zoning_out'];
const WINDOW = 6000; // ms of history used to classify the current state
// Struggle rule, tuned with tests/sim.mjs (normal vs struggling simulated readers).
export const STRUGGLE = { minRegs: 3, minRate: 0.3, mult: 2 };
// Help-prompt policy (in the spirit of AI-GARA's intervention limits), tuned with tests/sim.mjs.
export const ASSIST = { stuckMs: 900, stuckMult: 5, wordGap: 8000, otherGap: 20000, anyGap: 15000, rereadMin: 3 };

export class SessionRecorder {
  // stuckMs: the student's own struggle threshold - staying on one word longer than this is struggling
  // (null = the automatic rule from ASSIST). auto: false = the caller sets the state (read aloud).
  constructor(tokens, { baseline = {}, onEvent = () => {}, stuckMs = null, auto = true } = {}) {
    this.tokens = tokens;
    this.base = { fixMs: baseline.fixMs || 250, regression: Math.min(0.25, baseline.regression ?? 0.15) };
    this.onEvent = onEvent;
    this.stuckMs = stuckMs; this.auto = auto;
    const n = tokens.length;
    this.dwell = new Float64Array(n);
    this.visits = new Uint16Array(n);
    this.flagged = new Uint8Array(n);
    this.episodes = [];         // {i, start, dur, back}
    this.trace = [];            // [t, word, stateIdx] every 250 ms - drives replay + progress chart
    this.events = [];
    this.stateTime = Object.fromEntries(STATES.map((s) => [s, 0]));
    this.state = 'focused'; this.recent = [];
    this.on = 0; this.off = 0; this.away = 0;
    this.cur = -1; this.curStart = 0; this.prev = -1;
    this.transitions = 0; this.regressions = 0;
    this.t0 = null; this.last = null; this.lastTrace = -1e9; this.lastClassify = 0;
    this.offSince = null; this.cool = {};
  }

  // always: record even inside the help cool-downs (a crossed user threshold is always struggle)
  emit(type, t, data = {}, always = false) {
    const help = type === 'difficult_word' || type === 'reread';
    if (!always && this.cool[type] && t - this.cool[type] < (type === 'difficult_word' ? ASSIST.wordGap : ASSIST.otherGap)) return;
    if (!always && help && t - (this.lastHelp ?? -1e9) < ASSIST.anyGap) return;
    if (help) this.lastHelp = t;
    this.cool[type] = t;
    const e = { type, t: Math.round(t - this.t0), ...data };
    this.events.push(e);
    this.onEvent(e);
  }

  // status: 'on' (looking at text), 'off' (looking elsewhere on screen), 'away' (no face / tab hidden)
  sample(t, word, status) {
    if (this.t0 === null) { this.t0 = t; this.last = t; this.lastClassify = t; }
    const dt = Math.min(250, Math.max(0, t - this.last));
    this.last = t;
    const reading = status === 'on' && word >= 0 && word < this.tokens.length;

    if (reading) {
      this.on += dt;
      this.dwell[word] += dt;
      if (word !== this.cur) { this.close(t); this.cur = word; this.curStart = t; }
      if (this.offSince !== null && t - this.offSince > 4000) this.emit('focus_back', t, { word });
      this.offSince = null;
      if (this.auto) this.checkStuck(t, word); // read aloud flags the word it hesitates BEFORE itself
    } else {
      status === 'away' ? (this.away += dt) : (this.off += dt);
      this.close(t);
      if (this.offSince === null) this.offSince = t;
      else if (t - this.offSince > 4000) this.emit('focus_lost', t, { word: this.prev });
    }

    if (t - this.lastTrace >= 250) { this.lastTrace = t; this.trace.push([Math.round(t - this.t0), reading ? word : -1, STATES.indexOf(this.state)]); }
    if (t - this.lastClassify >= 1000) { this.stateTime[this.state] += (t - this.lastClassify) / 1000; this.lastClassify = t; if (this.auto) this.classify(t); }
  }

  // The caller decides the state (read aloud: speaking / hesitating / silent).
  force(state, t) {
    if (state === this.state) return;
    this.state = state; this.recent = [state, state, state];
    this.emit('state', t, { state }); this.cool.state = 0;
  }

  // One very long look at a word => difficult word. With the student's own threshold that is the rule
  // (any word of 3+ letters), it is always recorded and the state turns "struggling" at once.
  checkStuck(t, word) {
    const len = cleanWord(this.tokens[word]).length;
    const user = this.stuckMs != null;
    const thr = user ? this.stuckMs : Math.max(ASSIST.stuckMs, ASSIST.stuckMult * this.base.fixMs) + 40 * Math.max(0, len - 6);
    if (t - this.curStart <= thr || this.flagged[word] || len < (user ? 3 : 4)) return;
    this.flagged[word] = 1;
    this.emit('difficult_word', t, { word, text: cleanWord(this.tokens[word]), ms: Math.round(t - this.curStart) }, user);
    if (user && this.auto) this.force('struggling', t);
  }

  close(t) {
    if (this.cur < 0) return;
    const dur = t - this.curStart;
    if (dur >= 60) { // shorter selections are tracker jitter, not fixations
      const move = this.prev >= 0;
      const back = move && this.cur < this.prev;
      if (move) { this.transitions++; if (back) this.regressions++; }
      this.visits[this.cur]++;
      this.episodes.push({ i: this.cur, start: this.curStart, dur, back, move });
      this.prev = this.cur;
      if (back) this.checkReread(t);
    }
    this.cur = -1;
  }

  // Many regressions inside one region within 8 s, well above this reader's normal re-reading
  // rate => stuck on a sentence. (A fixed count alone fires constantly on webcam noise.)
  checkReread(t) {
    const recent = this.episodes.filter((e) => t - e.start < 8000);
    const backs = recent.filter((e) => e.back);
    const rate = backs.length / Math.max(1, recent.filter((e) => e.move).length);
    if (backs.length < ASSIST.rereadMin || rate <= this.highRate()) return;
    const span = recent.map((e) => e.i);
    const from = Math.min(...span), to = Math.max(...span);
    if (to - from < 40) this.emit('reread', t, { from, to });
  }

  highRate() { return Math.max(STRUGGLE.minRate, STRUGGLE.mult * this.base.regression); }

  classify(t) {
    const win = this.episodes.filter((e) => t - e.start < WINDOW);
    const offFrac = this.offSince !== null ? Math.min(1, (t - this.offSince) / WINDOW) : 0;
    const fix = win.length ? win.reduce((s, e) => s + e.dur, 0) / win.length : 0;
    const regs = win.filter((e) => e.back).length;
    const rate = regs / Math.max(1, win.filter((e) => e.move).length);
    const fwd = new Set(win.filter((e) => !e.back).map((e) => e.i)).size;
    const wpm = (fwd / WINDOW) * 60000;
    // Struggling = re-reading clearly above this reader's normal rate (not a fixed count).
    let s = 'focused';
    if (offFrac > 0.5) s = 'zoning_out';
    else if (regs >= STRUGGLE.minRegs && rate > this.highRate()) s = 'struggling';
    else if (win.length && fix > 2.2 * this.base.fixMs && wpm < 60) s = 'overloaded';
    else if (wpm > 450 && fix < 0.8 * this.base.fixMs) s = 'skimming';
    if (this.stuckMs != null && this.cur >= 0 && t - this.curStart > this.stuckMs) s = 'struggling'; // still past the threshold
    // 3-sample modal filter suppresses single-window noise (as in AI-GARA)
    this.recent.push(s);
    if (this.recent.length > 3) this.recent.shift();
    const counts = {};
    for (const r of this.recent) counts[r] = (counts[r] || 0) + 1;
    const mode = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
    if (mode !== this.state) { this.state = mode; this.emit('state', t, { state: mode }); this.cool.state = 0; }
  }

  // Words read = fixated words + single words skipped between two fixated ones (readers skip short words).
  wordsRead() {
    const d = this.dwell;
    let n = 0;
    for (let i = 0; i < d.length; i++) if (d[i] > 0 || (i > 0 && d[i - 1] > 0 && d[i + 1] > 0)) n++;
    return n;
  }

  live() {
    const mins = this.on / 60000;
    const read = this.wordsRead();
    const total = this.on + this.off + this.away;
    let furthest = -1;
    for (let i = this.dwell.length - 1; i >= 0; i--) if (this.dwell[i] > 0) { furthest = i; break; }
    return {
      wpm: mins > 0.05 ? Math.round(read / mins) : 0,
      focus: total ? Math.round((this.on / total) * 100) : 100,
      state: this.state,
      progress: this.tokens.length ? Math.round(((furthest + 1) / this.tokens.length) * 100) : 0,
      regressions: this.regressions,
    };
  }

  summary(t = this.last) {
    this.close(t);
    const n = this.tokens.length;
    const live = this.live();
    const read = this.wordsRead();
    const durs = this.episodes.map((e) => e.dur);
    const looked = [...this.dwell].filter((d) => d > 0).sort((a, b) => a - b);
    const median = looked.length ? looked[looked.length >> 1] : 0;
    const hard = new Map();
    for (let i = 0; i < n; i++) {
      const w = cleanWord(this.tokens[i]);
      // long dwell or a live flag => difficult; repeated visits alone only count for longer words
      // (short common words get revisited by ordinary re-reading).
      if (w.length < 4 || !(this.flagged[i] || (this.visits[i] >= 3 && w.length >= 6) || (this.dwell[i] > Math.max(800, 3 * median) && w.length >= 6))) continue;
      const h = hard.get(w) || { word: w, dwell: 0, visits: 0 };
      h.dwell += Math.round(this.dwell[i]); h.visits += this.visits[i];
      hard.set(w, h);
    }
    const difficult = [...hard.values()].sort((a, b) => b.dwell - a.dwell).slice(0, 30);
    const regressionRate = this.transitions ? this.regressions / this.transitions : 0;
    const stateTotal = Object.values(this.stateTime).reduce((a, b) => a + b, 0) || 1;
    const struggle = Math.round(
      40 * Math.min(1, regressionRate / 0.4) +
      30 * Math.min(1, difficult.length / (read / 40 + 1)) +
      30 * ((this.stateTime.struggling + this.stateTime.overloaded) / stateTotal));
    const r = (x) => Math.round(x * 10) / 10;
    return {
      durationS: r((this.last - this.t0) / 1000),
      metrics: {
        wordsTotal: n, wordsRead: read, wpm: live.wpm, fixations: durs.length,
        avgFixMs: durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0,
        regressions: this.regressions, regressionRate: Math.round(regressionRate * 1000) / 1000,
        focus: live.focus, struggle: Math.min(100, struggle), progress: live.progress,
      },
      states: Object.fromEntries(STATES.map((s) => [s, r(this.stateTime[s])])),
      difficult,
      detail: {
        tokens: this.tokens,
        dwell: Array.from(this.dwell, Math.round),
        visits: Array.from(this.visits),
        trace: this.trace,
        events: this.events,
      },
    };
  }
}
