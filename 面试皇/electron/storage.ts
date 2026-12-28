import { app, safeStorage } from 'electron';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { appendFile, mkdir, unlink } from 'node:fs/promises';
import { cpSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { assertProfileScope, configureProfileScope, profileAccountId, profileDirectory, profileDirectoryFor, profileEpoch, profileLocked, profileOrigin, selectProfileAccount } from './profileScope';
import type {
  ApiKeyKind,
  AudioRole,
  SavedAnswer,
  Card,
  KeyStatus,
  Question,
  QuestionSet,
  Report,
  Resume,
  Session,
  Settings,
  Utterance,
} from '../shared/contracts';

const defaults: Settings = {
  llmProviderMode: 'platform',
  vocabulary: [],
  reasoningEffort: 'default',
  xfyunAppId: '',
  xfyunAccessKeyId: '',
  asrBaseUrl: 'https://api.openai.com/v1',
  asrModel: 'whisper-1',
  realtimeAsrUrl: '',
  realtimeAsrModel: '',
  localAsrGateway: false,
  llmBaseUrl: 'https://api.openai.com/v1',
  llmModel: 'gpt-4o-mini',
  visionModel: '',
  position: '',
  language: 'zh',
  silenceSeconds: 5,
  triggerPhrases: '',
  programmingLanguage: '',
  answerFormat: 'direct',
  customPrompt: '',
  answerWindowDisplay: 'auto',
  answerWindowAutoOpen: false,
  captureSystemAudio: true,
  microphoneDeviceId: '',
  interviewerDeviceId: '',
  contentProtection: true,
};

interface SessionRow {
  id: string;
  title: string;
  position: string;
  job_requirements: string;
  mode: Session['mode'];
  started_at: number;
  ended_at: number | null;
  report_json: string | null;
  active_ms: number | null;
}

interface UtteranceRow {
  id: string;
  session_id: string;
  role: Utterance['role'];
  content: string;
  start_ms: number;
  end_ms: number;
  created_at: number;
}

interface ResumeRow {
  id: string;
  filename: string;
  text: string;
  profile_json: string;
  imported_at: number;
}

interface QuestionSetRow {
  id: string;
  position: string;
  questions_json: string;
  created_at: number;
}

interface CardRow {
  id: string;
  title: string;
  body: string;
  updated_at: number;
}

let connection: Database.Database | null = null;
let authConnection: Database.Database | null = null;
const recordingWrites = new Map<string, Promise<void>>();
const deletingSessions = new Set<string>();

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function recordingPath(sessionId: string, role: AudioRole, part = 0): string {
  if (!Number.isSafeInteger(part) || part < 0) throw new Error('录音段无效');
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !['interviewer', 'self'].includes(role)) {
    throw new Error('无效的录音标识');
  }
  return join(profileDirectory(), 'recordings', `${sessionId}-${role}${part ? '-' + part : ''}.webm`);
}

function recordingParts(id: string): Record<AudioRole, number[]> {
  const parts: Record<AudioRole, number[]> = { self: [], interviewer: [] };
  for (const role of ['self', 'interviewer'] as const) {
    if (existsSync(recordingPath(id, role))) parts[role].push(0);
  }
  const rows = database().prepare('SELECT role, part FROM recording_parts WHERE session_id=? ORDER BY part').all(id) as {role: AudioRole; part:number}[];
  for (const row of rows) if (existsSync(recordingPath(id, row.role, row.part))) parts[row.role].push(row.part);
  return parts;
}

