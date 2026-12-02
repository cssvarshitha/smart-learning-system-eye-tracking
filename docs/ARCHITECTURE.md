# GazeLearn - Architecture, Phases and Design Decisions

**Project:** Smart Learning System Using Eye Tracking (final-year project)
**Product name used in the UI:** GazeLearn

This document explains *what* was built, *why* each decision was taken, and *how* the core
eye-tracking pipeline works. It is written to support the project report and viva.

---

## 1. Requirements summary

| Area | Requirement | Where it lives |
|---|---|---|
| Homepage | Explain the project, problem, features, eye tracking, audiences | `public/index.html`, `public/js/home.js` |
| Roles & auth | Student / Teacher / Parent sign-up & login, role-based access | `server/index.js` (auth, `canView`), `public/login.html` |
| Linking | Class codes (teacher -> students), link codes (student -> parent) | `classes`, `enrollments`, `parent_links` tables |
| Core feature | Real-time eye tracking, exact word detection, moving pointer, live highlight | `public/js/gaze/*`, `public/js/reader.js` |
| Reading support | Text sizes, paragraphs, scrolling, PDF | `public/js/reader.js` (pdf.js reading view + original pages) |
| Analysis | Fixations, regressions, focus loss, struggle, reading states | `public/js/gaze/metrics.js` |
| Dashboards | Student, teacher, parent with graphs | `public/js/{student,teacher,parent,charts}.js`, `public/report.html` |
| Advanced | Struggle detection, online classes, AI assistance, recommendations | `metrics.js`, `classroom.html`, `server/ai.js`, `server/analytics.js` |
| Platforms | Web, desktop, mobile/tablet | Responsive web + PWA + Electron (`desktop/`) |

---

## 2. Reference repositories - what was reused

**WebGazer.js (brownhci/webgazer, v3.5.3).** Used as the gaze backend in the first version and
studied in detail: MediaPipe FaceMesh eye-patch extraction, then ridge regression from 10x6 eye
images to the screen. Real-camera tests exposed two hard limits (section 6.5): it keeps only the
**last 50 training samples**, so a full calibration is overwritten, and it has no iris or head-pose
information. GazeLearn now runs its own model (section 6.2). It reuses WebGazer's eye-patch idea as
one feature group, and the MediaPipe model files shipped in the webgazer package.

**AI-GARA (Cjayy77/AI-GARA).** The public repository contains the README, server, demo page and
a decision-tree classifier; the extension's `src/` pipeline was never published (verified in the
git history). Its *design* was reused:
- the five cognitive states (focused, skimming, struggling/confused, overloaded, zoning out);
- rolling-window gaze features, a 3-sample modal filter for state smoothing, personal baselines;
- 9-point dot calibration plus a reading calibration on real words;
- focus ruler, clicks as extra training data, a quality gate, and an intervention cool-down policy;
- an LLM backend for "explain / simplify / summarise".

Its synthetic-data decision tree was **not** reused: its features were computed by unpublished
code with unknown units, and its own README warns that saccade features mostly measure tracker
noise. GazeLearn uses transparent rules normalised to each reader's own baseline instead.

**What is new in GazeLearn:** word-level mapping (the Bayesian word tracker), the moving pointer,
dynamic highlighting, the text fine-tuning + validation calibration that measures error and bias,
click-to-correct and re-center, PDF word layers, session recording, struggle events, and the whole
multi-role platform.

---

## 3. Technology stack (and why)

| Layer | Choice | Reason |
|---|---|---|
| Server | Node.js 22.13+ / Express 5 | One language front to back; Express is widely taught and easy to explain |
| Database | SQLite via built-in `node:sqlite` | Zero setup, one file, no native module to compile on Windows |
| Auth | `crypto.scrypt` password hashes + random bearer tokens (SHA-256 stored) | Standard library only, no JWT secret management |
| Frontend | Plain HTML/CSS + ES modules (no build step) | Runs anywhere, easy to read, nothing to compile for a demo |
| Gaze | MediaPipe FaceMesh with iris refinement + own regression model (`model.js`) | Any webcam, on-device, offline; iris + eyelid + head-pose features are far more informative than eye images alone |
| PDF | pdf.js (legacy build) | Text extraction for reading view, canvas + text layer for original pages |
| Charts | Chart.js 4 | Lightweight, accessible tooltips, no framework needed |
| AI | Anthropic Claude via official SDK (optional) | Explanations for struggling readers; offline fallback keeps it working without a key |
| Video classes | Jitsi Meet rooms (or any Zoom/Meet link) | Free, no server to host, embeddable |
| Live monitor | Server-Sent Events | One-way server push without WebSocket libraries |
| Desktop | Electron 38 (runs the same server in-process) | Native window + camera permission, installer via electron-builder |
| Mobile/tablet | Responsive CSS + PWA (manifest + service worker) | Installable on Android/iOS/ChromeOS without app-store builds |

Runtime dependencies: `express`, `webgazer`, `pdfjs-dist`, `chart.js`, `@anthropic-ai/sdk`. Nothing else.

---

## 4. Folder structure

```
4TH YEAR PROJECT/
├─ package.json            npm start / npm test / npm run seed
├─ README.md               how to install, run and demo
├─ .env.example            optional settings (PORT, ANTHROPIC_API_KEY, DB_PATH)
├─ server/
│  ├─ index.js             Express app: auth, roles, classes, links, materials, sessions,
│  │                       analytics, notes, online classes, live SSE, AI, static files
│  ├─ db.js                SQLite schema + query helpers + password hashing
│  ├─ analytics.js         readability, per-student analytics, recommendations, teacher flags
│  ├─ ai.js                Claude assist (explain/simplify/summarise) + offline fallback
│  └─ seed.js              built-in library, demo accounts, simulated reading history, sample PDF
├─ public/                 everything the browser loads
│  ├─ index.html           project homepage (live tracking demo)
│  ├─ login.html           login / sign-up for all three roles
│  ├─ student.html  teacher.html  parent.html   dashboards (hash-routed)
│  ├─ reader.html          eye-tracking reader
│  ├─ report.html          per-session report (reading path, heatmap, replay)
│  ├─ classroom.html       online class (video + reading activity + live monitor)
│  ├─ css/app.css, css/reader.css
│  ├─ js/api.js            fetch/auth helpers, app shell, router, icons
│  ├─ js/charts.js         shared analytics panel used by all three dashboards
│  ├─ js/gaze/engine.js    One-Euro filter, word tracker, calibration stats (pure, tested)
│  ├─ js/gaze/metrics.js   session recorder: fixations, regressions, states, events (pure, tested)
│  ├─ js/gaze/model.js     iris/eyelid/head-pose features + per-user regression (pure, tested)
│  ├─ js/gaze/tracker.js   camera + MediaPipe + calibration UI (browser only)
│  ├─ js/reader.js, home.js, student.js, teacher.js, parent.js
│  └─ manifest.webmanifest, sw.js, icon.svg   (PWA)
├─ desktop/                Electron desktop app (main.mjs, icon.png, build config)
├─ tests/
│  ├─ gaze.test.mjs        engine + metrics unit tests
│  ├─ api.test.mjs         full role workflow against a real server + temp DB
│  └─ sim.mjs              reading/webcam simulator and accuracy benchmark
├─ docs/ARCHITECTURE.md    this file
└─ data/app.db             created on first run (auto-seeded with demo data)
```

