-- Failed-passphrase throttle counters, expiring in-flight leases, and daily salts
-- (src/lib/server/passphrase-limit.ts).
--
-- Completed failures live in passphrase_attempts with a unique per-window generation
-- (`window_id`), a monotonic failure counter (`failures`), and a cleared high-water
-- mark (`cleared_seq`) so active failures equal MAX(0, failures - cleared_seq).
-- Pending verifications live as short-lived lease rows in passphrase_leases
-- snapshotting (admitted_seq, admitted_window_id) so concurrent valid logins cannot
-- double-subtract or clear failures recorded after admission or in a replacement
-- window (even within the same millisecond). Settlement stamps `settled_at` using
-- SQLite's database-side clock inside the batch transaction so every statement in
-- the settlement shares one authoritative timestamp. Raw IP addresses are never
-- stored; passphrase_salts keeps adjacent UTC days only.
--
-- Apply this file alone; `bun run db:migrate:prod` re-runs every migration:
--   bunx wrangler d1 execute nah-tools-db --remote --file=migrations/0007_passphrase_attempts.sql
-- If --file fails under wrangler OAuth, run the statements with --command.
-- It is safe to run twice.
CREATE TABLE IF NOT EXISTS passphrase_attempts (
  bucket TEXT PRIMARY KEY,
  window_id TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  cleared_seq INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passphrase_attempts_reset_at
  ON passphrase_attempts (reset_at);

CREATE TABLE IF NOT EXISTS passphrase_leases (
  lease_id TEXT PRIMARY KEY,
  target_bucket TEXT NOT NULL,
  ip_bucket TEXT,
  admitted_seq INTEGER NOT NULL DEFAULT 0,
  admitted_window_id TEXT,
  expires_at INTEGER NOT NULL,
  settled_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_passphrase_leases_target
  ON passphrase_leases (target_bucket, expires_at);

CREATE INDEX IF NOT EXISTS idx_passphrase_leases_ip
  ON passphrase_leases (ip_bucket, expires_at);

CREATE INDEX IF NOT EXISTS idx_passphrase_leases_expires
  ON passphrase_leases (expires_at);

CREATE TABLE IF NOT EXISTS passphrase_salts (
  day TEXT PRIMARY KEY,
  salt TEXT NOT NULL
);
