import { createHmac, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { EmailService } from './emailService';
import { EmailAuthError, normalizeEmail, validatedPassword, validatedPurpose, type EmailPurpose } from './emailValidation';
import { BillingStore } from './store';

const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummySalt = randomBytes(16);
const dummyDigest = randomBytes(32);
let hashing = 0;

async function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (hashing >= 2) throw new EmailAuthError(429, 'RATE_LIMITED', '认证请求较多，请稍后再试', 2);
  hashing++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, SCRYPT, (error, key) => error ? reject(error) : resolve(key));
    });
  } finally { hashing--; }
}

export async function hashEmailPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const digest = await derive(password, salt);
  return ['scrypt', 'v1', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), digest.toString('base64url')].join('$');
}

async function passwordMatches(password: string, encoded: string | null): Promise<boolean> {
  const parts = encoded?.split('$') ?? [];
  const usable = parts.length === 7 && parts[0] === 'scrypt' && parts[1] === 'v1' &&
    parts[2] === String(SCRYPT.N) && parts[3] === '8' && parts[4] === '3' &&
    /^[A-Za-z0-9_-]{22}$/.test(parts[5]) && /^[A-Za-z0-9_-]{43}$/.test(parts[6]);
  const digest = await derive(password, usable ? Buffer.from(parts[5], 'base64url') : dummySalt);
  const expected = usable ? Buffer.from(parts[6], 'base64url') : dummyDigest;
  return timingSafeEqual(digest, expected) && usable;
}

interface Credentials { user_id: string; password_hash: string }
interface Challenge { id: string; email: string; purpose: EmailPurpose; digest: string; expires_at: number; attempts: number; consumed_at: number | null }
interface Rate { kind: string; subject: string; window: number; maximum: number }

export class EmailAuth {
  private readonly codeKey: Buffer | null;
  constructor(private readonly store: BillingStore, readonly mail: EmailService, key: Buffer | null) {
    this.codeKey = key ? createHmac('sha256', key).update('interview-coach/email-code/v1').digest() : null;
  }

  private credentials(email: string): Credentials | undefined {
    return this.store.db.prepare('SELECT user_id,password_hash FROM email_credentials WHERE normalized_email=?').get(email) as Credentials | undefined;
  }

  private digest(id: string, email: string, purpose: EmailPurpose, code: string): string {
    if (!this.codeKey) throw new EmailAuthError(503, 'EMAIL_UNAVAILABLE', '邮件服务暂不可用');
    return createHmac('sha256', this.codeKey).update(JSON.stringify([id, email, purpose, code])).digest('hex');
  }

  private checkRates(rates: Rate[], now: number): void {
    for (const rate of rates) {
      const row = this.store.db.prepare('SELECT COUNT(*) AS count,MIN(created_at) AS first FROM auth_attempts WHERE kind=? AND subject=? AND created_at>?')
        .get(rate.kind, rate.subject, now - rate.window) as { count: number; first: number | null };
      if (row.count >= rate.maximum) throw new EmailAuthError(429, 'RATE_LIMITED', '操作过于频繁，请稍后重试',
        Math.max(1, Math.ceil(((row.first ?? now) + rate.window - now) / 1000)));
    }
  }

  private recordRates(rates: Rate[], now: number): string[] {
    return rates.map(rate => {
      const id = randomUUID();
      this.store.db.prepare('INSERT INTO auth_attempts(id,kind,subject,created_at) VALUES(?,?,?,?)').run(id, rate.kind, rate.subject, now);
      return id;
    });
  }

  private cleanup(now: number): void {
    this.store.db.prepare('DELETE FROM auth_attempts WHERE created_at<=?').run(now - 3_600_000);
    this.store.db.prepare('DELETE FROM email_challenges WHERE created_at<=?').run(now - 3_600_000);
    this.store.db.prepare('DELETE FROM tokens WHERE expires_at<=?').run(now);
  }