---

## 5. Development phases and milestones

### Phase 1 - Core system (complete)
| # | Milestone | Status |
|---|---|---|
| 1.1 | Study references; decide stack; folder layout | Done |
| 1.2 | Database schema, auth (scrypt, tokens), role guards | Done |
| 1.3 | Classes + class codes, parent link codes | Done |
| 1.4 | Gaze engine: smoothing, word tracker, calibration statistics; simulation benchmark & unit tests | Done |
| 1.5 | Reader: word spans, moving pointer, live highlight, auto-scroll, settings, pointer/touch mode | Done |
| 1.6 | Gaze estimation + calibration (first WebGazer; then own iris/head-pose model, section 6.5) | Done |
| 1.7 | PDF support (reading view + original pages with word layer) | Done |
| 1.8 | Session recording + save; basic dashboards & session report | Done |
| 1.9 | Homepage, login/sign-up, responsive layout | Done |

### Phase 2 - Advanced integrations (complete)
| # | Milestone | Status |
|---|---|---|
| 2.1 | Struggle detection: difficult words, re-read loops, focus loss, reading states with personal baseline | Done |
| 2.2 | Smart assistance: definitions, pronunciation, read-aloud with word highlight, AI explain/simplify/summarise | Done |
| 2.3 | Comprehension quizzes (teacher quiz builder, server-side grading) | Done |
| 2.4 | Analytics: trends, daily time, states, word bank, struggle score, readability | Done |
| 2.5 | Personalised recommendations (rule-based, explainable) + next readings matched to level | Done |
| 2.6 | Teacher class insights, attention flags, assignment completion, notes to students | Done |
| 2.7 | Online classes (Jitsi) + live reading monitor (SSE) | Done |
| 2.8 | Session report: reading path, state timeline, attention heatmap, replay | Done |
| 2.9 | PWA install + Electron desktop app + packaged Windows build | Done |

### Possible future work (Phase 3)
- Collect labelled real-world gaze sessions and fit the state thresholds (or a small classifier) to them.
- Per-student adaptive text difficulty (simplified versions generated in advance).
- Teacher-authored vocabulary sets driven by class-wide difficult words.
- Native iOS/Android wrapper (Capacitor) if app-store distribution is required.

---

## 6. Eye-tracking pipeline

```
 webcam frame (1280x720 requested; processed in the browser, never uploaded)
     |
 MediaPipe FaceMesh with iris refinement -- 478 landmarks (eye corners, eyelids, 2 irises, face)
     |
 Features per frame (model.js):
   - iris centre inside each eye, horizontal + vertical (normalised by eye width)
   - eyelid opening + upper-lid position (main cue for looking up/down)
   - head pose: roll, yaw, pitch (2 estimates each), face position, distance (eye spacing)
   - quadratic + interaction terms; optional 10x6 normalised eye-patch brightness (WebGazer idea)
   - blinks detected (eyelid opening < 60% of the user's typical) and skipped
     |
 Personal ridge-regression model -> screen (x, y). Feature set + regularisation chosen per user by
 leave-one-point-out cross-validation on their own calibration; every sample is kept
     |  raw gaze ~30 Hz
 GazeSmoother:  median-of-3 -> One-Euro filter (light, low-lag)
     |
 WordTracker - discrete Bayes filter (HMM forward pass) over on-screen words in reading order
     |  { word index, on-text? }
 Reader UI: highlight word, glide pointer under it, focus ruler, auto-scroll, "you moved" warning
 SessionRecorder: dwell per word, fixations, regressions, states, events -> assistance + report
```

### 6.1 Why a Bayesian word tracker
Snapping each gaze sample to the nearest word fails with webcam data. Vertical error is often
larger than the line spacing, so the pointer jumps between lines. The WordTracker keeps a
probability for every visible word and updates it every frame:

1. **Prediction (reading model).** Readers mostly stay on a word, otherwise move to the next word
   (sometimes skip one); regressions are less likely; a small uniform "jump" probability allows
   moving anywhere. Words are stored in reading order, so the word after the last word of a line
   is the first word of the next line. The pointer therefore changes line only on a natural
   return sweep, never because of vertical noise.
2. **Update (evidence).** Each word's probability is multiplied by a Gaussian likelihood of the
   gaze point given the word's box. The horizontal width (sigma) is about 2.4× the per-sample error
   measured during calibration, so the reading model dominates. The **vertical** width is a further
   2.5× wider: real webcam error drifts slowly, which makes vertical gaze weak evidence for which
   line you are on. Line changes therefore come mainly from the reading sequence (left-to-right
   progress, then a return sweep).
3. **Off-text detection.** If the gaze is more than ~3 sigma from every word, the reader is
   looking away; the pointer freezes and focus time stops counting.

Only words inside the viewport (paragraph/page blocks) are considered, so cost stays small even
for long PDFs. Word boxes are measured in page coordinates, so scrolling needs no re-measuring.

### 6.2 Calibration
1. **Setup checklist (live).** Face visible, comfortable distance (eye spacing in the image), face
   centred, head straight, enough light on the eyes, no strong reflections on glasses. Each item
   shows exactly what to change.
