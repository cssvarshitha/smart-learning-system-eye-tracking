// SQLite storage via Node's built-in node:sqlite (no native build step needed).
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = process.env.DB_PATH || path.join(root, 'data', 'app.db');
export const dataDir = path.dirname(file);
fs.mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(file);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('student','teacher','parent')),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass TEXT NOT NULL,
  link_code TEXT UNIQUE,              -- students: code a parent uses to link
  grade TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,              -- sha256 of the bearer token
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY,
  teacher_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  subject TEXT,
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS enrollments (
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (class_id, student_id)
);
CREATE TABLE IF NOT EXISTS parent_links (
  parent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (parent_id, student_id)
);
CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,   -- NULL = built-in library
  class_id INTEGER REFERENCES classes(id) ON DELETE CASCADE, -- set = assigned to a class
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','pdf')),
  content TEXT,
  pdf BLOB,
  level TEXT,
  readability REAL,
  word_count INTEGER,
  questions TEXT,                     -- JSON [{q, options:[], answer}]
  due_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reading_sessions (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL,                 -- gaze | pointer
  started_at INTEGER NOT NULL,
  duration_s REAL NOT NULL,
  words_total INTEGER, words_read INTEGER, wpm REAL,
  fixations INTEGER, avg_fix_ms REAL,
  regressions INTEGER, regression_rate REAL,
  focus REAL, struggle REAL, calib_error REAL, quiz_score REAL,
  states TEXT,                        -- JSON {focused: seconds, ...}
  difficult TEXT,                     -- JSON [{word, dwell, visits}]
  detail TEXT                         -- JSON {tokens, dwell, visits, trace, events}
);
CREATE INDEX IF NOT EXISTS idx_sessions_student ON reading_sessions(student_id, started_at);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attendance (   -- online class presence (heartbeats from the class page / reader)
  meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (meeting_id, student_id)
);
CREATE TABLE IF NOT EXISTS live (         -- latest live reading status per student (survives restarts)
  student_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 45,
  url TEXT NOT NULL,
  material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
`);

const cache = new Map();
const st = (sql) => cache.get(sql) || cache.set(sql, db.prepare(sql)).get(sql);
export const all = (sql, ...p) => st(sql).all(...p);
export const one = (sql, ...p) => st(sql).get(...p);
export const run = (sql, ...p) => st(sql).run(...p);

// Columns added after the first release (CREATE TABLE IF NOT EXISTS does not add them to existing databases).
const addColumn = (table, col, type) => { if (!all(`PRAGMA table_info(${table})`).some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); };
addColumn('reading_sessions', 'meeting_id', 'INTEGER REFERENCES meetings(id) ON DELETE SET NULL'); // read during this online class
addColumn('meetings', 'phase', "TEXT NOT NULL DEFAULT 'lesson'"); // lesson | reading (teacher-controlled)
addColumn('meetings', 'focus', 'TEXT');   // JSON {from, to}: word range the teacher highlighted for everyone
addColumn('meetings', 'message', 'TEXT'); // JSON {text, at}: latest message from the teacher

// scrypt password hashing (stdlib, salted, constant-time compare)
export function hashPass(p) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(p, salt, 64).toString('hex');
}
export function checkPass(p, stored) {
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex'), b = crypto.scryptSync(p, Buffer.from(salt, 'hex'), 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