  requestCode(input: Record<string, unknown>, ip: string, now = Date.now()) {
    const email = normalizeEmail(input.email);
    const purpose = validatedPurpose(input.purpose);
    this.mail.assertAvailable(purpose);
    const id = randomBytes(24).toString('base64url');
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const expiresAt = now + 600_000;
    const rates: Rate[] = [
      { kind: 'code-ip-minute', subject: ip, window: 60_000, maximum: 10 },
      { kind: 'code-ip-hour', subject: ip, window: 3_600_000, maximum: 60 },
      { kind: 'code-global', subject: '*', window: 60_000, maximum: 100 },
    ];
    const eligible = this.store.transaction(() => {
      this.cleanup(now);
      this.checkRates(rates, now);
      const recent = this.store.db.prepare('SELECT COUNT(*) AS count,MAX(created_at) AS latest,MIN(created_at) AS first FROM email_challenges WHERE email=? AND purpose=? AND created_at>?')
        .get(email, purpose, now - 3_600_000) as { count: number; latest: number | null; first: number | null };
      const delay = Math.max(recent.latest === null ? 0 : recent.latest + 60_000 - now,
        recent.count >= 5 ? (recent.first ?? now) + 3_600_000 - now : 0);
      if (delay > 0) throw new EmailAuthError(429, 'RATE_LIMITED', '验证码申请过于频繁，请稍后重试', Math.ceil(delay / 1000));
      this.recordRates(rates, now);
      this.store.db.prepare('UPDATE email_challenges SET consumed_at=? WHERE email=? AND purpose=? AND consumed_at IS NULL').run(now, email, purpose);
      this.store.db.prepare('INSERT INTO email_challenges(id,email,purpose,digest,created_at,expires_at) VALUES(?,?,?,?,?,?)')
        .run(id, email, purpose, this.digest(id, email, purpose, code), now, expiresAt);
      const exists = Boolean(this.credentials(email));
      return purpose === 'register' ? !exists : exists;
    });
    this.mail.enqueue(email, purpose, code, eligible, expiresAt, now);
    return { challengeId: id, expiresInSeconds: 600, retryAfterSeconds: 60,
      message: '申请已受理，请检查邮箱或稍后重试' };
  }

  private checkChallenge(input: Record<string, unknown>, email: string, purpose: EmailPurpose, now: number): boolean {
    if (typeof input.challengeId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(input.challengeId) ||
      typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) return false;
    const row = this.store.db.prepare('SELECT * FROM email_challenges WHERE id=?').get(input.challengeId) as Challenge | undefined;
    if (!row || row.email !== email || row.purpose !== purpose || row.expires_at <= now || row.consumed_at !== null || row.attempts >= 5) return false;
    const valid = timingSafeEqual(Buffer.from(row.digest, 'hex'), Buffer.from(this.digest(row.id, email, purpose, input.code), 'hex'));
    if (!valid) this.store.db.prepare('UPDATE email_challenges SET attempts=attempts+1 WHERE id=?').run(row.id);
    return valid;
  }

  private assertCode(input: Record<string, unknown>, email: string, purpose: EmailPurpose, now: number): void {
    if (!this.checkChallenge(input, email, purpose, now)) {
      throw new EmailAuthError(400, 'CODE_INVALID_OR_EXPIRED', '验证码无效、已使用或已过期，请重新申请');
    }
  }

  private submitRate(ip: string, now: number): void {
    const rates: Rate[] = [{ kind: 'code-submit', subject: ip, window: 60_000, maximum: 30 },
      { kind: 'auth-global', subject: '*', window: 60_000, maximum: 100 }];
    this.store.transaction(() => { this.cleanup(now); this.checkRates(rates, now); this.recordRates(rates, now); });
  }

