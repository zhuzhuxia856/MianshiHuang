import { DatabaseSync } from 'node:sqlite';
// Frozen pre-email schema. Migration tests must upgrade the actual old layout,
// not change the version number on a database produced by today's migration.

const SCHEMA_VERSION = 10;

export function migrateDatabase(db: DatabaseSync): void {
  const current = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current.user_version > SCHEMA_VERSION) throw new Error('数据库版本比服务程序新，请先升级服务程序');
  if (current.user_version === SCHEMA_VERSION) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, openid TEXT NOT NULL UNIQUE, balance_seconds INTEGER NOT NULL DEFAULT 0 CHECK(balance_seconds >= 0), created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS device_logins (id TEXT PRIMARY KEY, state TEXT UNIQUE, token TEXT, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), minutes INTEGER NOT NULL CHECK(minutes > 0), amount_fen INTEGER NOT NULL CHECK(amount_fen > 0), status TEXT NOT NULL, created_at INTEGER NOT NULL, paid_at INTEGER, code_url TEXT);
      CREATE TABLE IF NOT EXISTS ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), seconds INTEGER NOT NULL, reference TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL, consumed_seconds INTEGER NOT NULL DEFAULT 0, last_metered_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_requests (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), purpose TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refunds (id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), user_id TEXT NOT NULL REFERENCES users(id), seconds INTEGER NOT NULL CHECK(seconds > 0), amount_fen INTEGER NOT NULL CHECK(amount_fen > 0), status TEXT NOT NULL, reason TEXT NOT NULL, requested_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS payment_audit_findings (order_id TEXT PRIMARY KEY REFERENCES orders(id), local_status TEXT NOT NULL, provider_status TEXT NOT NULL, detected_at INTEGER NOT NULL, resolved_at INTEGER);
      CREATE TABLE IF NOT EXISTS asr_finalizations (lease_id TEXT PRIMARY KEY REFERENCES leases(id), expires_at INTEGER NOT NULL, remaining_bytes INTEGER NOT NULL CHECK(remaining_bytes >= 0));
      CREATE TABLE IF NOT EXISTS deployment_identity (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS order_policy_acceptances (order_id TEXT PRIMARY KEY REFERENCES orders(id), version TEXT NOT NULL, terms_url TEXT NOT NULL, privacy_url TEXT NOT NULL, refund_url TEXT NOT NULL, accepted_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_config (id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      DROP INDEX IF EXISTS one_active_lease;
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_lease ON leases(user_id) WHERE status IN ('reserved', 'active');
      CREATE INDEX IF NOT EXISTS pending_orders ON orders(status, created_at);
      CREATE INDEX IF NOT EXISTS users_created ON users(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS orders_user_created ON orders(user_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS ledger_user_created ON ledger(user_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS admin_sessions_expiry ON admin_sessions(expires_at);
      CREATE INDEX IF NOT EXISTS provider_requests_user_time ON provider_requests(user_id, purpose, created_at);
      CREATE INDEX IF NOT EXISTS refunds_status_created ON refunds(status, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS refunds_order_created ON refunds(order_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS payment_audit_open ON payment_audit_findings(resolved_at, detected_at DESC);
      CREATE INDEX IF NOT EXISTS asr_finalizations_expiry ON asr_finalizations(expires_at);
    `);
    const orderColumns = db.prepare('PRAGMA table_info(orders)').all() as { name: string }[];
    if (!orderColumns.some((column) => column.name === 'code_url')) db.exec('ALTER TABLE orders ADD COLUMN code_url TEXT');
    const refundColumns = db.prepare('PRAGMA table_info(refunds)').all() as { name: string }[];
    if (!refundColumns.some((column) => column.name === 'requested_by')) db.exec('ALTER TABLE refunds ADD COLUMN requested_by TEXT');
    db.exec('PRAGMA user_version = 10');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
