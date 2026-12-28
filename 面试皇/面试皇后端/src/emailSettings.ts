import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { EmailAuthError, normalizeEmail } from './emailValidation';

export interface EmailSettings {
  enabled: boolean;
  mode: 'development' | 'smtp';
  registrationEnabled: boolean;
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  fromAddress: string;
  fromName: string;
  password: string;
}

export function defaultEmailSettings(development: boolean): EmailSettings {
  return { enabled: development, mode: development ? 'development' : 'smtp', registrationEnabled: true,
    host: '', port: 465, security: 'tls', username: '', fromAddress: '', fromName: '面试皇', password: '' };
}

export function emailSettingsInput(input: Record<string, unknown>, current: EmailSettings, development: boolean): EmailSettings {
  const allowed = ['enabled', 'mode', 'registrationEnabled', 'host', 'port', 'security', 'username', 'fromAddress', 'fromName', 'password', 'clearPassword'];
  if (Object.keys(input).some(name => !allowed.includes(name))) throw new EmailAuthError(400, 'VALIDATION_ERROR', '邮件配置包含未知字段');
  const next = { ...current };
  for (const name of ['enabled', 'registrationEnabled'] as const) {
    if (input[name] !== undefined) {
      if (typeof input[name] !== 'boolean') throw new EmailAuthError(400, 'VALIDATION_ERROR', '邮件开关无效');
      next[name] = input[name];
    }
  }
  for (const name of ['host', 'username', 'fromAddress', 'fromName'] as const) {
    if (input[name] !== undefined) {
      if (typeof input[name] !== 'string' || input[name].length > (name === 'fromName' ? 80 : 254) || /[\r\n\0]/.test(input[name])) {
        throw new EmailAuthError(400, 'VALIDATION_ERROR', '邮件配置文字无效');
      }
      next[name] = input[name].trim();
    }
  }
  if (input.mode !== undefined) {
    if (input.mode !== 'development' && input.mode !== 'smtp') throw new EmailAuthError(400, 'VALIDATION_ERROR', '邮件模式无效');
    next.mode = input.mode;
  }
  if (next.mode === 'development' && !development) throw new EmailAuthError(400, 'VALIDATION_ERROR', '正式环境不允许本地测试邮件模式');
  if (input.security !== undefined) {
    if (input.security !== 'tls' && input.security !== 'starttls') throw new EmailAuthError(400, 'VALIDATION_ERROR', 'SMTP 必须使用 TLS 或 STARTTLS');
    next.security = input.security;
  }
  if (input.port !== undefined) {
    if (!Number.isSafeInteger(input.port) || Number(input.port) < 1 || Number(input.port) > 65535) {
      throw new EmailAuthError(400, 'VALIDATION_ERROR', 'SMTP 端口无效');
    }
    next.port = Number(input.port);
  }
  if (input.clearPassword !== undefined && typeof input.clearPassword !== 'boolean') throw new EmailAuthError(400, 'VALIDATION_ERROR', '清除密码选项无效');
  if (input.password !== undefined) {
    if (typeof input.password !== 'string' || input.password.length > 4096 || /[\r\n\0]/.test(input.password) ||
      /^\*+$/.test(input.password) || input.clearPassword === true) {
      throw new EmailAuthError(400, 'VALIDATION_ERROR', '请填写新 SMTP 密码或明确清除');
    }
    if (input.password) next.password = input.password;
  }
  if (input.clearPassword === true) next.password = '';
  if (next.host && (!/^[a-zA-Z0-9.-]+$/.test(next.host) || next.host.startsWith('.') || next.host.includes('..'))) {
    throw new EmailAuthError(400, 'VALIDATION_ERROR', 'SMTP 主机应只填写主机名');
  }
  if (next.fromAddress) next.fromAddress = normalizeEmail(next.fromAddress);
  return next;
}

function settingsKey(key: Buffer): Buffer {
  return createHmac('sha256', key).update('interview-coach/email-settings/v1').digest();
}
const aad = Buffer.from('email_config:1:v1');

export function loadEmailSettings(db: DatabaseSync, key: Buffer | null, development: boolean): { values: EmailSettings; updatedAt: number } | null {
  const row = db.prepare('SELECT payload,updated_at FROM email_config WHERE id=1').get() as { payload: string; updated_at: number } | undefined;
  if (!row) return null;
  if (!key) throw new Error('邮件配置已保存，但缺少 COACH_PROVIDER_CONFIG_KEY');
  let values: Record<string, unknown>;
  try {
    const [version, nonce, tag, data] = row.payload.split('.');
    if (version !== 'v1') throw new Error('version');
    const decipher = createDecipheriv('aes-256-gcm', settingsKey(key), Buffer.from(nonce, 'base64url'));
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    values = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8'));
  } catch { throw new Error('邮件配置无法解密，请核对数据库和 COACH_PROVIDER_CONFIG_KEY'); }
  return { values: emailSettingsInput(values, defaultEmailSettings(development), development), updatedAt: row.updated_at };
}

export function saveEmailSettings(db: DatabaseSync, key: Buffer, values: EmailSettings, now = Date.now()): number {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', settingsKey(key), nonce);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  const payload = ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
  db.prepare('INSERT INTO email_config(id,payload,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(payload, now);
  return now;
}
