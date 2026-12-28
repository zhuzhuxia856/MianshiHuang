import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 11;

function ensureBenefitSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS benefits_config (
      id INTEGER PRIMARY KEY CHECK(id = 1), enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
      announcement TEXT NOT NULL DEFAULT '', invite_enabled INTEGER NOT NULL DEFAULT 0 CHECK(invite_enabled IN (0,1)),
      invite_reward_seconds INTEGER NOT NULL DEFAULT 0 CHECK(invite_reward_seconds >= 0),
      gift_limit_seconds_per_user INTEGER NOT NULL DEFAULT 0 CHECK(gift_limit_seconds_per_user >= 0), updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS benefit_codes (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL,
      seconds INTEGER NOT NULL CHECK(seconds > 0), note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
      redeemed_at INTEGER, redeemed_by TEXT REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS invite_codes (
      user_id TEXT PRIMARY KEY REFERENCES users(id), code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS benefit_invites (
      id TEXT PRIMARY KEY, inviter_id TEXT NOT NULL REFERENCES users(id), invitee_id TEXT NOT NULL UNIQUE REFERENCES users(id),
      reward_seconds INTEGER NOT NULL CHECK(reward_seconds > 0), created_at INTEGER NOT NULL,
      UNIQUE(inviter_id, invitee_id)
    );
    CREATE TABLE IF NOT EXISTS benefit_admin_audit (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, details TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS benefit_admin_audit_created ON benefit_admin_audit(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS benefit_codes_redeemed ON benefit_codes(redeemed_at, created_at DESC);
    CREATE INDEX IF NOT EXISTS benefit_invites_inviter ON benefit_invites(inviter_id, created_at DESC);
  `);
}

export function migrateDatabase(db: DatabaseSync): void {
  const current = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current.user_version > SCHEMA_VERSION) throw new Error('数据库版本比服务程序新，请先升级服务程序');
  if (current.user_version === SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try { ensureBenefitSchema(db); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return;
  }

  // SQLite only changes foreign_keys outside a transaction. Rebuild users without
  // renaming the old table, so every child table continues to reference users.
  const foreignKeys = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
  db.exec('PRAGMA foreign_keys=OFF');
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
    if (current.user_version < 11) {
      db.exec(`
        CREATE TABLE users_v11 (
          id TEXT PRIMARY KEY, openid TEXT UNIQUE,
          balance_seconds INTEGER NOT NULL DEFAULT 0 CHECK(balance_seconds >= 0),
          created_at INTEGER NOT NULL, nickname TEXT NOT NULL DEFAULT '面试学员',
          last_login_at INTEGER, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'disabled'))
        );
        INSERT INTO users_v11(id, openid, balance_seconds, created_at)
          SELECT id, openid, balance_seconds, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_v11 RENAME TO users;
        CREATE INDEX users_created ON users(created_at DESC, id DESC);
        CREATE TABLE email_credentials (
          user_id TEXT PRIMARY KEY REFERENCES users(id), normalized_email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL, email_verified_at INTEGER NOT NULL, password_updated_at INTEGER NOT NULL
        );
        CREATE TABLE email_challenges (
          id TEXT PRIMARY KEY, email TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('register', 'reset_password')),
          digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, consumed_at INTEGER
        );
        CREATE INDEX email_challenge_rate ON email_challenges(email, purpose, created_at DESC);
        CREATE INDEX email_challenge_expiry ON email_challenges(expires_at);
        CREATE TABLE email_config (id INTEGER PRIMARY KEY CHECK(id = 1), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE auth_attempts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE INDEX auth_attempts_rate ON auth_attempts(kind, subject, created_at);
        ALTER TABLE leases ADD COLUMN created_at INTEGER;
        ALTER TABLE leases ADD COLUMN activated_at INTEGER;
        ALTER TABLE leases ADD COLUMN ended_at INTEGER;
        ALTER TABLE leases ADD COLUMN close_reason TEXT;
        CREATE INDEX leases_user_created ON leases(user_id, created_at DESC, id DESC);
        ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'purchase' CHECK(source IN ('purchase', 'development'));
        UPDATE orders SET source = 'development' WHERE user_id IN (SELECT id FROM users WHERE openid LIKE 'dev:%');
      `);
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('数据库迁移发现无效外键，已回滚');
    ensureBenefitSchema(db);
    db.exec('PRAGMA user_version = 11');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`);
  }
}
