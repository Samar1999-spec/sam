import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                     INTEGER PRIMARY KEY,
  email                  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash          TEXT NOT NULL,
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  stripe_customer_id     TEXT UNIQUE,
  stripe_subscription_id TEXT,
  subscription_status    TEXT NOT NULL DEFAULT 'none',
  current_period_end     INTEGER,
  cancel_at_period_end   INTEGER NOT NULL DEFAULT 0,
  status_updated_at      INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS stripe_events (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const q = {
    insertUser: db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?) RETURNING *'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    userByCustomer: db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?'),
    setCustomer: db.prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?'),
    setSubscription: db.prepare(`UPDATE users SET stripe_subscription_id = ?, subscription_status = ?,
      current_period_end = ?, cancel_at_period_end = ?, status_updated_at = ? WHERE id = ? AND status_updated_at <= ?`),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
    sessionUser: db.prepare(`SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = ? AND sessions.expires_at > ?`),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    insertEvent: db.prepare('INSERT OR IGNORE INTO stripe_events (id, type) VALUES (?, ?)'),
  };

  return {
    raw: db,
    createUser: (email, hash) => q.insertUser.get(email, hash),
    userById: (id) => q.userById.get(id),
    userByEmail: (email) => q.userByEmail.get(email),
    userByCustomer: (cus) => q.userByCustomer.get(cus),
    setCustomer: (userId, cus) => q.setCustomer.run(cus, userId),
    /** Applies a subscription snapshot unless a newer one (by Stripe event time) was already stored. */
    setSubscription: (userId, s, eventTime) =>
      q.setSubscription.run(s.id, s.status, s.periodEnd ?? null, s.cancelAtPeriodEnd ? 1 : 0, eventTime, userId, eventTime),
    createSession: (hash, userId, expiresAt) => q.insertSession.run(hash, userId, expiresAt),
    sessionUser: (hash, now) => q.sessionUser.get(hash, now),
    deleteSession: (hash) => q.deleteSession.run(hash),
    purgeSessions: (now) => q.purgeSessions.run(now),
    /** Returns true the first time an event id is seen. */
    recordEvent: (id, type) => q.insertEvent.run(id, type).changes === 1,
  };
}