2. **15 look-only targets** (5 x 3 grid covering the screen, shown in random order): a dot shrinks
   while ~0.9 s of non-blink frames are recorded after a 0.7 s settle time. There is no clicking, so
   the hand does not pull the eyes or head.
3. **Text fine-tuning:** about 12 real words across the visible lines are highlighted and recorded,
   so the model is trained where the text actually is.
4. **Model fitting:** leave-one-point-out cross-validation picks the feature set and ridge strength.
5. **Validation on 6 fresh points.** This measures mean error in px and in *lines of text*, sets the
   word tracker's trust (sigma), and then is added to the training data.
6. **Head-movement step:** keep looking at 3 dots while gently moving the head, so the model learns to
   compensate small head movements.
7. **Improve** adds another round (15 points + extra points around the worst areas of the last
   check) to the same model, so accuracy accumulates. **Test with a gaze dot** shows the live estimate.
8. **During reading:** clicking a word, or pressing **R** and looking at the flashed word, adds
   weighted training samples and refits instantly. If the head moves well away from the calibration
   pose, the reader shows "You moved - return to your calibration position".

The model is saved in the browser, so next time a 6-point quick check is enough. If accuracy has
dropped (the user is sitting differently), a full calibration is recommended. An opt-in checkbox
saves numeric calibration data (features and targets, no images) to `data/calibrations/` for offline
tuning.

Online automatic drift correction was implemented and evaluated in simulation, then removed: it
reinforced wrong-line lock-in (accuracy fell from 47% to 17%). Explicit training from clicks is
both simpler and better.

### 6.3 Measured accuracy (simulation benchmark)
`npm run bench` (`tests/sim.mjs`) simulates a reader (fixations 200-450 ms, skips, regressions,
return sweeps) on the reader's default layout (26 px text, line-height 2.1, 900 px column). It
then adds webcam error. Two error models are used:

- **Idealised:** independent Gaussian noise per frame, plus small drift and 3% outliers.
- **Real-webcam-like:** temporally correlated error (AR(1), ~400 ms correlation) plus white noise.
  This is how WebGazer actually behaves: the estimate sits off-target for hundreds of milliseconds,
  then wanders. It was added after the first real-camera test (section 6.4).

Accuracy is measured after the first 150 ms of each fixation. "Basic" is the word tracker with
fixed calibration; "reading mode" adds the start-word step, return-sweep transitions, line-by-line
drift correction and jump detection (sections 6.6-6.7), which is what the reader uses for webcam gaze:

| Condition | Exact word: raw / basic / **reading mode** | Correct line: raw / basic / **reading mode** |
|---|---|---|
| Idealised white noise (55 px) | 22% / 77% / **66%** | 39% / 99.5% / **99.5%** |
| Real-webcam-like, good calibration (~90 px) | 15% / 52% / **45%** | 31% / 93% / **90%** |
| Like the logged real sessions (offset + slow drift + vertical squeeze) | 10% / 17% / **45%** | 23% / 39% / **88%** |
| Good calibration + reader jumping between paragraphs | 23% / 38% / **51%** | 42% / 70% / **84%**; re-locks ~1.4 s after a jump |
| Fast drift (120 px/min), no accuracy checks | 6% / 9% / **29%** | 15% / 24% / **64%** |
| Fast drift + automatic paragraph checks (section 6.8) | 7% / 23% / **34%** | 19% / 53% / **73%** |
| Real 9 fps camera (section 6.14), reading | 17% / 44% / **46%** | 38% / 86% / **98%** |
| Real 9 fps camera + reader jumping between paragraphs | 17% / 41% / **41%** | 38% / 78% / **81%**; right paragraph ~0.5 s after a jump |

Reading mode gives up a little exact-word accuracy in ideal conditions, in exchange for staying on
the correct line when the calibration drifts. That is the failure students actually saw.

Behaviour analysis on ~135 px webcam noise: a normal reader is labelled "struggling" about 6% of
the time and gets about 0.9 help prompts per minute, and a genuinely struggling reader is detected
55% of the time. Most automatic word-help prompts (67-100% across runs) land on words the simulated
reader really stalled on.

Takeaways: with a webcam the system reliably follows **which line** you are reading, and the exact
word about half the time (otherwise usually one word away). The analysis is therefore built to be
robust to that uncertainty (section 7), and the reader offers click-to-correct.

### 6.4 Lesson from the first real-camera session
The first real test (a student reading *How Plants Make Their Own Food*, calibration error 143 px)
produced a 100% quiz score but was labelled "struggling" for 196 of 200 s, with a 38% re-reading
rate and 8 help pop-ups. The stored trace showed why:

- 39 of the 63 backward steps were only 1-2 words: the pointer was oscillating between neighbours.
  The word "chlorophyll" was entered 25 times.
- The original simulator used independent noise, so it never showed this behaviour.

Three changes followed, all re-tuned on the correlated-noise simulator:

1. Correlated noise was added to the benchmark.
2. The vertical likelihood was widened and the move probability lowered (correct line on ~135 px
   noise: 48% → 86%).
3. The struggle and re-read rules became relative to the reader's own baseline, and the prompt
   policy was tightened.

Replaying the recorded trace through the new analysis cut "struggling" time from 196 s to 56 s and
the pop-ups from 8 to 4, even with the old tracker's jitter still in the data. Two other ideas were
measured and dropped because they did not help: precision windows (treating ±k words as one place)
and backward-move hysteresis.

### 6.5 Lesson from the second real-camera session: replacing WebGazer's model
After the analysis fixes, a second session reported 55% calibration accuracy (about 180 px), and the
pointer sat on the second paragraph while the first line was being read. Better lighting and
sitting still did not help. Two causes:

1. **WebGazer forgets the calibration.** Its regression keeps a ring buffer of only the last 50
   click samples (`dataWindow = 50` in `util_regression.mjs`). The 9-point calibration produced 45
   samples, the text fine-tuning another 72, so the dots were overwritten. The model was left
   trained on a handful of words near the top of the page, which explains the large vertical error.
2. **Eye images alone carry little vertical information and no head pose.** A slight head movement
   changes the 10x6 eye patches as much as an eye movement does.

