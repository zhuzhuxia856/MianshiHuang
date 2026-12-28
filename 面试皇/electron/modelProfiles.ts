import { randomUUID } from 'node:crypto';
import type { ModelProfile, ModelProfileState } from '../shared/modelProfiles';
import { database, getKeyStatus, getSettings } from './storage';

export const MODEL_PROFILES_MAX = 10;
export const MODEL_PROFILE_NAME_MAX = 80;

type ModelProfileRow = {
  id: string;
  name: string;
  llm_base_url: string;
  llm_model: string;
  vision_model: string;
  llm_ciphertext: Buffer | null;
  updated_at: number;
};

function validId(id: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('模型配置标识无效');
}

function profileName(name: string): string {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value) throw new Error('模型配置名称不能为空');
  if ([...value].length > MODEL_PROFILE_NAME_MAX) throw new Error(`模型配置名称不能超过 ${MODEL_PROFILE_NAME_MAX} 个字符`);
  return value;
}

/** The ciphertext is copied as-is from secrets and is never decrypted here. */
export function ensureModelProfilesSchema(): void {
  database().exec(`
    CREATE TABLE IF NOT EXISTS model_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      llm_base_url TEXT NOT NULL,
      llm_model TEXT NOT NULL,
      vision_model TEXT NOT NULL,
      llm_ciphertext BLOB,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_model_profiles_updated ON model_profiles(updated_at DESC);
  `);
}

function fromRow(row: ModelProfileRow): ModelProfile {
  return {
    id: row.id,
    name: row.name,
    llmBaseUrl: row.llm_base_url,
    llmModel: row.llm_model,
    visionModel: row.vision_model,
    hasKey: Boolean(row.llm_ciphertext && row.llm_ciphertext.length > 0),
  };
}

export function listModelProfiles(): ModelProfile[] {
  ensureModelProfilesSchema();
  return (database().prepare('SELECT id, name, llm_base_url, llm_model, vision_model, llm_ciphertext, updated_at FROM model_profiles ORDER BY updated_at DESC, id DESC').all() as ModelProfileRow[])
    .map(fromRow);
}

export function saveModelProfile(name: string): ModelProfile {
  const normalizedName = profileName(name);
  ensureModelProfilesSchema();
  const db = database();
  const now = Date.now();
  const id = randomUUID();
  const snapshot = getSettings();
  const secret = db.prepare("SELECT ciphertext FROM secrets WHERE kind='llm'").get() as { ciphertext: Buffer } | undefined;
  const save = db.transaction(() => {
    const count = (db.prepare('SELECT COUNT(*) AS count FROM model_profiles').get() as { count: number }).count;
    if (count >= MODEL_PROFILES_MAX) throw new Error(`模型配置最多保存 ${MODEL_PROFILES_MAX} 套`);
    db.prepare(`INSERT INTO model_profiles(id, name, llm_base_url, llm_model, vision_model, llm_ciphertext, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, normalizedName, snapshot.llmBaseUrl, snapshot.llmModel, snapshot.visionModel,
        secret?.ciphertext ? Buffer.from(secret.ciphertext) : null, now);
  });
  save();
  return { id, name: normalizedName, llmBaseUrl: snapshot.llmBaseUrl, llmModel: snapshot.llmModel,
    visionModel: snapshot.visionModel, hasKey: Boolean(secret?.ciphertext && secret.ciphertext.length > 0) };
}

export function applyModelProfile(id: string): ModelProfileState {
  validId(id);
  ensureModelProfilesSchema();
  const db = database();
  const row = db.prepare('SELECT id, name, llm_base_url, llm_model, vision_model, llm_ciphertext, updated_at FROM model_profiles WHERE id=?').get(id) as ModelProfileRow | undefined;
  if (!row) throw new Error('模型配置不存在');
  const current = getSettings();
  const settings = { ...current, llmBaseUrl: row.llm_base_url, llmModel: row.llm_model, visionModel: row.vision_model };
  const apply = db.transaction(() => {
    db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('app', JSON.stringify(settings));
    if (row.llm_ciphertext && row.llm_ciphertext.length > 0) {
      db.prepare("INSERT INTO secrets(kind, ciphertext) VALUES ('llm', ?) ON CONFLICT(kind) DO UPDATE SET ciphertext=excluded.ciphertext")
        .run(Buffer.from(row.llm_ciphertext));
    } else {
      db.prepare("DELETE FROM secrets WHERE kind='llm'").run();
    }
  });
  apply();
  return { settings, keyStatus: getKeyStatus() };
}

export function deleteModelProfile(id: string): void {
  validId(id);
  ensureModelProfilesSchema();
  database().prepare('DELETE FROM model_profiles WHERE id=?').run(id);
}
