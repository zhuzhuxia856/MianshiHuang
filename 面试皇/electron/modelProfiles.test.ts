import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userData = '';
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: {},
}));

import { closeDatabase, database, getSettings, updateSettings } from './storage';
import { applyModelProfile, deleteModelProfile, listModelProfiles, MODEL_PROFILES_MAX, saveModelProfile } from './modelProfiles';

describe.runIf(process.env.ELECTRON_RUN_AS_NODE === '1')('local model profiles', () => {
  beforeEach(() => { userData = mkdtempSync(join(tmpdir(), 'interview-coach-model-profiles-')); });
  afterEach(() => { closeDatabase(); rmSync(userData, { recursive: true, force: true }); });

  it('saves a snapshot without returning the encrypted key and applies only model fields', () => {
    updateSettings({ position: '后端工程师', llmBaseUrl: 'https://one.example/v1', llmModel: 'model-one', visionModel: 'vision-one' });
    database().prepare("INSERT INTO secrets(kind, ciphertext) VALUES ('llm', ?)").run(Buffer.from('encrypted-one'));
    const saved = saveModelProfile('工作模型');
    expect(saved).toMatchObject({ name: '工作模型', llmBaseUrl: 'https://one.example/v1', llmModel: 'model-one', visionModel: 'vision-one', hasKey: true });
    expect(Object.keys(saved)).not.toContain('key');

    updateSettings({ position: '产品经理', llmBaseUrl: 'https://two.example/v1', llmModel: 'model-two', visionModel: '' });
    database().prepare("UPDATE secrets SET ciphertext=? WHERE kind='llm'").run(Buffer.from('encrypted-two'));
    const state = applyModelProfile(saved.id);
    expect(state.settings).toMatchObject({ position: '产品经理', llmBaseUrl: 'https://one.example/v1', llmModel: 'model-one', visionModel: 'vision-one' });
    expect((database().prepare("SELECT ciphertext FROM secrets WHERE kind='llm'").get() as { ciphertext: Buffer }).ciphertext.toString()).toBe('encrypted-one');
  });

  it('lists and deletes profiles and enforces the ten-profile limit', () => {
    for (let index = 0; index < MODEL_PROFILES_MAX; index++) saveModelProfile(`模型 ${index}`);
    expect(listModelProfiles()).toHaveLength(MODEL_PROFILES_MAX);
    expect(() => saveModelProfile('超出上限')).toThrow();
    const first = listModelProfiles()[0];
    deleteModelProfile(first.id);
    expect(listModelProfiles()).toHaveLength(MODEL_PROFILES_MAX - 1);
  });

  it('rejects invalid names and unknown profile ids', () => {
    expect(() => saveModelProfile('   ')).toThrow();
    expect(() => saveModelProfile('x'.repeat(81))).toThrow();
    expect(() => applyModelProfile('00000000-0000-4000-8000-000000000000')).toThrow('模型配置不存在');
    expect(() => deleteModelProfile('bad')).toThrow();
    expect(getSettings().llmModel).toBe('gpt-4o-mini');
  });
});