The replacement (`model.js`) uses MediaPipe's iris landmarks (already shipped with the project, so
no new download), eyelid geometry and head pose, keeps all samples, and chooses the model per user by
cross-validation. Unit tests on a synthetic 3D face check the maths, including compensation for a
head shift after calibration. Real-camera accuracy is reported by the calibration screen itself
(error in px and in lines), and the opt-in calibration log allows tuning on real data.

**Physical limit (honest statement).** A laptop webcam sees the iris as roughly 10-15 pixels.
Published webcam eye trackers reach about 1.5-3 degrees of visual angle, which is 60-130 px at a
normal reading distance. Correct paragraph and line are realistic with good calibration and the
reading model. The *exact* word every time is not achievable with a webcam (even dedicated infrared
eye trackers are +-0.5 degrees), which is why the reader adds the reading model, click-to-teach and
analysis that tolerates +-1 word.

### 6.6 Lesson from the third real-camera session: calibrations drift
With the new model the user reached "Good" (about 90 px) after two *Improve* rounds. Reading the
first paragraph, the pointer still sat on the second paragraph, and auto-scroll pulled the page back
there after a manual scroll. Analysis of the logged calibration data (`data/calibrations/`):

- Held-out error was dominated by a **vertical bias**, about 55 px (predictions too low), not by
  random scatter.
- The bias **varied over time**: dots at the same height had different errors minutes apart. The
  face also slowly drifted down in the camera during each round. With dots shown top-to-bottom in
  a fixed order, posture drift lined up with dot height.
- A second-stage "stretch" correction did not help: the mapping drifts rather than being simply
  compressed.

In other words, any one-off webcam calibration goes stale within minutes. The fixes:

1. **Randomised dot order** in every calibration round, so drift cannot masquerade as gaze.
2. **Start-word step:** reading begins with "Look at the highlighted word to begin". One second of
   gaze on a known word measures the current offset directly, and the pointer starts on the right
   line. It is repeated after recalibrating. (Since section 6.8 it teaches the model instead.)
3. **Return-sweep transitions** in the word tracker: probability mass in the right part of a line
   can jump to the start of the next line. A big leftward jump therefore means "next line" even if
   the pointer was slightly behind; previously the tracker fell one line behind.
4. **Line-by-line drift correction:** when a line has been read through (at least half its words,
   in order) and the eyes sweep to the next line, the average gaze on that line is compared with the
   line's real position and the offset is updated (rate 0.4 vertical, 0.3 horizontal). It learns only
   from complete lines followed by a normal return sweep. A naive per-sample version, tried earlier,
   locked onto wrong lines.
5. **Weaker vertical evidence** (`yTrust` 4): line identity comes mostly from the start word, the
   reading sequence and return sweeps. A separate unwidened check still detects looking away.
6. **Click-to-teach:** clicking a word retrains the model and resets the tracker offset to the
   remaining error.
7. **Auto-scroll fix:** it scrolls only on steady forward reading at the bottom of the screen, and
   never within 5 s of a manual scroll (wheel, touch, keys or scrollbar).

Also from this session: reading distance is no longer limited to arm's length (any distance with the
whole face visible, roughly 25-80 cm), and a glasses-reflection check was added to the setup
checklist.

### 6.7 Lesson from the fourth real-camera session: jumps and head movement
The fourth session reached about 76 px (1.4 lines) after three rounds. The first paragraph tracked
well, but when the reader jumped to the middle of the second paragraph the pointer did not follow,
and the gaze dot was least accurate at the top-right. The session trace showed the pointer
leaving the right line at the paragraph boundary and racing ahead. Line correction then learned
from the wrong place, because reading mode trusts vertical gaze so little that a deliberate jump
looked like noise.

1. **Jump detection.** The vertical gap between the (corrected) gaze and the pointer's line is
   smoothed (150 ms). If it stays above max(2.5 line pitches, 3.5 x the measured gaze error) for
   150 ms, the tracker spends 500 ms in *re-lock* mode: plain vertical trust and a high jump
   probability, so the gaze decides where the pointer goes. Then reading mode resumes. In
   simulation, the re-lock time after a paragraph jump fell from about 2.3 s to about 1.2-1.4 s,
   with no loss elsewhere. The threshold scales with the user's own error, so noisy calibrations
   don't trigger false jumps.
2. **Plausibility gate on line correction:** a line whose gaze sits more than 2.5 line pitches away
   is not learned from (wrong paragraph); ordinary drift is still corrected.
3. **Head-movement step in calibration:** keep looking at 3 dots while gently moving the head
   (one dot in *Improve* rounds). This teaches the model how head movement changes the eye
   image. On the synthetic face, error after a head movement fell from 36 px to 23 px.
4. **Targeted Improve rounds:** each round adds 4 points around each of the two worst areas of the
   last accuracy check, for example the top-right corner.
5. Richer per-eye curve features for the screen edges were tested on the real logs and **not**
   adopted: no improvement, and the edge error changed direction between sessions. The edges
   simply need more calibration data, which point 4 provides.

**Head movement guidance.** Small, natural head movements are compensated. Moving the eyes and
keeping the head roughly where it was during calibration still gives the best accuracy. Large
movements (leaning in, turning away) show the "You moved" warning; return to the position or
recalibrate.

### 6.8 Keeping the calibration fresh while reading (teach on known words + paragraph checks)
A review of current webcam eye tracking (late 2026) found no method that removes the webcam limit:
1° of gaze moves the iris about a third of a webcam pixel. The best published systems (Labvanced
Eye Tracking 2.0: median 1.8°, 1.4° with a 4-5 minute calibration; WebEyeTrack, ECCV 2026: 2.32 cm
on phone/tablet data) are in the same range as GazeLearn's ~76-120 px. Labvanced's main idea is
re-checking the calibration regularly during the task. Both points were measured on the logged real
calibrations (`data/calibrations/`, latest accuracy check held out):

- Seven training changes to the model (frame averaging, outlier trimming, recency weighting, finer
  regularisation, geometry only) gave no consistent gain: the model is at the limit of its inputs.
- About a quarter of the held-out error (136 -> 103 px) is a shared offset that **changes over
  minutes**, so it must be corrected while reading.
- Using one known-word look to **teach the model** (as click-to-teach does) lowered the error at
  other screen points in 16/22 cases near the word (146 -> 126 px) and 13/22 far away. **Shifting
  by the measured offset only** - what the start-word step used to do - helped in about half of the
  cases, i.e. not reliably: the error is not the same everywhere on the screen.