  async register(input: Record<string, unknown>, ip: string, now = Date.now()) {
    this.mail.assertAvailable('register');
    const email = normalizeEmail(input.email);
    const password = validatedPassword(input.password);
    if (input.nickname !== undefined && (typeof input.nickname !== 'string' || [...input.nickname.trim()].length > 40)) {
      throw new EmailAuthError(400, 'VALIDATION_ERROR', '昵称最多 40 个字符');
    }
    const nickname = typeof input.nickname === 'string' && input.nickname.trim() ? input.nickname.trim() : '面试学员';
    this.submitRate(ip, now);
    this.assertCode(input, email, 'register', now);
    const encoded = await hashEmailPassword(password);
    return this.store.transaction(() => {
      const completedAt = Math.max(now, Date.now());
      this.assertCode(input, email, 'register', completedAt);
      if (this.credentials(email)) throw new EmailAuthError(400, 'REGISTRATION_FAILED', '无法完成注册，请检查信息或尝试登录/找回密码');
      const userId = randomUUID();
      this.store.db.prepare('INSERT INTO users(id,created_at,nickname) VALUES(?,?,?)').run(userId, completedAt, nickname);
      this.store.db.prepare('INSERT INTO email_credentials(user_id,normalized_email,password_hash,email_verified_at,password_updated_at) VALUES(?,?,?,?,?)')
        .run(userId, email, encoded, completedAt, completedAt);
      this.store.db.prepare('UPDATE email_challenges SET consumed_at=? WHERE id=?').run(completedAt, String(input.challengeId));
      return this.store.issueAccountToken(userId, completedAt);
    });
  }

  async login(input: Record<string, unknown>, ip: string, now = Date.now()) {
    const email = normalizeEmail(input.email);
    const password = validatedPassword(input.password);
    const rates: Rate[] = [
      { kind: 'login-email', subject: email, window: 900_000, maximum: 5 },
      { kind: 'login-ip', subject: ip, window: 900_000, maximum: 30 },
      { kind: 'auth-global', subject: '*', window: 60_000, maximum: 100 },
    ];
    const attempts = this.store.transaction(() => { this.cleanup(now); this.checkRates(rates, now); return this.recordRates(rates, now); });
    const credentials = this.credentials(email);
    const valid = await passwordMatches(password, credentials?.password_hash ?? null);
    if (!valid || !credentials) throw new EmailAuthError(401, 'AUTH_INVALID', '邮箱或密码不正确');
    return this.store.transaction(() => {
      if (this.credentials(email)?.password_hash !== credentials.password_hash) throw new EmailAuthError(401, 'AUTH_INVALID', '邮箱或密码不正确');
      if (this.store.getAccount(credentials.user_id).status !== 'active') throw new EmailAuthError(403, 'ACCOUNT_DISABLED', '账户已停用，请联系管理员');
      for (const id of attempts.slice(0, 2)) this.store.db.prepare('DELETE FROM auth_attempts WHERE id=?').run(id);
      return this.store.issueAccountToken(credentials.user_id, Math.max(now, Date.now()));
    });
  }

  async resetPassword(input: Record<string, unknown>, ip: string, now = Date.now()) {
    this.mail.assertAvailable('reset_password');
    const email = normalizeEmail(input.email);
    const password = validatedPassword(input.newPassword);
    this.submitRate(ip, now);
    this.assertCode(input, email, 'reset_password', now);
    const encoded = await hashEmailPassword(password);
    this.store.transaction(() => {
      const completedAt = Math.max(now, Date.now());
      this.assertCode(input, email, 'reset_password', completedAt);
      const credentials = this.credentials(email);
      if (!credentials) throw new EmailAuthError(400, 'CODE_INVALID_OR_EXPIRED', '验证码无效、已使用或已过期，请重新申请');
      if (this.store.getAccount(credentials.user_id).status !== 'active') throw new EmailAuthError(403, 'ACCOUNT_DISABLED', '账户已停用，请联系管理员');
      this.store.db.prepare('UPDATE email_credentials SET password_hash=?,password_updated_at=? WHERE user_id=?').run(encoded, completedAt, credentials.user_id);
      this.store.db.prepare('UPDATE email_challenges SET consumed_at=? WHERE email=? AND purpose=? AND consumed_at IS NULL').run(completedAt, email, 'reset_password');
      this.store.db.prepare("DELETE FROM auth_attempts WHERE kind='login-email' AND subject=?").run(email);
      this.store.revokeAccountTokens(credentials.user_id, completedAt);
    });
    return { ok: true };
  }
}