export function saveAnswer(sessionId: string, item: SavedAnswer): void {
  database().prepare('INSERT INTO saved_answers (id, session_id, question, mode, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(item.id, sessionId, item.question, item.mode, item.text, item.createdAt);
}

export function database(): Database.Database {
  assertProfileScope();
  const directory = profileDirectory();
  if (connection) return connection;
  mkdirSync(directory, { recursive: true });
  const db = new Database(join(directory, 'coach.sqlite'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS secrets (kind TEXT PRIMARY KEY, ciphertext BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      position TEXT NOT NULL,
      job_requirements TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      report_json TEXT
    );
    CREATE TABLE IF NOT EXISTS utterances (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_utterances_session ON utterances(session_id, start_ms);
    CREATE TABLE IF NOT EXISTS resume (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      text TEXT NOT NULL,
      profile_json TEXT NOT NULL DEFAULT '{}',
      imported_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS question_sets (
      id TEXT PRIMARY KEY,
      position TEXT NOT NULL,
      questions_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_question_sets_position ON question_sets(position, created_at DESC);
    CREATE TABLE IF NOT EXISTS cards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const resumeColumns = db.prepare('PRAGMA table_info(resume)').all() as { name: string }[];
  if (!resumeColumns.some((column) => column.name === 'profile_json')) {
    db.exec("ALTER TABLE resume ADD COLUMN profile_json TEXT NOT NULL DEFAULT '{}'");
  }
  const sessionColumns = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  if (!sessionColumns.some((column) => column.name === 'job_requirements')) {
    db.exec("ALTER TABLE sessions ADD COLUMN job_requirements TEXT NOT NULL DEFAULT ''");
  }
  if (!sessionColumns.some(column => column.name === 'active_ms')) db.exec('ALTER TABLE sessions ADD COLUMN active_ms INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS recording_parts (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL, part INTEGER NOT NULL, PRIMARY KEY(session_id, role, part)
    );
    CREATE TABLE IF NOT EXISTS saved_answers (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      question TEXT NOT NULL, mode TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_saved_answers_session ON saved_answers(session_id, created_at);
    CREATE TABLE IF NOT EXISTS mock_runs (
      id TEXT PRIMARY KEY, data TEXT NOT NULL, started_at INTEGER NOT NULL
    );
  `);
  connection = db;
  return db;
}

export function closeDatabase(): void {
  connection?.close();
  connection = null;
  authConnection?.close();
  authConnection = null;
}

export function getSettings(): Settings {
  if (profileLocked()) return { ...defaults };
  const row = database().prepare('SELECT value FROM settings WHERE key = ?').get('app') as { value: string } | undefined;
  if (!row) return { ...defaults };
  const value = parseJson<unknown>(row.value, {});
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...defaults, ...value as Partial<Settings> }
    : { ...defaults };
}

export function updateSettings(partial: Partial<Settings>): Settings {
  const settings = { ...getSettings(), ...partial };
  database().prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('app', JSON.stringify(settings));
  return settings;
}

export function setApiKey(kind: ApiKeyKind, value: string): KeyStatus {
  if (!value.trim()) {
    database().prepare('DELETE FROM secrets WHERE kind = ?').run(kind);
    return getKeyStatus();
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows 安全存储暂不可用，API 密钥未保存');
  }
  const encrypted = safeStorage.encryptString(value.trim());
  database().prepare('INSERT INTO secrets(kind, ciphertext) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET ciphertext = excluded.ciphertext')
    .run(kind, encrypted);
  return getKeyStatus();
}

export function getApiKey(kind: ApiKeyKind): string | null {
  const row = database().prepare('SELECT ciphertext FROM secrets WHERE kind = ?').get(kind) as { ciphertext: Buffer } | undefined;
  if (!row) return null;
  try {
    return safeStorage.decryptString(row.ciphertext);
  } catch {
    throw new Error('保存的 API 密钥无法解密，请重新设置');
  }
}

export function setAccountToken(value: string | null): void {
  const origin = profileOrigin();
  if (!origin) throw new Error('账户服务尚未配置');
  if (!value) {
    authDatabase().prepare('DELETE FROM tokens WHERE origin=?').run(origin);
    return;
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 安全存储暂不可用，无法保存登录状态');
  authDatabase().prepare('INSERT INTO tokens(origin,ciphertext) VALUES(?,?) ON CONFLICT(origin) DO UPDATE SET ciphertext=excluded.ciphertext')
    .run(origin, safeStorage.encryptString(value));
}

export function getAccountToken(): string | null {
  if (!profileOrigin()) return null;
  const row = authDatabase().prepare('SELECT ciphertext FROM tokens WHERE origin=?').get(profileOrigin()) as { ciphertext: Buffer } | undefined;
  if (!row) return null;
  try { return safeStorage.decryptString(row.ciphertext); }
  catch { setAccountToken(null); return null; }
}

function authDatabase(): Database.Database {
  if (authConnection) return authConnection;
  mkdirSync(app.getPath('userData'), { recursive: true });
  authConnection = new Database(join(app.getPath('userData'), 'account-auth.sqlite'));
  authConnection.pragma('journal_mode = WAL');
  authConnection.exec('CREATE TABLE IF NOT EXISTS tokens(origin TEXT PRIMARY KEY,ciphertext BLOB NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS legacy_claim(id INTEGER PRIMARY KEY CHECK(id=1),origin TEXT NOT NULL,account_id TEXT NOT NULL);');
  return authConnection;
}

export function configureAccountStorage(origin: string | null): void {
  closeDatabase();
  configureProfileScope(origin);
}

export async function bindLocalDataToAccount(accountId: string, stillCurrent: () => boolean = () => true): Promise<void> {
  if (profileAccountId() === accountId) return;
  await Promise.allSettled([...recordingWrites.values()]);
  if (!stillCurrent()) throw new Error('登录请求已取消');
  closeDatabase();
  selectProfileAccount(accountId);
  database();
}

export function lockAccountStorage(): void {
  closeDatabase();
  selectProfileAccount(null);
}

export function legacyProfileInfo(): { available: boolean; canImport: boolean; message: string } {
  if (!profileOrigin() || !profileAccountId()) return { available: false, canImport: false, message: '' };
  const file = join(app.getPath('userData'), 'coach.sqlite');
  if (!existsSync(file)) return { available: false, canImport: false, message: '' };
  const claim = authDatabase().prepare('SELECT origin,account_id FROM legacy_claim WHERE id=1').get() as { origin: string; account_id: string } | undefined;
  if (claim && (claim.origin !== profileOrigin() || claim.account_id !== profileAccountId())) return { available: false, canImport: false, message: '' };
  const legacy = new Database(file, { readonly: true });
  try {
    const hasSettings = Boolean(legacy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get());
    const owner = hasSettings ? legacy.prepare("SELECT value FROM settings WHERE key='boundAccountId'").get() as { value: string } | undefined : undefined;
    const oldOrigin = hasSettings ? legacy.prepare("SELECT value FROM settings WHERE key='boundBackendOrigin'").get() as { value: string } | undefined : undefined;
    if ((owner && owner.value !== profileAccountId()) || (oldOrigin && oldOrigin.value !== profileOrigin())) {
      return { available: false, canImport: false, message: '旧本地资料已保留，仅原账户可认领' };
    }
    if (database().prepare("SELECT 1 FROM settings WHERE key='legacyImported'").get()) return { available: false, canImport: false, message: '旧本地资料已导入，原文件仍保留' };
    const occupied = ['sessions', 'resume', 'cards', 'question_sets', 'secrets', 'settings', 'mock_runs', 'knowledge', 'model_profiles'].some(table =>
      Boolean(database().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) &&
      Boolean(database().prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()));
    return { available: true, canImport: !occupied, message: occupied ? '旧资料已保留；当前账户已有资料或设置，无法直接覆盖导入' :
      '检测到旧版保存在本机的资料。确认属于你后，可以导入当前账户；不会上传到服务器。' };
  } finally { legacy.close(); }
}

export async function importLegacyProfile(): Promise<void> {
  const info = legacyProfileInfo();
  if (!info.canImport) throw new Error(info.message || '没有可导入的旧资料');
  const accountId = profileAccountId()!;
  const origin = profileOrigin()!;
  const epoch = profileEpoch();
  const target = profileDirectoryFor(accountId);
  const staging = target + '.import-' + randomUUID();
  const beforeImport = target + '.before-import-' + randomUUID();
  authDatabase().prepare('INSERT INTO legacy_claim(id,origin,account_id) VALUES(1,?,?) ON CONFLICT(id) DO NOTHING').run(origin, accountId);
  mkdirSync(staging, { recursive: true });
  const original = new Database(join(app.getPath('userData'), 'coach.sqlite'), { readonly: true });
  try { await original.backup(join(staging, 'coach.sqlite')); }
  finally { original.close(); }
  if (epoch !== profileEpoch()) throw new Error('账号已切换，旧资料仍保留，请重新导入');
  const copied = new Database(join(staging, 'coach.sqlite'));
  try {
    if (copied.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('旧资料备份未通过完整性检查');
    copied.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS secrets(kind TEXT PRIMARY KEY,ciphertext BLOB NOT NULL);');
    copied.prepare("DELETE FROM secrets WHERE kind='accountToken'").run();
    for (const [key, value] of [['legacyImported', '1'], ['boundAccountId', accountId], ['boundBackendOrigin', origin]]) {
      copied.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    }
  } finally { copied.close(); }
  const recordings = join(app.getPath('userData'), 'recordings');
  if (existsSync(recordings)) cpSync(recordings, join(staging, 'recordings'), { recursive: true, dereference: false });
  await Promise.allSettled([...recordingWrites.values()]);
  if (epoch !== profileEpoch()) throw new Error('账号已切换，旧资料仍保留，请重新导入');
  closeDatabase();
  renameSync(target, beforeImport);
  try { renameSync(staging, target); }
  catch (error) { renameSync(beforeImport, target); throw error; }
  database();
}

export function getKeyStatus(): KeyStatus {
  if (profileLocked()) return { xfyunSecret: false, asr: false, realtimeAsr: false, llm: false };
  const rows = database().prepare('SELECT kind FROM secrets').all() as { kind: string }[];
  return {
    xfyunSecret: rows.some((row) => row.kind === 'xfyunSecret'),
    asr: rows.some((row) => row.kind === 'asr'),
    realtimeAsr: rows.some((row) => row.kind === 'realtimeAsr'),
    llm: rows.some((row) => row.kind === 'llm'),
  };
}

function utteranceFromRow(row: UtteranceRow): Utterance {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    startMs: row.start_ms,
    endMs: row.end_ms,
    createdAt: row.created_at,
  };
}

function sessionFromRow(row: SessionRow): Session {
  const parts = recordingParts(row.id);
  const utterances = database().prepare('SELECT * FROM utterances WHERE session_id = ? ORDER BY start_ms, created_at')
    .all(row.id) as UtteranceRow[];
  return {
    id: row.id,
    title: row.title,
    position: row.position,
    jobRequirements: row.job_requirements,
    mode: row.mode,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    utterances: utterances.map(utteranceFromRow),
    report: parseJson<Report | null>(row.report_json, null),
    activeMs: row.active_ms ?? undefined, recordingParts: parts,
    recordings: { interviewer: !!parts.interviewer.length, self: !!parts.self.length },
    answers: database().prepare('SELECT id, question, mode, text, created_at AS createdAt FROM saved_answers WHERE session_id=? ORDER BY created_at').all(row.id) as SavedAnswer[],
  };
}

export function getSession(id: string): Session | null {
  const row = database().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  return row ? sessionFromRow(row) : null;
}

export function listSessions(): Session[] {
  const rows = database().prepare('SELECT * FROM sessions ORDER BY started_at DESC').all() as SessionRow[];
  return rows.map(sessionFromRow);
}

export function createSession(input: Pick<Session, 'title' | 'position' | 'mode' | 'jobRequirements'>): Session {
  const id = randomUUID();
  database().prepare('INSERT INTO sessions(id, title, position, job_requirements, mode, started_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, input.title, input.position, input.jobRequirements ?? '', input.mode, Date.now());
  return getSession(id)!;
}

export function finishSession(id: string, activeMs?: number): Session {
  database().prepare('UPDATE sessions SET ended_at = ?, active_ms = COALESCE(?, active_ms) WHERE id = ? AND ended_at IS NULL')
    .run(Date.now(), activeMs ?? null, id);
  const session = getSession(id);
  if (!session) throw new Error('会话不存在');
  return session;
}

export async function deleteSession(id: string): Promise<void> {
  const db = database();
  const paths = (['interviewer', 'self'] as const).map(role => recordingPath(id, role));
  const extra = db.prepare('SELECT role, part FROM recording_parts WHERE session_id=?').all(id) as {role: AudioRole; part:number}[];
  for (const {role, part} of extra) paths.push(recordingPath(id, role, part));
  deletingSessions.add(id);
  try {
    for (const file of paths) {
      await recordingWrites.get(file)?.catch(() => {});
      assertProfileScope();
      if (existsSync(file)) await unlink(file);
    }
    assertProfileScope();
    db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  } finally {
    deletingSessions.delete(id);
  }
}

export async function appendRecordingChunk(input: { sessionId: string; role: AudioRole; bytesBase64: string; part?: number }): Promise<void> {
  if (deletingSessions.has(input.sessionId)) throw new Error('会话正在删除');
  if (!database().prepare('SELECT 1 FROM sessions WHERE id=? AND ended_at IS NULL').get(input.sessionId)) throw new Error('会话不存在或已结束');
  const bytes = Buffer.from(input.bytesBase64, 'base64');
  if (!bytes.length || bytes.length > 1024 * 1024) throw new Error('录音分片大小无效');
  const file = recordingPath(input.sessionId, input.role, input.part);
  if (input.part) database().prepare('INSERT OR IGNORE INTO recording_parts(session_id,role,part) VALUES(?,?,?)')
    .run(input.sessionId, input.role, input.part);
  const previous = recordingWrites.get(file) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    assertProfileScope();
    await mkdir(dirname(file), { recursive: true });
    assertProfileScope();
    if (existsSync(file) && statSync(file).size + bytes.length > 512 * 1024 * 1024) {
      throw new Error('录音已达到 512 MB 上限');
    }
    await appendFile(file, bytes);
  });
  recordingWrites.set(file, next);
  try {
    await next;
  } finally {
    if (recordingWrites.get(file) === next) recordingWrites.delete(file);
  }
}

export function appendUtterance(input: Pick<Utterance, 'sessionId' | 'role' | 'content' | 'startMs' | 'endMs'>): Utterance {
  const session = getSession(input.sessionId);
  if (!session) throw new Error('会话不存在');
  const item: Utterance = { ...input, id: randomUUID(), createdAt: Date.now() };
  database().transaction(() => {
    database().prepare('INSERT INTO utterances(id, session_id, role, content, start_ms, end_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(item.id, item.sessionId, item.role, item.content, item.startMs, item.endMs, item.createdAt);
    database().prepare('UPDATE sessions SET report_json = NULL WHERE id = ?').run(item.sessionId);
  })();
  return item;
}

export function updateUtterance(input: Pick<Utterance, 'id' | 'content'>): Utterance {
  const row = database().prepare('SELECT * FROM utterances WHERE id = ?').get(input.id) as UtteranceRow | undefined;
  if (!row) throw new Error('转写记录不存在');
  database().transaction(() => {
    database().prepare('UPDATE utterances SET content = ? WHERE id = ?').run(input.content, input.id);
    database().prepare('UPDATE sessions SET report_json = NULL WHERE id = ?').run(row.session_id);
  })();
  return { ...utteranceFromRow(row), content: input.content };
}

export function deleteUtterance(id: string): void {
  const row = database().prepare('SELECT session_id FROM utterances WHERE id = ?').get(id) as { session_id: string } | undefined;
  if (!row) return;
  database().transaction(() => {
    database().prepare('DELETE FROM utterances WHERE id = ?').run(id);
    database().prepare('UPDATE sessions SET report_json = NULL WHERE id = ?').run(row.session_id);
  })();
}

export function saveReport(sessionId: string, report: Report): void {
  const result = database().prepare('UPDATE sessions SET report_json = ? WHERE id = ?').run(JSON.stringify(report), sessionId);
  if (!result.changes) throw new Error('会话不存在');
}

export function getResume(): Resume | null {
  const row = database().prepare('SELECT * FROM resume ORDER BY imported_at DESC LIMIT 1').get() as ResumeRow | undefined;
  const profile = parseJson<Partial<Resume['profile']>>(row?.profile_json, {});
  return row ? {
    id: row.id,
    filename: row.filename,
    text: row.text,
    profile: {
      skills: Array.isArray(profile.skills) ? profile.skills.filter((item): item is string => typeof item === 'string') : [],
      projects: Array.isArray(profile.projects) ? profile.projects.filter((item): item is string => typeof item === 'string') : [],
      experience: Array.isArray(profile.experience) ? profile.experience.filter((item): item is string => typeof item === 'string') : [],
    },
    importedAt: row.imported_at,
  } : null;
}

export function saveResume(filename: string, text: string, profile: Resume['profile']): Resume {
  const item: Resume = { id: randomUUID(), filename, text, profile, importedAt: Date.now() };
  database().transaction(() => {
    database().prepare('DELETE FROM resume').run();
    database().prepare('INSERT INTO resume(id, filename, text, profile_json, imported_at) VALUES (?, ?, ?, ?, ?)')
      .run(item.id, item.filename, item.text, JSON.stringify(item.profile), item.importedAt);
  })();
  return item;
}

export function listQuestionSets(): QuestionSet[] {
  const rows = database().prepare('SELECT * FROM question_sets ORDER BY created_at DESC').all() as QuestionSetRow[];
  return rows.map((row) => ({
    id: row.id,
    position: row.position,
    questions: parseJson<Question[]>(row.questions_json, []),
    createdAt: row.created_at,
  }));
}

export function saveQuestionSet(position: string, questions: Question[]): QuestionSet {
  const item: QuestionSet = { id: randomUUID(), position, questions, createdAt: Date.now() };
  database().prepare('INSERT INTO question_sets(id, position, questions_json, created_at) VALUES (?, ?, ?, ?)')
    .run(item.id, item.position, JSON.stringify(item.questions), item.createdAt);
  return item;
}

export function deleteQuestionSet(id: string): void {
  database().prepare('DELETE FROM question_sets WHERE id = ?').run(id);
}

export function listCards(): Card[] {
  const rows = database().prepare('SELECT * FROM cards ORDER BY updated_at DESC').all() as CardRow[];
  return rows.map((row) => ({ id: row.id, title: row.title, body: row.body, updatedAt: row.updated_at }));
}

export function saveCard(input: Pick<Card, 'title' | 'body'> & { id?: string }): Card {
  const item: Card = { id: input.id ?? randomUUID(), title: input.title, body: input.body, updatedAt: Date.now() };
  database().prepare('INSERT INTO cards(id, title, body, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, body = excluded.body, updated_at = excluded.updated_at')
    .run(item.id, item.title, item.body, item.updatedAt);
  return item;
}

export function deleteCard(id: string): void {
  database().prepare('DELETE FROM cards WHERE id = ?').run(id);
}