Changes:

1. The **start-word step teaches the model** with its 1.1 s of gaze, like a word click.
2. **Automatic accuracy checks:** when the pointer moves on to the first words of a new paragraph
   and nothing has taught the tracker for 30 s, that word is highlighted ("Quick accuracy check")
   for ~1.8 s and the model learns from it. Interval tuned in `tests/sim.mjs`; reading time and
   focus are unaffected because they count on-text samples only. Can be switched off in Settings.
3. Only the newest 20 taught looks are kept, so the saved model stays small and refits stay fast.
4. When calibration error is above 1.5 lines, the reader offers wider line spacing (2.1 -> 2.6):
   in simulation 2.1 -> 2.8 adds 3-6 points of line accuracy.

A browser test with scripted gaze (perfect eye positions, 0.45 s per word) confirmed the flow:
the check appears only on a paragraph's first word, at least 30 s after the previous teach, and the
pointer continues afterwards. It also showed that the horizontal part of line-by-line drift
correction slowly learns the pointer's own one-word lag as an offset (exact word fell from 18/24 to
7/44 per paragraph with the old code; the new code recovers after each check, 36/44). Turning it
off was tested in simulation and was better without paragraph checks but slightly worse with them,
so the tuned value (0.3) was kept.

Not adopted: WebEyeTrack's neural model (MIT, npm v0.0.2) would add TensorFlow.js and a second
MediaPipe pipeline, and its benefit on a laptop cannot be measured from the logs (they store
features, not video).

### 6.9 Fifth real-camera session: paragraph jumps, calibration effort, focus mode
The user reached "Good" (~89 px) after one *Improve* round. Reading tracked well, but jumping from
the 2nd line of one paragraph to the 1st line of the next left the pointer in the first paragraph.
Two more requirements came from the project review: students cannot spend a long time calibrating
before every study session, and a session must be strictly supervised (no other tabs, no walking
away, no stopping).

**Paragraph jumps.** Jump detection needs the gaze to move max(2.5 lines, 3.5 x gaze error) - about
4-5 lines at 89 px - so a ~3-line jump was treated as noise. Measured in `tests/sim.mjs` with new
jump scenarios (`jumpRange`, `jumpToPara`) and a paragraph-accuracy metric:

- Lowering the jump threshold re-locked faster but caused false jumps (normal reading 85% -> 73%
  correct line).
- A paragraph-level detector (gaze averaged ~350 ms sitting in another paragraph), also gated on the
  gaze being near the left edge, was always net worse than the current tracker. Not adopted.
- **Wider lines** help in every scenario (12 seeds, line spacing 2.1 -> 2.6): jumps between
  paragraphs like the logged sessions 60% -> 72% correct line and 86% -> 93% correct paragraph;
  2-5 line jumps 56% -> 63% / 85% -> 89%; ordinary reading 84.5% -> 87%. Eye-tracking mode now uses
  line spacing 2.6 unless the student chose a spacing.

With accurate gaze the tracker reaches the new paragraph in about a second. When the pointer stays
behind no matter where the reader looks, the gaze estimate itself is off there (the gaze-dot test
also looked inaccurate), so **clicking the word** remains the fix: it re-anchors and also teaches
the model that screen area.

**Calibrate once.** A saved calibration now opens with "Welcome back" and a one-click *Start
reading* (no dots); the live checklist says whether the student sits as they did when calibrating
and suggests a 10 s *Quick check* otherwise. The start word, the paragraph checks (every 15 s
instead of 30 s when the calibration is above 100 px) and word clicks keep improving it while
reading, and the result screen no longer pushes repeated *Improve* rounds. A calibration is only
reused on the same screen setup (full screen and viewport size), because the model maps to
viewport pixels.

**Focus mode (students).** Sessions run in full screen. Any of these pauses the session behind a
full-screen notice until the student presses *Resume* (which also re-anchors on the current word):

| Trigger | Detected by |
|---|---|
| Another tab, window or app | `visibilitychange`, or window `blur` lasting > 1 s |
| Leaving full screen | `fullscreenchange` |
| Walking away | no face for 5 s (eye tracking) |
| Not reading | eyes off the text (and off the help cards) for 15 s (eye tracking) |
| Idle | pointer not moved for 45 s (pointer mode) |

Paused time counts as time away (it lowers Focus %). Every interruption is stored with the session
(`detail.integrity` and a `violation` event), shown on the results screen, in the report (an
*Interruptions* card and each pause in *Events*) and as "N× paused" in every session list, and the
teacher's live monitor shows "Paused - left the reading page" with the count immediately. A browser
cannot stop a student opening another tab; it can detect it, stop the session and report it. Full
lockdown (kiosk mode) is possible in the Electron desktop app (future work).

### 6.10 Sixth real-camera session: why calibrations go stale, and learning the reading position
The quick check of the saved calibration said "Poor", two *Improve* rounds were needed again (94 px),
and while reading paragraph 3 the pointer stayed in paragraph 2. The 19 logged calibrations
(6 sessions, now including full-screen ones) were analysed:

- **A calibration does not survive a change of position.** The same model: 87 px at calibration, 298 px
  in a quick check 5 minutes later, ~300-550 px in another session. The looks taught while reading
  showed why: the head was turned (yaw 4.8 standard deviations outside the calibration) or the
  student sat ~25% closer to the camera, and the linear model extrapolated to points hundreds of px
  (once ~2000 px) away, i.e. off the text entirely. People sit still for calibration dots and lean in
  or turn towards the text to read. Distance-aware features did not help (473 -> 505 px).
- **Heights are compressed** (estimated vs. true slope 0.64-0.91 in 18 of 19 accuracy checks, mean
  0.78): lower lines are estimated too high - paragraph 3 read as paragraph 2. Undoing it with a
  fixed factor fights the line correction and hurt in simulation (95% -> 78% line).
- **Teaching in the new position works:** a few looks taught after the position changed cut the
  error on later quick-check dots from 354 px to 136-152 px.
- **Earlier sessions are worth keeping:** earlier sessions + 6 dots of today, replayed exactly as the
  new quick check: true error 69-150 px (mean ~105) vs. 87-315 px (mean ~211) for a fresh first round.
  The accuracy the check reports (each dot predicted without itself) is a little pessimistic.

