import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userData = '';
let secure = true;
const key = randomBytes(32);
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: {
    isEncryptionAvailable: () => secure,
    encryptString: (value: string) => {
      const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce);
      const data = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), data]);
    },
    decryptString: (value: Buffer) => {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  },
}));
import {
  appendRecordingChunk, bindLocalDataToAccount, closeDatabase, configureAccountStorage, createSession,
  database, getAccountToken, getApiKey, getResume, getSession, getSettings, importLegacyProfile, legacyProfileInfo,
  listSessions, lockAccountStorage, recordingPath, saveResume, setAccountToken, setApiKey, updateSettings,
} from './storage';
import { profileDirectory, profileLocked, runInProfileScope } from './profileScope';
const accountA = '11111111-1111-4111-8111-111111111111';
const accountB = '22222222-2222-4222-8222-222222222222';
const service = 'http://127.0.0.1:8792';
const profile = { skills: ['TypeScript'], projects: [], experience: [] };

describe.runIf(process.env.ELECTRON_RUN_AS_NODE === '1')('isolated account storage on Electron SQLite', () => {
  beforeEach(() => { userData = mkdtempSync(join(tmpdir(), 'coach-account-storage-')); secure = true; configureAccountStorage(null); });
  afterEach(() => {
    configureAccountStorage(null); closeDatabase();
    if (!userData.startsWith(tmpdir())) throw new Error('Cleanup escaped test directory');
    rmSync(userData, { recursive: true, force: true });
  });

  it('isolates A/B resumes, settings, secrets, session IDs and recording paths, then restores A', async () => {
    configureAccountStorage(service);
    expect(profileLocked()).toBe(true);
    expect(() => getResume()).toThrow('请先登录');
    await bindLocalDataToAccount(accountA);
    saveResume('a.pdf', 'Private resume A', profile);
    setApiKey('llm', 'private-model-key-A'); updateSettings({ position: 'A developer' });
    const session = createSession({ title: 'A session', position: '', jobRequirements: '', mode: 'practice' });
    await appendRecordingChunk({ sessionId: session.id, role: 'self', bytesBase64: Buffer.from('A recording').toString('base64') });
    const pathA = recordingPath(session.id, 'self');
    lockAccountStorage();
    expect(() => getSession(session.id)).toThrow();
    expect(getSettings().position).toBe('');
    await bindLocalDataToAccount(accountB);
    expect(getResume()).toBeNull(); expect(getSession(session.id)).toBeNull(); expect(listSessions()).toEqual([]);
    expect(getApiKey('llm')).toBeNull(); expect(getSettings().position).toBe('');
    expect(recordingPath(session.id, 'self')).not.toBe(pathA);
    expect(existsSync(recordingPath(session.id, 'self'))).toBe(false);
    saveResume('b.pdf', 'Private resume B', profile);
    await bindLocalDataToAccount(accountA);
    expect(getResume()?.text).toBe('Private resume A');
    expect(getApiKey('llm')).toBe('private-model-key-A');
    expect(getSettings().position).toBe('A developer');
    expect(getSession(session.id)?.title).toBe('A session');
    expect(readFileSync(pathA).toString()).toBe('A recording');
  });

  it('isolates both the token vault and personal profile by backend origin and survives reopen', async () => {
    configureAccountStorage(service); setAccountToken('token-for-service-A');
    await bindLocalDataToAccount(accountA); saveResume('a.pdf', 'A server data', profile);
    const firstPath = profileDirectory();
    configureAccountStorage('https://other.example.com');
    expect(getAccountToken()).toBeNull();
    await bindLocalDataToAccount(accountA);
    expect(getResume()).toBeNull(); expect(profileDirectory()).not.toBe(firstPath);
    setAccountToken('token-for-service-B');
    configureAccountStorage(service);
    expect(getAccountToken()).toBe('token-for-service-A');
    await bindLocalDataToAccount(accountA); expect(getResume()?.text).toBe('A server data');
    closeDatabase();
    expect(getAccountToken()).toBe('token-for-service-A');
    secure = false;
    expect(() => setAccountToken('new-secret')).toThrow('安全存储');
    expect(getAccountToken()).toBe('token-for-service-A');
  });

  it('rejects stale async writes from A after B becomes active', async () => {
    configureAccountStorage(service); await bindLocalDataToAccount(accountA);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const work = runInProfileScope(async () => { await wait; saveResume('late-a.pdf', 'must not enter B', profile); });
    const rejected = expect(work).rejects.toThrow('账号已切换');
    await bindLocalDataToAccount(accountB);
    release(); await rejected;
    expect(getResume()).toBeNull();
    await bindLocalDataToAccount(accountA); expect(getResume()).toBeNull();
  });

  it('requires confirmation by the original account, imports a consistent snapshot, and preserves the original files', async () => {
    saveResume('legacy.pdf', 'Original private resume', profile); setApiKey('llm', 'original-api-key');
    database().prepare("INSERT INTO settings(key,value) VALUES('boundAccountId',?)").run(accountA);
    const session = createSession({ title: 'Original interview', position: '', jobRequirements: '', mode: 'practice' });
    await appendRecordingChunk({ sessionId: session.id, role: 'self', bytesBase64: Buffer.from('legacy audio').toString('base64') });
    const originalRecording = recordingPath(session.id, 'self');
    closeDatabase();
    configureAccountStorage(service); await bindLocalDataToAccount(accountB);
    expect(legacyProfileInfo()).toMatchObject({ available: false, canImport: false });
    await expect(importLegacyProfile()).rejects.toThrow();
    await bindLocalDataToAccount(accountA);
    expect(getResume()).toBeNull(); expect(legacyProfileInfo().canImport).toBe(true);
    await importLegacyProfile();
    expect(getResume()?.text).toBe('Original private resume');
    expect(getApiKey('llm')).toBe('original-api-key');
    expect(getSession(session.id)?.title).toBe('Original interview');
    expect(readFileSync(recordingPath(session.id, 'self')).toString()).toBe('legacy audio');
    expect(readFileSync(originalRecording).toString()).toBe('legacy audio');
    expect(legacyProfileInfo().canImport).toBe(false);
    await expect(importLegacyProfile()).rejects.toThrow();
    const original = new Database(join(userData, 'coach.sqlite'), { readonly: true });
    try { expect((original.prepare('SELECT text FROM resume').get() as { text: string }).text).toBe('Original private resume'); }
    finally { original.close(); }
  });

  it('never auto-assigns unbound legacy content and refuses to overwrite existing account data', async () => {
    saveResume('legacy.pdf', 'Unbound old local data', profile); closeDatabase();
    configureAccountStorage(service); await bindLocalDataToAccount(accountA);
    expect(getResume()).toBeNull(); expect(legacyProfileInfo().canImport).toBe(true);
    saveResume('new.pdf', 'Current A data', profile);
    expect(legacyProfileInfo().canImport).toBe(false);
    await expect(importLegacyProfile()).rejects.toThrow('无法直接覆盖');
    expect(getResume()?.text).toBe('Current A data');
  });

  it('preserves the legacy source after an interrupted backup and permits a safe retry', async () => {
    saveResume('legacy.pdf', 'Recoverable old resume', profile); closeDatabase();
    configureAccountStorage(service); await bindLocalDataToAccount(accountA);
    const backup = vi.spyOn(Database.prototype, 'backup').mockRejectedValueOnce(new Error('Injected disk failure'));
    try { await expect(importLegacyProfile()).rejects.toThrow('Injected disk failure'); }
    finally { backup.mockRestore(); }
    expect(getResume()).toBeNull(); expect(legacyProfileInfo().canImport).toBe(true);
    await importLegacyProfile();
    expect(getResume()?.text).toBe('Recoverable old resume');
    expect(existsSync(join(userData, 'coach.sqlite'))).toBe(true);
    await bindLocalDataToAccount(accountB);
    expect(getResume()).toBeNull(); expect(legacyProfileInfo().canImport).toBe(false);
  });
});
