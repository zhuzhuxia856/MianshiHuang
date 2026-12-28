import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { migrateDatabase } from './migrate';
import type { Account, AccountUsage, InterviewSummary } from './accountTypes';
export type { Account, AccountUsage, InterviewSummary } from './accountTypes';

const LEASE_TTL_MS = 45_000;
const RESERVATION_TTL_MS = 2 * 60_000;
const ASR_FINALIZATION_MS = 90_000;
const MAX_ASR_FINALIZATION_BYTES = 2_000_000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEVICE_TTL_MS = 5 * 60 * 1000;
const PAYMENT_QR_TTL_MS = 2 * 60 * 60 * 1000;
const MISSING_PAYMENT_GRACE_MS = 5 * 60 * 1000;

export interface Order {
  id: string;
  userId: string;
  minutes: number;
  amountFen: number;
  status: 'pending' | 'paid' | 'closed' | 'refunded';
}

export interface UserOrder extends Order {
  createdAt: number;
  paidAt: number | null;
  refundStatus: Refund['status'] | null;
  canResumePayment: boolean;
}

export interface Refund {
  id: string;
  orderId: string;
  userId: string;
  seconds: number;
  amountFen: number;
  status: 'pending' | 'success' | 'failed';
  reason: string;
  requestedBy: string | null;
}

export interface Lease {
  id: string;
  userId: string;
  status: 'reserved' | 'active' | 'ended';
  consumedSeconds: number;
  lastMeteredAt: number;
  deadlineAt: number;
}

interface DeviceRow { id: string; state: string | null; token: string | null; expires_at: number }
interface AccountRow {
  id: string; openid: string | null; balance_seconds: number; created_at: number;
  nickname: string; last_login_at: number | null; status: Account['status'];
  normalized_email: string | null; email_verified_at: number | null;
}
interface OrderRow { id: string; user_id: string; minutes: number; amount_fen: number; status: Order['status'] }
interface RefundRow { id: string; order_id: string; user_id: string; seconds: number; amount_fen: number; status: Refund['status']; reason: string; requested_by: string | null }
interface LeaseRow { id: string; user_id: string; status: Lease['status']; consumed_seconds: number; last_metered_at: number; deadline_at: number }
interface UsageRow { purchased: number; used: number; refunded: number; refund_pending: number; interview_count: number; unknown_count: number }
interface AdminUserRow extends AccountRow, UsageRow { lease_status: Lease['status'] | null; last_metered_at: number | null; deadline_at: number | null }
interface AdminOrderRow extends OrderRow { created_at: number; paid_at: number | null; refund_status: Refund['status'] | null; refund_reason: string | null; refund_requested_by: string | null; policy_version: string | null; policy_accepted_at: number | null }
interface LedgerRow { id: string; seconds: number; reference: string; created_at: number }

export interface AdminUser extends Omit<Account, 'openid'> {
  openidMasked: string;
  usage: AccountUsage;
  leaseStatus: 'reserved' | 'active' | null;
  lastMeteredAt: number | null;
  deadlineAt: number | null;
}

export interface Page<T> { items: T[]; nextCursor: string | null }
export interface PaymentAuditFinding { orderId: string; userId: string; localStatus: Order['status']; providerStatus: string; detectedAt: number }

export interface BenefitConfig {
  enabled: boolean;
  announcement: string;
  inviteEnabled: boolean;
  inviteRewardSeconds: number;
  giftLimitSecondsPerUser: number;
}

export interface BenefitStatus extends BenefitConfig {
  inviteCode: string;
  giftedSeconds: number;
  invited: boolean;
}

function encodeCursor(createdAt: number, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');
}

function decodeCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
  if (!cursor) return null;
  if (cursor.length > 200 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new RangeError('分页参数无效');
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(value) && value.length === 2 && Number.isSafeInteger(value[0]) &&
      typeof value[1] === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(value[1])) {
      return { createdAt: value[0], id: value[1] };
    }
  } catch { /* The public API maps an invalid cursor to HTTP 400. */ }
  throw new RangeError('分页参数无效');
}

function maskOpenid(openid: string | null): string {
  if (!openid) return '';
  return openid.length > 8 ? `${openid.slice(0, 4)}…${openid.slice(-4)}` : '****';
}

function adminUser(row: AdminUserRow): AdminUser {
  const { openid, ...account } = accountFromRow(row);
  return { ...account, openidMasked: maskOpenid(openid), usage: usageFromRow(row),
    leaseStatus: row.lease_status === 'active' || row.lease_status === 'reserved' ? row.lease_status : null,
    lastMeteredAt: row.last_metered_at, deadlineAt: row.deadline_at };
}

function accountFromRow(row: AccountRow): Account {
  return { id: row.id, openid: row.openid, email: row.normalized_email ?? null,
    emailVerified: row.email_verified_at != null, nickname: row.nickname, status: row.status,
    balanceSeconds: row.balance_seconds, createdAt: row.created_at, lastLoginAt: row.last_login_at };
}

function usageFromRow(row: UsageRow): AccountUsage {
  return { purchasedSeconds: row.purchased, usedSeconds: row.used, refundedSeconds: row.refunded,
    refundPendingSeconds: row.refund_pending, interviewCount: row.interview_count,
    interviewCountComplete: row.unknown_count === 0 };
}