Changes:

1. **Earlier sessions are kept** (groups tagged per visit, oldest dropped beyond 2500 samples,
   numbers rounded to fit local storage). A returning student does a **10-second quick check** that
   *teaches* the model today's position (6 dots, weight 3) instead of only testing it; *Full
   calibration* and *Improve* also build on the earlier sessions.
2. **Position range + automatic adjustment:** the model records the range of head positions it was
   trained on (`poseRange`). When the head stays outside it for 1.5 s (turned, closer, further), the
   reader shows "You changed position - look at each highlighted word" and teaches 4 words at the
   corners of the visible text (~4 s, at most every 15 s); the pointer stays where the student was.
3. **No wild estimates:** gaze is clamped to the screen +-25%.
4. **Learning heights while reading** (`adaptScale`): each line read through and every known look is a
   (raw height, true height) pair; a ridge fit of scale + offset over recent pairs replaces the
   offset-only line correction (simulation: compressed sessions with paragraph jumps 73% -> 77%
   correct line, neutral elsewhere). Known looks go through `WordTracker.observe`.
5. **Calibration uses the reading page colours** (the screen lights the face; the old navy screen
   made the eyes look different from reading on a white page).
6. **Bug fixes:** a look is only learned if the word is on the screen (a log had a target below it) and
   the page did not move during the look.

### 6.11 Exact words without hardware: read-aloud mode (and a rejected focus-line mode)
Two software routes to "the exact word" were built and measured:

- **Focus-line eye tracking (rejected).** Only the current line is shown clearly; the line is taken
  from return sweeps (a fast horizontal jump back to the left after reading most of a line), never
  from the vertical gaze. Detection of single sweeps was good (26 of 27 line changes caught, ~70 ms
  after the real one, after adding "went back to the line above" handling), but a missed or extra
  sweep is never corrected afterwards, so in simulation the correct line fell to 70-75% (39-60% with
  looser thresholds) against 80-97% for the full-page tracker - even for readers who stay on the line.
  It also showed that knowing the line does not improve the word: word errors are horizontal webcam
  noise (~70 px vs. ~85 px words). The code was removed.
- **Read aloud (adopted).** The student reads aloud; the browser's speech recognition (Chrome/Edge;
  Chrome's runs on Google's service, so it needs internet) returns the words heard, and
  `speech.js` aligns them to the text: each heard word matches one of the next 6 words (Levenshtein
  similarity >= 0.6; recogniser splits/joins handled), words passed over are "skipped", matches below
  0.85 are "unclear", unmatched words are ignored, and a single heard word may only skip 2+ words if
  the next heard word continues from there (a repeated earlier word that also appears just ahead must
  not move the pointer). The student may also **start, jump or go back anywhere**: when the heard
  words do not fit after the pointer, the whole text is searched for the phrase (`locate`: candidate
  places from the rarest heard words, >= 3 matched words covering most of the phrase, a repeated phrase
  resolved to the place nearest the pointer) and the pointer moves there; words jumped over are not
  counted as skipped. The pointer is then on the exact word the student said. The session reports
  **words correct per minute** (a standard oral-reading-fluency score), the share read clearly, and
  the unclear and skipped words (unclear words also open the pronunciation card). Focus mode applies;
  30 s of silence pauses the session. Dwell-based struggle signals are switched off for this mode
  (words arrive in speech bursts), and read-aloud sessions are excluded from the personal reading
  baseline used by eye/pointer reading.

### 6.12 The student's own struggle threshold, and struggle detection while reading aloud
**Threshold (all three modes).** After calibration (eye tracking) or before reading (read aloud,
pointer) a card asks "When are you struggling?" with a 1-10 s slider (default 3 s, remembered, and
in Settings together with "ask before every session"). It replaces the automatic long-look rule
(`ASSIST`) in `SessionRecorder` (`stuckMs`): staying on one word (3+ letters) longer than the
threshold - with the eyes or the pointer - is struggling. Unlike the automatic help prompts it is
**always recorded**, even inside the help cool-downs, the state turns "Struggling" at once and stays
so while the reader is still past the threshold; help pop-ups remain capped. Read aloud uses the
same threshold for hesitations (below). The threshold used is stored with the session and shown in
the results and the report. Tests, the simulator and seed data keep the automatic rule.

**Read aloud.** Dwell-based rules do not fit speech (words arrive in recognition bursts), so this mode
has its own, all derived from what is said:

| Signal | Rule | Effect |
|---|---|---|
| Hesitation | no next word for longer than the threshold (x1.5 after a full stop), after reading has started | the *coming* word is the hard one: underlined, its pronunciation card opens, "Paused 3s before photosynthesis" in the report |
| Repetition / false start | an extra heard word equal to one of the last two words ("the the plant") or the start of the coming word ("pl... plant") | counted, word flagged, listed in the report |
| Unclear word | heard word 60-85% similar to the text word | underlined + pronunciation card |
| Skipped word | passed over while a later word matched | dotted underline |
| States | speaking smoothly = focused; past the threshold or within 3 s of a stumble = struggling; 10 s silence = zoning out; 30 s = session paused | live chip, teacher monitor, report timeline |

Struggle score (0-100, replaces the eye-based one for this mode): 35 x unclear rate (15% = max) +
20 x skip rate (10%) + 25 x hesitations per 100 words (5) + 20 x repetitions per 100 words (5).
Fluency is compared with the end-of-year median words correct per minute for the student's grade
(Hasbrouck & Tindal 2017 for grades 1-6, 2006 for 7-8; later grades use grade 8; within 10 WCPM =
on track); the grade comes from the class the text was assigned in ("Grade 8 English") or Settings.
These are US norms for English, so for other learners they are a reference point, not a verdict.
A recogniser-split join ("sun light" -> "sunlight") is only used when it beats the second word alone,
so "pl plants" is a false start, not a misread word.

Honest limit: even with all of this a webcam estimate is ~70-100 px at best (about one line, one or
two words). Exact paragraph and line become reliable when the model knows the current position; the
exact word is right about half the time and otherwise next to it - clicking a word still corrects
and teaches instantly.

---

### 6.13 Online classes (guided reading lessons)
A teacher schedules a class (title, class, time, duration, optional reading, optional Meet/Zoom link -
otherwise a free Jitsi room). Students and their parents see it; from 10 minutes before the start it is
LIVE. The class page (`classroom.html`):

