import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BillingStore } from './store';
import { loadProviderSettings, providerEncryptionKey, saveProviderSettings } from './providerSettings';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.length = 0;
});

describe('managed provider settings', () => {
  it('encrypts credentials in the database and restores them with the same server key', () => {
    const directory = mkdtempSync(join(tmpdir(), 'coach-providers-'));
    directories.push(directory);
    const path = join(directory, 'billing.sqlite');
    const key = providerEncryptionKey(randomBytes(32).toString('base64url'))!;
    const values = { llmBaseUrl: 'https://model.example.com/v1', llmModel: 'test-chat', visionModel: '',
      llmKey: 'test-llm-secret', xfyunAppId: 'test-app', xfyunAccessKeyId: 'test-access',
      xfyunAccessKeySecret: 'test-asr-secret' };
    const first = new BillingStore(path);
    try { saveProviderSettings(first.db, key, values); }
    finally { first.close(); }
    const second = new BillingStore(path);
    try {
      expect(loadProviderSettings(second.db, key)?.values).toEqual(values);
      expect(() => loadProviderSettings(second.db, null)).toThrow('缺少 COACH_PROVIDER_CONFIG_KEY');
      expect(() => loadProviderSettings(second.db, randomBytes(32))).toThrow('无法解密');
    } finally { second.close(); }
  });

  it('rejects malformed server encryption keys', () => {
    expect(() => providerEncryptionKey('short')).toThrow('32 字节');
    expect(providerEncryptionKey('')).toBeNull();
  });
});
