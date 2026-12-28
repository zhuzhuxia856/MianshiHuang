import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userData = '';
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: {},
}));

import { closeDatabase, createSession, database, getSession, listSessions } from './storage';

describe.runIf(process.env.ELECTRON_RUN_AS_NODE === '1')('session job requirements storage', () => {
  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'interview-coach-storage-'));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(userData, { recursive: true, force: true });
  });

  it('migrates existing sessions and preserves job requirements across reopen', () => {
    const legacyId = '11111111-1111-4111-8111-111111111111';
    const legacy = new Database(join(userData, 'coach.sqlite'));
    legacy.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        position TEXT NOT NULL,
        mode TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        report_json TEXT
      );
      INSERT INTO sessions(id, title, position, mode, started_at)
      VALUES ('${legacyId}', 'Old session', 'Developer', 'practice', 100);
    `);
    legacy.close();

    expect(getSession(legacyId)?.jobRequirements).toBe('');
    expect(database().prepare('PRAGMA table_info(sessions)').all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'job_requirements' })]),
    );

    const created = createSession({
      title: 'New session',
      position: 'Backend developer',
      mode: 'practice',
      jobRequirements: 'TypeScript, PostgreSQL, distributed systems',
    });
    expect(created.jobRequirements).toBe('TypeScript, PostgreSQL, distributed systems');
    expect(listSessions().map((session) => session.jobRequirements)).toContain(created.jobRequirements);

    closeDatabase();
    expect(getSession(created.id)?.jobRequirements).toBe(created.jobRequirements);
    expect(getSession(legacyId)?.jobRequirements).toBe('');
  });
});