- **Video.** meet.jit.si ends calls embedded in other sites after 5 minutes (and caps calls at 95), so
  the call opens in its own window placed beside the class page; Meet/Zoom work the same way. A school's
  own Jitsi server (`JITSI_DOMAIN`) has no such limits and is shown inside the page.
- **Teacher controls** (`POST /api/meetings/:id/state`): *Start / End reading time*, *highlight a
  paragraph for everyone* (word range of the text reading), *message to the class*.
- **Students** send a heartbeat every 4 s (`POST /api/meetings/:id/presence`) from the class page and
  from the reader. It records attendance (joined time, minutes present; gaps over 30 s are not counted)
  and returns the class state, so every reader follows the teacher within ~4 s: reading-time banner, the
  highlighted paragraph scrolled into view, the message as a card.
- **Class mode in the reader** (`/reader?m=...&meeting=...`): no forced full screen (the video stays
  visible beside it); the focus rules (leaving the page, walking away, not reading, silence) apply only
  during reading time - during the lesson, watching the video is not an interruption. Sessions are saved
  with `meeting_id`.
- **Teacher panels:** live reading (every 2 s; status now stored in the `live` table, so it survives a
  restart), attendance (here / left / absent), and the **after-class report**
  (`GET /api/meetings/:id/report`): each student's attendance and the reading done in this class with mode,
  % read, speed, focus, struggle, quiz and interruptions, linking to the full report.
- **Camera:** eye tracking and the video call share the webcam; if the call holds it, the reader explains
  to turn the camera off in the call (you still see and hear the class) or use read aloud / pointer.

### 6.14 Seventh real-camera session: a 9 fps camera made the pointer race and hop
Report: switching to another paragraph, the pointer did not follow, and it "moved too fast here and there,
irrespective of where I look". The session (calibration 78 px, 1.1 lines) showed the pointer reading on
normally, then hopping 17 → 93 → 27 → 15 → 42 within 1.4 s, and again 57 → 43 → 107 → 82.

**Cause: the camera ran at ~9 frames per second, the tracker was tuned at 30.** The calibration log has
5-8 frames per 0.9 s look (earlier sessions: 11-28). Leave-one-look-out on that log: ~50 px jitter per frame,
~55-73 px error that persists through a look. The reading prior moves the pointer at a fixed rate *per
second*, but each frame's gaze evidence counted once *per frame*, so at 9 fps the gaze had about a third of
its pull: the prior ran the pointer ahead of a reader who stopped on a word, and during a re-lock after a
jump (high jump probability per second, weak evidence per frame) single noisy frames threw it around.

**Fix:** each sample's likelihood is weighted by the time it covers, `dt / (1/30 s)`, capped at 4 (one frame
after a blink gap, eyelids still half open, is still one frame). At 30 fps the weight is exactly 1, so the
tracker behaves bit-for-bit as before there. `tests/sim.mjs` got the camera of this session as a scenario
(`REAL9`), a "stray hop" count (pointer hops 2+ lines and lands 2+ lines from the eyes), how often the pointer
is 2+ words ahead during long looks, a time-based re-lock measure (it counted 5 frames, unfair at 9 fps), and
it now uses the reader's real settings (`GAZE_TRACKER`, moved to `engine.js`).

| 9 fps camera (this session) | Before | After |
|---|---|---|
| Reading: correct line / exact word | 87.5% / 39.5% | **98.1% / 46.4%** |
| Reader jumping between paragraphs: correct line / exact word | 68.8% / 32.8% | **81.4% / 40.9%** |
| After a jump: right line / right paragraph | 2.2 s / 0.53 s | **1.8 s** / 0.53 s |
| Stray hops (8 seeds) | 2.6 / min | **1.9 / min** |
| Pointer 2+ words ahead while the reader stops on a word | 35.7% of the time | **20.4%** (30 fps: 15.8%) |

**Tried and not adopted** (all measured on every scenario, 8 seeds, at the reader's 68 px lines):

- A new jump detector (median gaze of the last 0.3-0.45 s, frame-rate independent) with a one-step move to
  the gaze and a lower threshold (3x the gaze error instead of 3.5x). It found the paragraph faster at 9 fps
  (0.43 vs 0.59 s) but cost 2-17 points of correct line in the drift and good-calibration scenarios: a single false
  trigger moves the pointer to where the *biased* gaze points, and line correction then locks in the wrong
  line. The original detector's gradual re-lock keeps ~20% of the old belief, so a false alarm is cheap.
- A lower threshold on the original detector (3 or 3.25x): no gain on jumps, -7 points on the logged-session
  scenario. This confirms 6.9: a 2-3 line jump looks the same as ~1 line of slowly changing webcam error
  for the first second.
- A slower reading prior (`pMove` 0.11): halves running ahead on long looks, but the pointer lags a normal
  reader (exact word 66% -> 29% on idealised noise).

**What a 2-3 line jump still needs:** with ~55-73 px of slowly changing error (about a line), the tracker
cannot tell a short jump from drift in under a second, so the pointer may keep reading the old place until
the reader's eyes have clearly moved 3-4 lines (another paragraph usually is). **Clicking the word** (or
**R**) moves it at once and teaches the model that screen area. Reading at a higher frame rate also helps:
close other heavy tabs/apps; the frame rate is limited by how fast the laptop runs MediaPipe.

---

## 7. Reading-behaviour analysis (`metrics.js`)

