import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  items_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  flow TEXT NOT NULL CHECK (flow IN ('redirect', 'qr')),
  status TEXT NOT NULL CHECK (status IN ('CREATED', 'PENDING', 'PAID', 'FAILED', 'EXPIRED')),
  provider TEXT NOT NULL,
  provider_session_id TEXT UNIQUE,
  redirect_url TEXT,
  qr_svg TEXT,
  qr_image_url TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  paid_at INTEGER,
  transaction_id TEXT,
  provider_payment_id TEXT,
  utr TEXT,
  failure_reason TEXT,
  UNIQUE (order_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_attempts_order ON attempts(order_id, seq);
CREATE INDEX IF NOT EXISTS idx_attempts_due ON attempts(status, expires_at);

CREATE TABLE IF NOT EXISTS entry_tokens (
  token_hash TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('order', 'resume')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout_tokens (
  token_hash TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkout_tokens_order ON checkout_tokens(order_id);

CREATE TABLE IF NOT EXISTS attempt_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT,
  order_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attempt_events_attempt ON attempt_events(attempt_id, id);

CREATE TABLE IF NOT EXISTS webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT,
  outcome TEXT,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (provider, event_id)
);
`;

export function createDb(dbPathRaw, cwd = process.cwd()) {
  let dbPath = dbPathRaw;
  if (dbPath !== ':memory:') {
    dbPath = path.resolve(cwd, dbPathRaw);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(SCHEMA);
  const cols = db.prepare('PRAGMA table_info(attempts)').all();
  if (!cols.some((c) => c.name === 'utr')) {
    db.exec('ALTER TABLE attempts ADD COLUMN utr TEXT;');
  }
  return db;
}

/**
 * Run a synchronous function inside an IMMEDIATE transaction. Do not nest calls.
 */
export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction may already be closed by SQLite.
    }
    throw error;
  }
}
