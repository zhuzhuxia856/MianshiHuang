import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface SavedProviderSettings {
  llmBaseUrl: string;
  llmModel: string;
  visionModel: string;
  llmKey: string;
  xfyunAppId: string;
  xfyunAccessKeyId: string;
  xfyunAccessKeySecret: string;
}

export function providerEncryptionKey(encoded: string | undefined): Buffer | null {
  if (!encoded) return null;
  const key = Buffer.from(encoded, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== encoded) {
    throw new Error('COACH_PROVIDER_CONFIG_KEY 必须是 32 字节的 base64url 密钥');
  }
  return key;
}

export function loadProviderSettings(db: DatabaseSync, key: Buffer | null):
  { values: SavedProviderSettings; updatedAt: number } | null {
  const row = db.prepare('SELECT payload, updated_at FROM provider_config WHERE id = 1')
    .get() as { payload: string; updated_at: number } | undefined;
  if (!row) return null;
  if (!key) throw new Error('已保存服务配置，但缺少 COACH_PROVIDER_CONFIG_KEY');
  try {
    const [nonce, tag, encrypted] = row.payload.split('.').map((part) => Buffer.from(part, 'base64url'));
    if (nonce.length !== 12 || tag.length !== 16 || !encrypted.length) throw new Error('invalid payload');
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    const values = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')) as SavedProviderSettings;
    for (const name of ['llmBaseUrl', 'llmModel', 'visionModel', 'llmKey', 'xfyunAppId', 'xfyunAccessKeyId', 'xfyunAccessKeySecret'] as const) {
      if (typeof values[name] !== 'string') throw new Error('invalid settings');
    }
    return { values, updatedAt: row.updated_at };
  } catch {
    throw new Error('服务配置无法解密，请核对 COACH_PROVIDER_CONFIG_KEY 与数据库是否匹配');
  }
}

export function saveProviderSettings(db: DatabaseSync, key: Buffer, values: SavedProviderSettings): number {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  const payload = [nonce, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
  const updatedAt = Date.now();
  db.prepare('INSERT INTO provider_config(id, payload, updated_at) VALUES (1, ?, ?) '
    + 'ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at')
    .run(payload, updatedAt);
  return updatedAt;
}

