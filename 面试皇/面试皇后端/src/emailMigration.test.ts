import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { migrateDatabase as createSchema10 } from './testFixtures/migrateV10';
import { migrateDatabase } from './migrate';
import { BillingStore } from './store';
import { EmailService } from './emailService';

describe('email schema migration and persistence', () => {
  it('preserves all old asset relationships and open leases, supports email identities, and reopens without changing them', () => {
    const directory = mkdtempSync(join(tmpdir(), 'coach-email-migration-'));
    const filename = join(directory, 'billing.sqlite');
    try {
      const old = new DatabaseSync(filename);
      createSchema10(old);
      old.exec("INSERT INTO users(id,openid,balance_seconds,created_at) VALUES('old-user','wx-original',1770,1000);" +
        "INSERT INTO orders(id,user_id,minutes,amount_fen,status,created_at,paid_at) VALUES('old-order','old-user',30,990,'paid',2000,2100);" +
        "INSERT INTO ledger(id,user_id,seconds,reference,created_at) VALUES('credit','old-user',1800,'order:old-order',2100),('debit','old-user',-30,'lease:old-lease:3000',33000);" +
        "INSERT INTO leases(id,user_id,status,consumed_seconds,last_metered_at,deadline_at) VALUES('old-lease','old-user','active',30,33000,78000);" +
        "INSERT INTO tokens(token_hash,user_id,expires_at) VALUES('existing-hash','old-user',90000);" +
        "INSERT INTO refunds(id,order_id,user_id,seconds,amount_fen,status,reason,created_at,updated_at) VALUES('old-refund','old-order','old-user',1800,990,'failed','old reason',2500,2600);" +
        "INSERT INTO admin_sessions(token_hash,created_at,expires_at) VALUES('old-admin',1000,90000);");
      const original = old.prepare('SELECT * FROM users').all();
      old.close();
      const store = new BillingStore(filename);
      const key = randomBytes(32);
      try {
        expect(store.db.prepare('SELECT id,openid,balance_seconds,created_at FROM users').all()).toEqual(original);
        expect(store.getOrder('old-order')).toMatchObject({ userId: 'old-user', status: 'paid' });
        expect(store.listAdminLedger('old-user', 20).items).toHaveLength(2);
        expect(store.getRefund('old-refund')).toMatchObject({ userId: 'old-user', status: 'failed' });
        expect(store.db.prepare('SELECT token_hash FROM tokens').get()).toEqual({ token_hash: 'existing-hash' });
        expect(store.db.prepare('SELECT token_hash FROM admin_sessions').get()).toEqual({ token_hash: 'old-admin' });
        expect(store.listAdminInterviews('old-user', 20).items[0]).toMatchObject({
          id: 'old-lease', status: 'active', consumedSeconds: 30, createdAt: null, activatedAt: null, endedAt: null, historicalIncomplete: true,
        });
        expect(store.accountUsage('old-user')).toMatchObject({ purchasedSeconds: 1800, usedSeconds: 30, interviewCount: 1 });
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(store.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
        expect(store.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
        expect(store.db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 11 });
        store.db.prepare('INSERT INTO users(id,created_at) VALUES(?,?)').run('email-user', 40000);
        store.db.prepare('INSERT INTO email_credentials VALUES(?,?,?,?,?)').run('email-user', 'mail@example.com', 'fixture-hash', 40000, 40000);
        expect(store.getAccount('email-user')).toMatchObject({ openid: null, email: 'mail@example.com', emailVerified: true });
        const mail = new EmailService(store.db, key, true);
        mail.save({ mode: 'smtp', enabled: true, host: 'smtp.example.com', username: 'mail@example.com',
          fromAddress: 'mail@example.com', password: 'sample stored authorization' });
        mail.close();
      } finally { store.close(); }
      const reopened = new BillingStore(filename);
      try {
        expect(reopened.getAccount('old-user').balanceSeconds).toBe(1770);
        expect(reopened.getAccount('email-user').email).toBe('mail@example.com');
        const mail = new EmailService(reopened.db, key, true);
        expect(mail.status()).toMatchObject({ ready: true, passwordConfigured: true, host: 'smtp.example.com' });
        expect((mail.status() as unknown as Record<string, unknown>).password).toBeUndefined();
        expect(() => new EmailService(reopened.db, randomBytes(32), true)).toThrow('无法解密');
        mail.close();
      } finally { reopened.close(); }
    } finally {
      if (!directory.startsWith(tmpdir())) throw new Error('Cleanup escaped test directory');
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back on broken foreign keys and restores the original schema and foreign-key enforcement', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema10(db);
      db.exec('PRAGMA foreign_keys=OFF');
      db.exec("INSERT INTO orders(id,user_id,minutes,amount_fen,status,created_at) VALUES('orphan','missing',30,990,'pending',1000); PRAGMA foreign_keys=ON;");
      expect(() => migrateDatabase(db)).toThrow('无效外键');
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 });
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      const column = db.prepare('PRAGMA table_info(users)').all().find(item => item.name === 'openid');
      expect(column?.notnull).toBe(1);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='email_credentials'").get()).toBeUndefined();
      expect(db.prepare('SELECT id FROM orders').get()).toEqual({ id: 'orphan' });
    } finally { db.close(); }
  });

  it('keeps uncertain historical counts explicit and never counts failed reservations', () => {
    const db = new DatabaseSync(':memory:');
    try {
      createSchema10(db);
      db.exec("INSERT INTO users(id,openid,balance_seconds,created_at) VALUES('user','wx-user',60,1000);" +
        "INSERT INTO leases(id,user_id,status,consumed_seconds,last_metered_at,deadline_at) VALUES('unknown','user','ended',0,1000,1000);");
      migrateDatabase(db);
      expect(db.prepare('SELECT created_at,activated_at,ended_at FROM leases').get()).toEqual({ created_at: null, activated_at: null, ended_at: null });
    } finally { db.close(); }
    const store = new BillingStore(':memory:');
    try {
      const id = store.issueDevToken('history').account.id;
      store.db.prepare("INSERT INTO leases(id,user_id,status,consumed_seconds,last_metered_at,deadline_at) VALUES('old',?,'ended',0,1000,1000)").run(id);
      expect(store.accountUsage(id)).toMatchObject({ interviewCount: 0, interviewCountComplete: false });
    } finally { store.close(); }
  });

  it('rejects development mail settings in production even when encrypted with the correct key', () => {
    const store = new BillingStore(':memory:');
    const key = randomBytes(32);
    try {
      const mail = new EmailService(store.db, key, true);
      mail.save({ mode: 'development', enabled: true });
      expect(() => new EmailService(store.db, key, false)).toThrow('正式环境不允许');
      mail.close();
    } finally { store.close(); }
  });
});
