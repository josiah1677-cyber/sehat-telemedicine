-- Sehat — telemedicine platform schema (SQLite)
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS doctors (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  email           TEXT NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  specialty       TEXT NOT NULL,
  qualifications  TEXT NOT NULL DEFAULT '',
  bio             TEXT NOT NULL DEFAULT '',
  languages       TEXT NOT NULL DEFAULT 'English',
  experience_years INTEGER NOT NULL DEFAULT 0,
  active          INTEGER NOT NULL DEFAULT 1,
  online          INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  last_login_at   TEXT
);

CREATE TABLE IF NOT EXISTS appointments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id         TEXT NOT NULL UNIQUE,
  token_hash        TEXT NOT NULL,
  doctor_id         INTEGER NOT NULL REFERENCES doctors(id),
  patient_name      TEXT NOT NULL,
  patient_phone     TEXT NOT NULL DEFAULT '',
  reason            TEXT NOT NULL DEFAULT '',
  country           TEXT NOT NULL DEFAULT '',
  currency          TEXT NOT NULL,
  amount_minor      INTEGER NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending',
  gateway           TEXT NOT NULL DEFAULT 'mock',
  gateway_order_id  TEXT,
  gateway_payment_id TEXT,
  created_at        TEXT NOT NULL,
  paid_at           TEXT,
  started_at        TEXT,
  ended_at          TEXT,
  ended_by          TEXT,
  duration_seconds  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_appt_doctor ON appointments(doctor_id, status);
CREATE INDEX IF NOT EXISTS idx_appt_status ON appointments(status);
CREATE INDEX IF NOT EXISTS idx_appt_created ON appointments(created_at);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