const usageColumns = `
  COALESCE((SELECT SUM(o.minutes * 60) FROM orders o WHERE o.user_id=u.id AND o.paid_at IS NOT NULL AND o.source='purchase'),0) AS purchased,
  COALESCE((SELECT SUM(l.consumed_seconds) FROM leases l WHERE l.user_id=u.id),0) AS used,
  COALESCE((SELECT SUM(r.seconds) FROM refunds r WHERE r.user_id=u.id AND r.status='success'),0) AS refunded,
  COALESCE((SELECT SUM(r.seconds) FROM refunds r WHERE r.user_id=u.id AND r.status='pending'),0) AS refund_pending,
  (SELECT COUNT(*) FROM leases l WHERE l.user_id=u.id AND (l.activated_at IS NOT NULL OR l.consumed_seconds>0)) AS interview_count,
  (SELECT COUNT(*) FROM leases l WHERE l.user_id=u.id AND l.created_at IS NULL AND l.activated_at IS NULL AND l.consumed_seconds=0) AS unknown_count`;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class BillingStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    try { migrateDatabase(this.db); }
    catch (error) { this.db.close(); throw error; }
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  bindDeploymentIdentity(openAppId: string, payAppId: string, merchantId: string): void {
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM users WHERE openid LIKE 'dev:%' LIMIT 1").get() ||
        this.db.prepare("SELECT 1 FROM deployment_identity WHERE name='environment' AND value='development'").get()) {
        throw new Error('正式服务不能使用含本地测试账户的数据库，请创建全新的生产数据库');
      }
      for (const [name, value] of [
        ['WECHAT_OPEN_APP_ID', openAppId], ['WECHAT_PAY_APP_ID', payAppId], ['WECHAT_MCH_ID', merchantId],
      ]) {
        if (!value) continue;
        const bound = this.db.prepare('SELECT value FROM deployment_identity WHERE name = ?').get(name) as { value: string } | undefined;
        if (bound && bound.value !== value) throw new Error(`${name} 与此数据库首次启用时的配置不一致，请核对部署配置`);
        if (!bound) this.db.prepare('INSERT INTO deployment_identity(name, value) VALUES (?, ?)').run(name, value);
      }
    });
  }

  bindEnvironment(development: boolean): void {
    this.transaction(() => {
      const bound = this.db.prepare("SELECT value FROM deployment_identity WHERE name='environment'").get() as { value: string } | undefined;
      const value = development ? 'development' : 'production';
      if (bound && bound.value !== value) throw new Error('数据库环境不匹配，不能混用本地测试与正式数据');
      if (!development && this.db.prepare("SELECT 1 FROM users WHERE openid LIKE 'dev:%' LIMIT 1").get()) {
        throw new Error('正式服务不能使用含本地测试账户的数据库');
      }
      if (!bound) this.db.prepare("INSERT INTO deployment_identity(name,value) VALUES('environment',?)").run(value);
    });
  }

  createDevice(now = Date.now()): string {
    this.db.prepare('DELETE FROM device_logins WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM tokens WHERE expires_at <= ?').run(now);
    const id = randomUUID() + randomUUID();
    this.db.prepare('INSERT INTO device_logins(id, expires_at) VALUES (?, ?)').run(id, now + DEVICE_TTL_MS);
    return id;
  }

  createOAuthState(deviceId: string, state: string, now = Date.now()): boolean {
    return this.db.prepare('UPDATE device_logins SET state = ? WHERE id = ? AND expires_at > ? AND token IS NULL').run(state, deviceId, now).changes === 1;
  }

  isOAuthStateValid(state: string, now = Date.now()): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM device_logins WHERE state = ? AND expires_at > ? AND token IS NULL').get(state, now));
  }

  completeOAuth(state: string, openid: string, token: string, now = Date.now()): boolean {
    return this.transaction(() => {
      const device = this.db.prepare('SELECT id, state, token, expires_at FROM device_logins WHERE state = ?').get(state) as DeviceRow | undefined;
      if (!device || device.expires_at <= now || device.token) return false;
      let user = this.db.prepare('SELECT id, status FROM users WHERE openid = ?').get(openid) as { id: string; status: Account['status'] } | undefined;
      if (!user) {
        const id = randomUUID();
        this.db.prepare('INSERT INTO users(id, openid, created_at) VALUES (?, ?, ?)').run(id, openid, now);
        user = { id, status: 'active' };
      }
      if (user.status !== 'active') return false;
      this.db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now, user.id);
      this.db.prepare('INSERT INTO tokens(token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hash(token), user.id, now + TOKEN_TTL_MS);
      this.db.prepare('UPDATE device_logins SET state = NULL, token = ? WHERE id = ?').run(token, device.id);
      return true;
    });
  }

  pollDevice(id: string, now = Date.now()): { status: 'pending' | 'expired' | 'complete'; token?: string } {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id, state, token, expires_at FROM device_logins WHERE id = ?').get(id) as DeviceRow | undefined;
      if (!row || row.expires_at <= now) return { status: 'expired' };
      if (!row.token) return { status: 'pending' };
      this.db.prepare('DELETE FROM device_logins WHERE id = ?').run(id);
      return { status: 'complete', token: row.token };
    });
  }

  accountForToken(token: string, now = Date.now(), includeDisabled = false): Account | null {
    const row = this.db.prepare(`SELECT u.*, e.normalized_email, e.email_verified_at FROM tokens t JOIN users u ON u.id = t.user_id
      LEFT JOIN email_credentials e ON e.user_id=u.id WHERE t.token_hash = ? AND t.expires_at > ?`).get(hash(token), now) as AccountRow | undefined;
    return row && (includeDisabled || row.status === 'active') ? accountFromRow(row) : null;
  }

  revokeToken(token: string): void {
    this.db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hash(token));
  }

  getAccount(userId: string): Account {
    const row = this.db.prepare(`SELECT u.*, e.normalized_email, e.email_verified_at FROM users u
      LEFT JOIN email_credentials e ON e.user_id=u.id WHERE u.id=?`).get(userId) as AccountRow | undefined;
    if (!row) throw new Error('账户不存在');
    return accountFromRow(row);
  }

  accountUsage(userId: string): AccountUsage {
    const row = this.db.prepare(`SELECT ${usageColumns} FROM users u WHERE u.id=?`).get(userId) as unknown as UsageRow;
    if (!row) throw new Error('账户不存在');
    return usageFromRow(row);
  }

  private giftedSeconds(userId: string): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(CASE WHEN seconds > 0 THEN seconds ELSE 0 END),0) AS seconds FROM ledger WHERE user_id=? AND reference LIKE 'benefit:%'")
      .get(userId) as { seconds: number };
    return row.seconds;
  }

  private ensureBenefitConfigRow(): void {
    this.db.prepare(`INSERT OR IGNORE INTO benefits_config
      (id, enabled, announcement, invite_enabled, invite_reward_seconds, gift_limit_seconds_per_user, updated_at)
      VALUES (1, 0, '', 0, 0, 0, 0)`).run();
  }

  getBenefitConfig(): BenefitConfig {
    this.ensureBenefitConfigRow();
    const row = this.db.prepare('SELECT enabled, announcement, invite_enabled, invite_reward_seconds, gift_limit_seconds_per_user FROM benefits_config WHERE id=1')
      .get() as { enabled: number; announcement: string; invite_enabled: number; invite_reward_seconds: number; gift_limit_seconds_per_user: number };
    return { enabled: row.enabled === 1, announcement: row.announcement, inviteEnabled: row.invite_enabled === 1,
      inviteRewardSeconds: row.invite_reward_seconds, giftLimitSecondsPerUser: row.gift_limit_seconds_per_user };
  }

  setBenefitConfig(config: BenefitConfig, now = Date.now(), actor = 'admin'): BenefitConfig {
    if (typeof config.announcement !== 'string' || [...config.announcement].length > 500) throw new Error('公告不能超过 500 个字符');
    if (!Number.isSafeInteger(config.inviteRewardSeconds) || config.inviteRewardSeconds < 0 || config.inviteRewardSeconds > 86_400) {
      throw new Error('邀请奖励秒数必须是 0 至 86400 的整数');
    }
    if (!Number.isSafeInteger(config.giftLimitSecondsPerUser) || config.giftLimitSecondsPerUser < 0 || config.giftLimitSecondsPerUser > 604_800) {
      throw new Error('每人赠送上限必须是 0 至 604800 的整数');
    }
    return this.transaction(() => {
      this.ensureBenefitConfigRow();
      this.db.prepare(`UPDATE benefits_config SET enabled=?, announcement=?, invite_enabled=?, invite_reward_seconds=?,
        gift_limit_seconds_per_user=?, updated_at=? WHERE id=1`).run(config.enabled ? 1 : 0, config.announcement.trim(),
        config.inviteEnabled ? 1 : 0, config.inviteRewardSeconds, config.giftLimitSecondsPerUser, now);
      this.db.prepare('INSERT INTO benefit_admin_audit(id,actor,action,details,created_at) VALUES (?,?,?,?,?)')
        .run(randomUUID(), actor, 'update-settings', JSON.stringify({ enabled: config.enabled, inviteEnabled: config.inviteEnabled,
          inviteRewardSeconds: config.inviteRewardSeconds, giftLimitSecondsPerUser: config.giftLimitSecondsPerUser,
          announcementLength: [...config.announcement.trim()].length }), now);
      return this.getBenefitConfig();
    });
  }

  benefitStatus(userId: string): BenefitStatus {
    const config = this.getBenefitConfig();
    const giftedSeconds = this.giftedSeconds(userId);
    const invited = Boolean(this.db.prepare('SELECT 1 FROM benefit_invites WHERE invitee_id=?').get(userId));
    let inviteCode = '';
    if (config.enabled && config.inviteEnabled && config.inviteRewardSeconds > 0 && config.giftLimitSecondsPerUser > 0) {
      this.transaction(() => {
        const current = this.db.prepare('SELECT code FROM invite_codes WHERE user_id=?').get(userId) as { code: string } | undefined;
        if (current) inviteCode = current.code;
        else {
          let code = '';
          do { code = `I-${randomBytes(10).toString('hex').toUpperCase()}`; }
          while (this.db.prepare('SELECT 1 FROM invite_codes WHERE code=?').get(code));
          this.db.prepare('INSERT INTO invite_codes(user_id, code, created_at) VALUES (?,?,?)').run(userId, code, Date.now());
          inviteCode = code;
        }
      });
    }
    return { ...config, inviteCode, giftedSeconds, invited };
  }

  createBenefitCode(seconds: number, note = '', now = Date.now(), actor = 'admin'): { code: string; seconds: number; note: string } {
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) throw new Error('兑换码秒数必须是 1 至 86400 的整数');
    if (typeof note !== 'string' || [...note].length > 80) throw new Error('兑换码备注不能超过 80 个字符');
    return this.transaction(() => {
      let code = '';
      let hashValue = '';
      do {
        code = `G-${randomBytes(12).toString('hex').toUpperCase()}`;
        hashValue = hash(code);
      } while (this.db.prepare('SELECT 1 FROM benefit_codes WHERE code_hash=?').get(hashValue));
      this.db.prepare(`INSERT INTO benefit_codes(id, code_hash, code_hint, seconds, note, created_at)
        VALUES (?,?,?,?,?,?)`).run(randomUUID(), hashValue, code.slice(0, 10), seconds, note.trim(), now);
      this.db.prepare('INSERT INTO benefit_admin_audit(id,actor,action,details,created_at) VALUES (?,?,?,?,?)')
        .run(randomUUID(), actor, 'create-code', JSON.stringify({ codeHint: code.slice(0, 10), seconds, note: note.trim() }), now);
      return { code, seconds, note: note.trim() };
    });
  }

  redeemBenefit(userId: string, code: string, now = Date.now()): Account {
    const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!normalized || normalized.length > 100) throw new Error('兑换码无效');
    return this.transaction(() => {
      const config = this.getBenefitConfig();
      if (!config.enabled) throw new Error('赠送活动尚未开启');
      const account = this.getAccount(userId);
      if (account.status !== 'active') throw new Error('账户已停用');
      const row = this.db.prepare('SELECT id, seconds, redeemed_at FROM benefit_codes WHERE code_hash=?').get(hash(normalized)) as
        { id: string; seconds: number; redeemed_at: number | null } | undefined;
      if (!row) throw new Error('兑换码无效');
      if (row.redeemed_at !== null) throw new Error('兑换码已使用');
      if (config.giftLimitSecondsPerUser <= 0 || this.giftedSeconds(userId) + row.seconds > config.giftLimitSecondsPerUser) {
        throw new Error('已达到赠送时长上限');
      }
      this.db.prepare('UPDATE benefit_codes SET redeemed_at=?, redeemed_by=? WHERE id=? AND redeemed_at IS NULL').run(now, userId, row.id);
      this.db.prepare('UPDATE users SET balance_seconds=balance_seconds+? WHERE id=?').run(row.seconds, userId);
      this.db.prepare('INSERT INTO ledger(id,user_id,seconds,reference,created_at) VALUES (?,?,?,?,?)')
        .run(randomUUID(), userId, row.seconds, `benefit:redeem:${row.id}`, now);
      return this.getAccount(userId);
    });
  }

  inviteBenefit(userId: string, code: string, now = Date.now()): Account {
    const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!normalized || normalized.length > 100) throw new Error('邀请码无效');
    return this.transaction(() => {
      const config = this.getBenefitConfig();
      if (!config.enabled || !config.inviteEnabled || config.inviteRewardSeconds <= 0) throw new Error('邀请活动尚未开启');
      if (config.giftLimitSecondsPerUser <= 0) throw new Error('已达到赠送时长上限');
      const account = this.getAccount(userId);
      if (account.status !== 'active') throw new Error('账户已停用');
      if (this.db.prepare('SELECT 1 FROM benefit_invites WHERE invitee_id=?').get(userId)) throw new Error('已参与过邀请活动');
      const inviterRow = this.db.prepare('SELECT user_id FROM invite_codes WHERE code=?').get(normalized) as { user_id: string } | undefined;
      if (!inviterRow) throw new Error('邀请码无效');
      if (inviterRow.user_id === userId) throw new Error('不能使用自己的邀请码');
      const inviter = this.getAccount(inviterRow.user_id);
      if (inviter.status !== 'active') throw new Error('邀请人账户已停用');
      if (this.db.prepare('SELECT 1 FROM benefit_invites WHERE inviter_id=? AND invitee_id=?').get(userId, inviter.id) ||
        this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
          SELECT inviter_id FROM benefit_invites WHERE invitee_id=?
          UNION ALL SELECT benefit_invites.inviter_id FROM benefit_invites JOIN ancestors ON benefit_invites.invitee_id=ancestors.id
        ) SELECT 1 FROM ancestors WHERE id=? LIMIT 1`).get(inviter.id, userId)) {
        throw new Error('邀请关系会形成循环');
      }
      if (this.giftedSeconds(userId) + config.inviteRewardSeconds > config.giftLimitSecondsPerUser ||
        this.giftedSeconds(inviter.id) + config.inviteRewardSeconds > config.giftLimitSecondsPerUser) {
        throw new Error('已达到赠送时长上限');
      }
      const inviteId = randomUUID();
      this.db.prepare('INSERT INTO benefit_invites(id,inviter_id,invitee_id,reward_seconds,created_at) VALUES (?,?,?,?,?)')
        .run(inviteId, inviter.id, userId, config.inviteRewardSeconds, now);
      this.db.prepare('UPDATE users SET balance_seconds=balance_seconds+? WHERE id IN (?,?)')
        .run(config.inviteRewardSeconds, inviter.id, userId);
      this.db.prepare('INSERT INTO ledger(id,user_id,seconds,reference,created_at) VALUES (?,?,?,?,?)')
        .run(randomUUID(), inviter.id, config.inviteRewardSeconds, `benefit:invite:${inviteId}:inviter`, now);
      this.db.prepare('INSERT INTO ledger(id,user_id,seconds,reference,created_at) VALUES (?,?,?,?,?)')
        .run(randomUUID(), userId, config.inviteRewardSeconds, `benefit:invite:${inviteId}:invitee`, now);
      return this.getAccount(userId);
    });
  }

  issueAccountToken(userId: string, now = Date.now()): { token: string; expiresAt: number; account: Account } {
    if (this.getAccount(userId).status !== 'active') throw new Error('账户已停用');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + TOKEN_TTL_MS;
    this.db.prepare('INSERT INTO tokens(token_hash,user_id,expires_at) VALUES(?,?,?)').run(hash(token), userId, expiresAt);
    this.db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now, userId);
    return { token, expiresAt, account: this.getAccount(userId) };
  }

  endAccountLeases(userId: string, reason: string, now = Date.now()): void {
    const rows = this.db.prepare("SELECT id FROM leases WHERE user_id=? AND status IN ('reserved','active')").all(userId) as { id: string }[];
    for (const { id } of rows) {
      const lease = this.getLease(id)!;
      if (lease.status === 'active') this.settle(lease, now, true, reason);
      else this.endReservation(id, now, reason);
    }
    this.db.prepare('DELETE FROM asr_finalizations WHERE lease_id IN (SELECT id FROM leases WHERE user_id=?)').run(userId);
  }

  revokeAccountTokens(userId: string, now = Date.now()): void {
    this.db.prepare('DELETE FROM tokens WHERE user_id=?').run(userId);
    this.endAccountLeases(userId, 'password_reset', now);
  }

  issueDevToken(name: string, now = Date.now()): { token: string; account: Account } {
    return this.transaction(() => {
      const openid = `dev:${name}`;
      let user = this.db.prepare('SELECT id FROM users WHERE openid = ?').get(openid) as { id: string } | undefined;
      if (!user) {
        user = { id: randomUUID() };
        this.db.prepare('INSERT INTO users(id, openid, created_at) VALUES (?, ?, ?)').run(user.id, openid, now);
      }
      const token = randomBytes(32).toString('base64url');
      this.db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now, user.id);
      this.db.prepare('INSERT INTO tokens(token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hash(token), user.id, now + TOKEN_TTL_MS);
      return { token, account: this.getAccount(user.id) };
    });
  }

  createAdminSession(token: string, now = Date.now()): void {
    this.db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('INSERT INTO admin_sessions(token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(hash(token), now, now + 12 * 60 * 60 * 1000);
  }

  hasAdminSession(token: string, now = Date.now()): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at > ?').get(hash(token), now));
  }

  revokeAdminSession(token: string): void {
    this.db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hash(token));
  }

  private adminUserQuery(): string {
    return `SELECT u.*, e.normalized_email, e.email_verified_at, ${usageColumns},
      l.status AS lease_status, l.last_metered_at, l.deadline_at FROM users u
      LEFT JOIN email_credentials e ON e.user_id=u.id
      LEFT JOIN leases l ON l.user_id = u.id AND l.status IN ('reserved', 'active')`;
  }

  listAdminUsers(limit: number, cursor?: string, query = ''): Page<AdminUser> {
    const after = decodeCursor(cursor);
    const prefix = `${query.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.db.prepare(`${this.adminUserQuery()}
      WHERE (? = '' OR u.id LIKE ? ESCAPE '\\' OR u.openid LIKE ? ESCAPE '\\' OR e.normalized_email LIKE ? ESCAPE '\\' OR u.nickname LIKE ? ESCAPE '\\')
      AND (? IS NULL OR u.created_at < ? OR (u.created_at = ? AND u.id < ?))
      ORDER BY u.created_at DESC, u.id DESC LIMIT ?`).all(query, prefix, prefix, prefix.toLowerCase(), prefix,
      after?.createdAt ?? null, after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as AdminUserRow[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map(adminUser), nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  getAdminUser(id: string): AdminUser | null {
    const row = this.db.prepare(`${this.adminUserQuery()} WHERE u.id = ?`).get(id) as AdminUserRow | undefined;
    return row ? adminUser(row) : null;
  }

  listAdminInterviews(userId: string, limit: number, cursor?: string): Page<InterviewSummary> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT * FROM leases WHERE user_id=?
      AND (? IS NULL OR COALESCE(created_at,0) < ? OR (COALESCE(created_at,0)=? AND id<?))
      ORDER BY COALESCE(created_at,0) DESC,id DESC LIMIT ?`).all(userId, after?.createdAt ?? null,
      after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as
      (LeaseRow & { created_at: number | null; activated_at: number | null; ended_at: number | null; close_reason: string | null })[];
    const selected = rows.slice(0, limit);
    const last = selected.at(-1);
    return { items: selected.map(row => ({ id: row.id, status: row.status, createdAt: row.created_at,
      activatedAt: row.activated_at, endedAt: row.ended_at, consumedSeconds: row.consumed_seconds,
      closeReason: row.close_reason, historicalIncomplete: row.created_at === null })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.created_at ?? 0, last.id) : null };
  }

  authorizeProvider(userId: string, purpose: 'interview' | 'prep' | 'test' | 'asr-test', leaseId?: string, now = Date.now()): void {
    this.transaction(() => {
      const account = this.getAccount(userId);
      if (account.status !== 'active') throw new Error('账户已停用');
      if (account.balanceSeconds <= 0) throw new Error('面试时长不足，请先购买');
      if (purpose === 'interview') {
        const lease = leaseId ? this.getLease(leaseId) : null;
        if (!lease || lease.userId !== userId || lease.status !== 'active' || lease.deadlineAt <= now) {
          throw new Error('当前没有有效的面试计时会话');
        }
        const recent = this.db.prepare('SELECT count(*) AS count FROM provider_requests WHERE user_id = ? AND purpose = ? AND created_at >= ?')
          .get(userId, purpose, now - 60_000) as { count: number };
        if (recent.count >= 20) throw new Error('模型请求过于频繁，请稍后再试');
        this.db.prepare('INSERT INTO provider_requests(id, user_id, purpose, created_at) VALUES (?, ?, ?, ?)')
          .run(randomUUID(), userId, purpose, now);
        return;
      }
      const since = now - 24 * 60 * 60 * 1000;
      const count = this.db.prepare('SELECT count(*) AS count FROM provider_requests WHERE user_id = ? AND purpose = ? AND created_at >= ?')
        .get(userId, purpose, since) as { count: number };
      if (count.count >= (purpose === 'test' || purpose === 'asr-test' ? 5 : 20)) throw new Error('今日请求次数已用完，请稍后再试');
      this.db.prepare('INSERT INTO provider_requests(id, user_id, purpose, created_at) VALUES (?, ?, ?, ?)')
        .run(randomUUID(), userId, purpose, now);
    });
  }

  leaseForProxy(userId: string, leaseId: string, allowReserved = false, now = Date.now()): Lease {
    const lease = this.getLease(leaseId);
    if (!lease || lease.userId !== userId || lease.deadlineAt <= now ||
      (lease.status !== 'active' && !(allowReserved && lease.status === 'reserved'))) {
      throw new Error('当前没有有效的面试计时会话');
    }
    return lease;
  }

  asrLeaseForProxy(userId: string, leaseId: string, now = Date.now()): Lease {
    const lease = this.getLease(leaseId);
    if (!lease || lease.userId !== userId) throw new Error('当前没有有效的面试计时会话');
    if ((lease.status === 'active' || lease.status === 'reserved') && lease.deadlineAt > now) return lease;
    if (lease.status === 'ended' && this.db.prepare('SELECT 1 FROM asr_finalizations WHERE lease_id = ? AND expires_at > ?')
      .get(leaseId, now)) return lease;
    throw new Error('当前没有有效的面试计时会话');
  }

  authorizeAsrPacket(userId: string, leaseId: string, bytes: number, now = Date.now()): boolean {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return false;
    const lease = this.asrLeaseForProxy(userId, leaseId, now);
    if (lease.status !== 'ended') return true;
    return this.db.prepare(`UPDATE asr_finalizations SET remaining_bytes = remaining_bytes - ?
      WHERE lease_id = ? AND expires_at > ? AND remaining_bytes >= ?`).run(bytes, leaseId, now, bytes).changes === 1;
  }

  settleExpiredLeases(now = Date.now()): void {
    const rows = this.db.prepare("SELECT id, user_id, status, consumed_seconds, last_metered_at, deadline_at FROM leases WHERE status IN ('reserved', 'active') AND deadline_at <= ?")
      .all(now) as unknown as LeaseRow[];
    for (const row of rows) this.transaction(() => {
      const lease = this.getLease(row.id);
      if (!lease || lease.status === 'ended' || lease.deadlineAt > now) return;
      if (lease.status === 'reserved') this.endReservation(lease.id, lease.deadlineAt, 'reservation_expired');
      else this.settle(lease, now, true);
    });
  }

  listAdminOrders(userId: string, limit: number, cursor?: string): Page<Order & { createdAt: number; paidAt: number | null; refundStatus: Refund['status'] | null; refundReason: string | null; refundRequestedBy: string | null; policyVersion: string | null; policyAcceptedAt: number | null }> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT o.id, o.user_id, o.minutes, o.amount_fen, o.status, o.created_at, o.paid_at,
      r.status AS refund_status, r.reason AS refund_reason, r.requested_by AS refund_requested_by,
      p.version AS policy_version, p.accepted_at AS policy_accepted_at
      FROM orders o LEFT JOIN refunds r ON r.id = (SELECT latest.id FROM refunds latest WHERE latest.order_id = o.id
        ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
      LEFT JOIN order_policy_acceptances p ON p.order_id = o.id
      WHERE o.user_id = ? AND (? IS NULL OR o.created_at < ? OR (o.created_at = ? AND o.id < ?))
      ORDER BY o.created_at DESC, o.id DESC LIMIT ?`).all(userId,
      after?.createdAt ?? null, after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as AdminOrderRow[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map((row) => ({ id: row.id, userId: row.user_id, minutes: row.minutes, amountFen: row.amount_fen,
      status: row.status, createdAt: row.created_at, paidAt: row.paid_at, refundStatus: row.refund_status,
      refundReason: row.refund_reason, refundRequestedBy: row.refund_requested_by,
      policyVersion: row.policy_version, policyAcceptedAt: row.policy_accepted_at })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  listAdminLedger(userId: string, limit: number, cursor?: string): Page<{ id: string; seconds: number; reference: string; createdAt: number }> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT id, seconds, reference, created_at FROM ledger
      WHERE user_id = ? AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(userId,
      after?.createdAt ?? null, after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as LedgerRow[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map((row) => ({ id: row.id, seconds: row.seconds, reference: row.reference, createdAt: row.created_at })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  createOrder(userId: string, minutes: number, amountFen: number, now = Date.now(), policy?: {
    version: string; termsUrl: string; privacyUrl: string; refundUrl: string
  }, source: 'purchase' | 'development' = 'purchase'): Order {
    const order: Order = { id: `C${now}${randomUUID().replaceAll('-', '').slice(0, 12)}`, userId, minutes, amountFen, status: 'pending' };
    this.transaction(() => {
      this.db.prepare('INSERT INTO orders(id, user_id, minutes, amount_fen, status, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(order.id, userId, minutes, amountFen, order.status, now, source);
      if (policy) this.db.prepare(`INSERT INTO order_policy_acceptances
        (order_id, version, terms_url, privacy_url, refund_url, accepted_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(order.id, policy.version, policy.termsUrl, policy.privacyUrl, policy.refundUrl, now);
    });
    return order;
  }

  setOrderCodeUrl(orderId: string, codeUrl: string): void {
    if (!codeUrl.startsWith('weixin://') || codeUrl.length > 2_048) throw new Error('支付二维码地址无效');
    this.db.prepare("UPDATE orders SET code_url = ? WHERE id = ? AND status = 'pending'").run(codeUrl, orderId);
  }

  resumablePaymentCode(userId: string, orderId: string, now = Date.now()): string | null {
    const row = this.db.prepare(`SELECT code_url FROM orders WHERE id = ? AND user_id = ?
      AND status = 'pending' AND created_at > ?`).get(orderId, userId, now - PAYMENT_QR_TTL_MS) as { code_url: string | null } | undefined;
    return row?.code_url ?? null;
  }

  listUserOrders(userId: string, limit = 20, cursor?: string, now = Date.now()): Page<UserOrder> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT o.id, o.user_id, o.minutes, o.amount_fen, o.status, o.created_at,
      o.paid_at, o.code_url,
      (SELECT r.status FROM refunds r WHERE r.order_id = o.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS refund_status
      FROM orders o WHERE o.user_id = ? AND (? IS NULL OR o.created_at < ? OR (o.created_at = ? AND o.id < ?))
      ORDER BY o.created_at DESC, o.id DESC LIMIT ?`).all(userId,
      after?.createdAt ?? null, after?.createdAt ?? null, after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as
      (OrderRow & { created_at: number; paid_at: number | null; code_url: string | null; refund_status: Refund['status'] | null })[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map((row) => ({ id: row.id, userId: row.user_id, minutes: row.minutes,
      amountFen: row.amount_fen, status: row.status, createdAt: row.created_at, paidAt: row.paid_at,
      refundStatus: row.refund_status,
      canResumePayment: row.status === 'pending' && Boolean(row.code_url) && row.created_at > now - PAYMENT_QR_TTL_MS })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  getOrder(id: string): Order | null {
    const row = this.db.prepare('SELECT id, user_id, minutes, amount_fen, status FROM orders WHERE id = ?').get(id) as OrderRow | undefined;
    return row ? { id: row.id, userId: row.user_id, minutes: row.minutes, amountFen: row.amount_fen, status: row.status } : null;
  }

  pendingOrders(limit = 100, cursor?: string): Page<Order> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT id, user_id, minutes, amount_fen, status, created_at FROM orders
      WHERE status = 'pending' AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(after?.createdAt ?? null, after?.createdAt ?? null,
      after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as (OrderRow & { created_at: number })[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map((row) => ({ id: row.id, userId: row.user_id, minutes: row.minutes,
      amountFen: row.amount_fen, status: row.status })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  settledOrders(limit = 100, cursor?: string): Page<Order> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT id, user_id, minutes, amount_fen, status, created_at FROM orders
      WHERE status = 'paid' AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(after?.createdAt ?? null, after?.createdAt ?? null,
      after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as (OrderRow & { created_at: number })[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map((row) => ({ id: row.id, userId: row.user_id, minutes: row.minutes,
      amountFen: row.amount_fen, status: row.status })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  recordPaymentAudit(order: Order, providerStatus: string, now = Date.now()): void {
    const inconsistent = order.status === 'paid' ? providerStatus !== 'SUCCESS'
      : order.status === 'refunded' ? providerStatus !== 'REFUND'
        : order.status === 'closed' ? providerStatus === 'SUCCESS'
        : order.status === 'pending' && ['ORDER_NOT_EXIST', 'CLOSE_FAILED', 'CLOSE_UNCONFIRMED', 'CLOSE_DEFERRED'].includes(providerStatus);
    if (inconsistent) {
      this.db.prepare(`INSERT INTO payment_audit_findings(order_id, local_status, provider_status, detected_at, resolved_at)
        VALUES (?, ?, ?, ?, NULL) ON CONFLICT(order_id) DO UPDATE SET local_status = excluded.local_status,
        provider_status = excluded.provider_status, detected_at = excluded.detected_at, resolved_at = NULL`)
        .run(order.id, order.status, providerStatus, now);
    } else {
      this.db.prepare('UPDATE payment_audit_findings SET resolved_at = ? WHERE order_id = ? AND resolved_at IS NULL')
        .run(now, order.id);
    }
  }

  openPaymentAudits(limit = 50): PaymentAuditFinding[] {
    const rows = this.db.prepare(`SELECT a.order_id, o.user_id, a.local_status, a.provider_status, a.detected_at
      FROM payment_audit_findings a JOIN orders o ON o.id = a.order_id
      WHERE a.resolved_at IS NULL ORDER BY a.detected_at DESC LIMIT ?`).all(limit) as unknown as {
        order_id: string; user_id: string; local_status: Order['status']; provider_status: string; detected_at: number
      }[];
    return rows.map((row) => ({ orderId: row.order_id, userId: row.user_id, localStatus: row.local_status,
      providerStatus: row.provider_status, detectedAt: row.detected_at }));
  }

  operationalCounts(): { pendingOrders: number; pendingRefunds: number; auditFindings: number } {
    const count = (table: 'orders' | 'refunds' | 'payment_audit_findings', clause: string): number =>
      (this.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE ${clause}`).get() as { count: number }).count;
    return { pendingOrders: count('orders', "status = 'pending'"),
      pendingRefunds: count('refunds', "status = 'pending'"),
      auditFindings: count('payment_audit_findings', 'resolved_at IS NULL') };
  }

  closeOrder(id: string): void {
    this.db.prepare("UPDATE orders SET status = 'closed' WHERE id = ? AND status = 'pending'").run(id);
  }

  reconcileMissingPaymentOrder(order: Order, now = Date.now()): void {
    const row = this.db.prepare('SELECT status, created_at, code_url FROM orders WHERE id = ?')
      .get(order.id) as { status: Order['status']; created_at: number; code_url: string | null } | undefined;
    if (!row || row.status !== 'pending') return;
    if (row.code_url) {
      if (now - row.created_at >= PAYMENT_QR_TTL_MS) this.recordPaymentAudit(order, 'ORDER_NOT_EXIST', now);
    } else if (now - row.created_at >= MISSING_PAYMENT_GRACE_MS) this.closeOrder(order.id);
  }

  getRefund(id: string): Refund | null {
    const row = this.db.prepare('SELECT id, order_id, user_id, seconds, amount_fen, status, reason, requested_by FROM refunds WHERE id = ?')
      .get(id) as RefundRow | undefined;
    return row ? { id: row.id, orderId: row.order_id, userId: row.user_id, seconds: row.seconds,
      amountFen: row.amount_fen, status: row.status, reason: row.reason, requestedBy: row.requested_by } : null;
  }

  pendingRefunds(limit = 100, cursor?: string): Page<Refund> {
    return this.refundsForStatus('pending', limit, cursor);
  }

  successfulRefunds(limit = 100, cursor?: string): Page<Refund> {
    return this.refundsForStatus('success', limit, cursor);
  }

  private refundsForStatus(status: 'pending' | 'success', limit: number, cursor?: string): Page<Refund> {
    const after = decodeCursor(cursor);
    const rows = this.db.prepare(`SELECT id, order_id, user_id, seconds, amount_fen, status, reason, requested_by, created_at FROM refunds
      WHERE status = ? AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(status, after?.createdAt ?? null, after?.createdAt ?? null,
      after?.createdAt ?? null, after?.id ?? null, limit + 1) as unknown as (RefundRow & { created_at: number })[];
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items: items.map((row) => ({ id: row.id, orderId: row.order_id, userId: row.user_id,
      seconds: row.seconds, amountFen: row.amount_fen, status: row.status, reason: row.reason, requestedBy: row.requested_by })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
  }

  reserveRefund(orderId: string, reason: string, now = Date.now(), requestedBy: string | null = null): Refund {
    return this.transaction(() => {
      const order = this.getOrder(orderId);
      if (!order || order.status !== 'paid') throw new Error('只有已支付订单可以退款');
      if (this.db.prepare("SELECT 1 FROM refunds WHERE order_id = ? AND status IN ('pending', 'success')").get(orderId)) {
        throw new Error('该订单已有退款申请');
      }
      if (this.db.prepare("SELECT 1 FROM leases WHERE user_id = ? AND status IN ('reserved', 'active')").get(order.userId)) {
        throw new Error('用户正在面试，请结束后再退款');
      }
      const seconds = order.minutes * 60;
      if (this.getAccount(order.userId).balanceSeconds < seconds) throw new Error('套餐时长已使用，无法整笔退款');
      const id = `R${now}${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      this.db.prepare('INSERT INTO refunds(id, order_id, user_id, seconds, amount_fen, status, reason, requested_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, order.id, order.userId, seconds, order.amountFen, 'pending', reason, requestedBy, now, now);
      this.db.prepare('UPDATE users SET balance_seconds = balance_seconds - ? WHERE id = ?').run(seconds, order.userId);
      this.db.prepare('INSERT INTO ledger(id, user_id, seconds, reference, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(randomUUID(), order.userId, -seconds, `refund:reserve:${id}`, now);
      return this.getRefund(id)!;
    });
  }

  settleRefund(id: string, result: 'success' | 'failed', now = Date.now()): Refund {
    return this.transaction(() => {
      const refund = this.getRefund(id);
      if (!refund) throw new Error('退款不存在');
      if (refund.status !== 'pending') return refund;
      this.db.prepare('UPDATE refunds SET status = ?, updated_at = ? WHERE id = ?').run(result, now, id);
      if (result === 'success') {
        this.db.prepare("UPDATE orders SET status = 'refunded' WHERE id = ? AND status = 'paid'").run(refund.orderId);
      } else {
        this.db.prepare('UPDATE users SET balance_seconds = balance_seconds + ? WHERE id = ?').run(refund.seconds, refund.userId);
        this.db.prepare('INSERT INTO ledger(id, user_id, seconds, reference, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(randomUUID(), refund.userId, refund.seconds, `refund:restore:${id}`, now);
      }
      return this.getRefund(id)!;
    });
  }

  creditPaidOrder(id: string, amountFen: number, now = Date.now()): Account | null {
    return this.transaction(() => {
      const order = this.getOrder(id);
      if (!order || order.amountFen !== amountFen) return null;
      if (order.status === 'paid') return this.getAccount(order.userId);
      if (order.status !== 'pending') return null;
      const seconds = order.minutes * 60;
      const source = (this.db.prepare('SELECT source FROM orders WHERE id=?').get(id) as { source: string }).source;
      this.db.prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'pending'").run(now, id);
      this.db.prepare('INSERT INTO ledger(id, user_id, seconds, reference, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(randomUUID(), order.userId, seconds, `${source === 'development' ? 'dev-order' : 'order'}:${id}`, now);
      this.db.prepare('UPDATE users SET balance_seconds = balance_seconds + ? WHERE id = ?').run(seconds, order.userId);
      return this.getAccount(order.userId);
    });
  }

  private rowToLease(row: LeaseRow): Lease {
    return { id: row.id, userId: row.user_id, status: row.status, consumedSeconds: row.consumed_seconds,
      lastMeteredAt: row.last_metered_at, deadlineAt: row.deadline_at };
  }

  private getLease(id: string): Lease | null {
    const row = this.db.prepare('SELECT id, user_id, status, consumed_seconds, last_metered_at, deadline_at FROM leases WHERE id = ?').get(id) as LeaseRow | undefined;
    return row ? this.rowToLease(row) : null;
  }

  private endReservation(id: string, now: number, reason: string): void {
    this.db.prepare("UPDATE leases SET status='ended',ended_at=?,close_reason=? WHERE id=? AND status='reserved'").run(now, reason, id);
  }

  private settle(lease: Lease, now: number, end: boolean, reason = 'completed'): Lease {
    if (lease.status !== 'active') return lease;
    const meteredAt = Math.min(now, lease.deadlineAt);
    const elapsed = Math.max(0, end || meteredAt >= lease.deadlineAt
      ? Math.ceil((meteredAt - lease.lastMeteredAt) / 1000) : Math.floor((meteredAt - lease.lastMeteredAt) / 1000));
    const balance = this.getAccount(lease.userId).balanceSeconds;
    const charged = Math.min(elapsed, balance);
    const shouldEnd = end || meteredAt >= lease.deadlineAt || charged < elapsed || balance === charged;
    if (charged) {
      this.db.prepare('UPDATE users SET balance_seconds = balance_seconds - ? WHERE id = ?').run(charged, lease.userId);
      this.db.prepare('INSERT INTO ledger(id, user_id, seconds, reference, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(randomUUID(), lease.userId, -charged, `lease:${lease.id}:${lease.lastMeteredAt}`, now);
    }
    const chargedUntil = shouldEnd ? meteredAt : lease.lastMeteredAt + charged * 1000;
    const remaining = balance - charged;
    if (shouldEnd) this.db.prepare('UPDATE leases SET ended_at=?,close_reason=? WHERE id=?').run(meteredAt,
      remaining === 0 ? 'balance_exhausted' : meteredAt >= lease.deadlineAt ? 'expired' : reason, lease.id);
    this.db.prepare('UPDATE leases SET status = ?, consumed_seconds = consumed_seconds + ?, last_metered_at = ?, deadline_at = ? WHERE id = ?')
      .run(shouldEnd ? 'ended' : 'active', charged, chargedUntil,
        shouldEnd ? meteredAt : now + Math.min(LEASE_TTL_MS, remaining * 1000), lease.id);
    const finalizationExpiresAt = meteredAt + ASR_FINALIZATION_MS;
    if (shouldEnd && lease.consumedSeconds + charged > 0 && finalizationExpiresAt > now) {
      this.db.prepare('DELETE FROM asr_finalizations WHERE expires_at <= ?').run(now);
      this.db.prepare('INSERT INTO asr_finalizations(lease_id, expires_at, remaining_bytes) VALUES (?, ?, ?)')
        .run(lease.id, finalizationExpiresAt,
          Math.min(MAX_ASR_FINALIZATION_BYTES, (lease.consumedSeconds + charged) * 64_000));
    }
    return this.getLease(lease.id)!;
  }

  startLease(userId: string, now = Date.now()): { lease: Lease; account: Account } {
    return this.transaction(() => {
      const open = this.db.prepare("SELECT id FROM leases WHERE user_id = ? AND status IN ('reserved', 'active')").get(userId) as { id: string } | undefined;
      if (open) {
        const lease = this.getLease(open.id)!;
        if (lease.status === 'reserved' && lease.deadlineAt <= now) {
          this.endReservation(lease.id, lease.deadlineAt, 'reservation_expired');
        } else if (lease.status === 'active') this.settle(lease, now, false);
      }
      const stillActive = this.db.prepare("SELECT id FROM leases WHERE user_id = ? AND status IN ('reserved', 'active')").get(userId);
      if (stillActive) throw new Error('账户已有一场正在进行的面试');
      const account = this.getAccount(userId);
      if (account.status !== 'active') throw new Error('账户已停用');
      if (account.balanceSeconds <= 0) throw new Error('面试时长不足，请先购买');
      const id = randomUUID();
      this.db.prepare("INSERT INTO leases(id, user_id, status, last_metered_at, deadline_at, created_at) VALUES (?, ?, 'reserved', ?, ?, ?)")
        .run(id, userId, now, now + RESERVATION_TTL_MS, now);
      return { lease: this.getLease(id)!, account };
    });
  }

  activateLease(userId: string, leaseId: string, now = Date.now()): { lease: Lease; account: Account } {
    return this.transaction(() => {
      const lease = this.getLease(leaseId);
      if (!lease || lease.userId !== userId) throw new Error('计时会话不存在');
      if (lease.status === 'reserved' && lease.deadlineAt > now) {
        const account = this.getAccount(userId);
        if (account.balanceSeconds <= 0) throw new Error('面试时长不足，请先购买');
        this.db.prepare("UPDATE leases SET status = 'active', last_metered_at = ?, deadline_at = ?, activated_at=? WHERE id = ?")
          .run(now, now + Math.min(LEASE_TTL_MS, account.balanceSeconds * 1000), now, leaseId);
      } else if (lease.status !== 'active') throw new Error('面试准备已过期，请重新开始');
      return { lease: this.getLease(leaseId)!, account: this.getAccount(userId) };
    });
  }

  heartbeat(userId: string, leaseId: string, now = Date.now()): { lease: Lease; account: Account } {
    return this.transaction(() => {
      const lease = this.getLease(leaseId);
      if (!lease || lease.userId !== userId) throw new Error('计时会话不存在');
      if (lease.status === 'reserved') throw new Error('面试尚未开始计时');
      return { lease: this.settle(lease, now, false), account: this.getAccount(userId) };
    });
  }

  endLease(userId: string, leaseId: string, now = Date.now()): { lease: Lease; account: Account } {
    return this.transaction(() => {
      const lease = this.getLease(leaseId);
      if (!lease || lease.userId !== userId) throw new Error('计时会话不存在');
      if (lease.status === 'reserved') {
        this.endReservation(leaseId, Math.min(now, lease.deadlineAt), 'cancelled');
        return { lease: this.getLease(leaseId)!, account: this.getAccount(userId) };
      }
      return { lease: this.settle(lease, now, true), account: this.getAccount(userId) };
    });
  }

  close(): void { this.db.close(); }
}