| Signal | Definition |
|---|---|
| Fixation (word visit) | Continuous selection of one word for ≥ 60 ms |
| Dwell | Total time a word was selected |
| Regression | A visit to an earlier word than the previous visit |
| Words read | Fixated words + single words skipped between two fixated words |
| WPM | Words read ÷ minutes on text |
| Focus | Time on text ÷ total time (off-text, no-face and hidden-tab time count against it) |
| Difficult word | Live: one visit longer than max(900 ms, 5× baseline fixation) + 40 ms per letter over 6. Summary: also long total dwell or ≥3 visits (words of 6+ letters) |
| Re-read loop | ≥3 regressions inside one ~40-word region within 8 s, with a regression rate above the same personal threshold |
| Focus lost | Off text / no face for > 4 s (place is marked, a banner appears) |
| Reading state | Every second over a 6 s window, smoothed by a 3-sample modal filter: zoning out (>50% away); struggling (≥3 regressions **and** a window regression rate above max(0.30, 2× the reader's own baseline rate)); overloaded (very long fixations, little progress); skimming (very fast, short fixations); otherwise focused. The baseline comes from the reader's previous sessions |
| Struggle score (0-100) | 40 × regression rate (cap 0.4) + 30 × difficult-word density + 30 × share of struggling/overloaded time |

**Assistance policy** (adapted from AI-GARA, tuned on the correlated-noise simulator): at least 15 s
between any two automatic prompts, word help ≥ 8 s apart, other prompts ≥ 20 s apart, at most 12
automatic prompts per session, cards auto-dismiss after 25 s, max 3 visible. The constants
(`STRUGGLE`, `ASSIST`) are exported from `metrics.js` so they can be re-tuned.

---

## 8. Data model

| Table | Purpose |
|---|---|
| `users` | role, name, email (unique), scrypt hash, student link code, grade |
| `tokens` | SHA-256 of bearer tokens (30-day expiry) |
| `classes` | teacher, name, subject, unique 6-char code |
| `enrollments` | student ↔ class |
| `parent_links` | parent ↔ student |
| `materials` | library (owner NULL), teacher or student texts / PDFs (BLOB), level, readability, quiz JSON, due date, class assignment |
| `reading_sessions` | per-session metrics, states, difficult words, detail JSON (tokens, dwell, visits, 250 ms trace, events) |
| `notes` | teacher/parent messages to a student |
| `meetings` | online classes: class, time, duration, URL, optional reading |

### Access rules (enforced on every request)
- Students see only their own data; teachers see students enrolled in *their* classes; parents see
  only linked children (`canView`).
- Quiz answers never leave the server; grading happens on submit.
- Materials are visible if they are in the library, owned by you, or assigned to your class (or your child's).
- Input validation at every endpoint; SQL uses prepared statements only; output is HTML-escaped in
  the browser; login and AI endpoints are rate-limited; the `next=` redirect accepts only same-site paths.

---

## 9. API overview

| Method & path | Who | What |
|---|---|---|
| `POST /api/auth/signup` `POST /api/auth/login` `POST /api/auth/logout` `GET /api/me` | all | accounts (optional class code / child code at sign-up) |
| `GET/POST /api/classes`, `DELETE /api/classes/:id` | teacher (student: list) | classes & codes |
| `POST /api/classes/join`, `DELETE /api/classes/:id/students/:sid` | student / teacher | join / leave / remove |
| `GET /api/classes/:id/overview` | teacher | class analytics, students, flags, assignments |
| `GET /api/children`, `POST /api/children/link`, `DELETE /api/children/:sid` | parent | linking |
| `GET /api/students/:id`, `/analytics`, `/sessions`, `/notes`; `POST /notes` | viewers | student profile & analytics |
| `GET/POST /api/materials`, `POST /api/materials/pdf`, `GET /api/materials/:id(/file)`, `DELETE` | all / owners | library, assignments, PDFs, quizzes |
| `POST /api/sessions`, `GET /api/sessions/:id` | student / viewers | save & read sessions (quiz graded server-side) |
| `GET/POST /api/meetings`, `POST /api/classes/:id/meetings`, `DELETE /api/meetings/:id` | roles | online classes |
| `POST/DELETE /api/live`, `GET /api/live/stream?classId` (SSE) | student / teacher | live reading monitor |
| `GET /api/ai/status`, `POST /api/ai/assist` | all | AI explain / simplify / summarise |

---

## 10. Platform analysis and decision

| Platform | Strengths | Limitations for eye tracking | Decision |
|---|---|---|---|
| **Web (laptop/desktop browser)** | No install; webcam at a fixed position; large screen; best accuracy | Needs HTTPS or localhost for camera | **Primary platform** for eye tracking |
| **Desktop app (Electron)** | Native window, camera permission granted once, offline, installer | Large download (~370 MB unpacked) | Provided (`desktop/`), same code as web |
| **Installed web app (PWA)** | One-click install on Windows/macOS/ChromeOS/Android, own window | Same as web | Provided (manifest + service worker) |
| **Tablets** | Large screen, touch | Front camera moves with the device; angle varies | Responsive UI; pointer/touch mode recommended; eye tracking available |
| **Phones** | Always available | Small text → words too close for webcam accuracy; device moves; browser camera limits | Fully usable for dashboards, reading in touch mode; eye tracking marked experimental |

**Architecture chosen:** one responsive web application (single codebase), installable as a PWA
and wrapped as an Electron desktop app. Eye-tracking accuracy is not compromised: the same engine
runs everywhere, and on devices where webcam tracking is unreliable the reader recommends
touch-pointer mode rather than pretending to track accurately. All analytics, assistance and
dashboards work in both modes.

---

## 11. Testing

| Test | Command | Covers |
|---|---|---|
| Unit - gaze engine & metrics | `npm test` | One-Euro filter, tracker accuracy vs naive, bias correction, off-text, range/recenter, calibration stats, tokenizer, metrics, difficult words, focus loss, re-read detection, no false "struggling" for ordinary reading, help prompts stay rare on webcam-like noise |
| Integration - API | `npm test` | Sign-up validation, login rules, role guards, class codes, parent linking, quiz answer hiding & grading, PDF upload/download, analytics access control (403 for unlinked parent), class overview, notes, meetings, live SSE, AI fallback, leaving a class, logout |
| Accuracy benchmark | `npm run bench` | Section 6.3 table + behaviour-analysis false-alarm check |
| End-to-end (browser) | run during development with headless Chrome (33 checks) | Homepage demo, all dashboards, reader pointer tracking 60/60 exact words, assistance popup, quiz + save, report heatmap/replay, PDF in both views, iris engine start + setup checklist + calibration flow (graceful failure without a face) with a fake camera, teacher live monitor, classroom, parent access control, phone layouts |
| Gaze model | `npm test` (`tests/model.test.mjs`) | Iris/eyelid features respond correctly to gaze direction, model generalises to unseen points, head-shift compensation, serialisation, too-little-data rejection |
| Desktop | `SMOKE=out.txt npm start` in `desktop/` | Electron starts the server and loads the app; packaged `GazeLearn.exe` verified the same way |
