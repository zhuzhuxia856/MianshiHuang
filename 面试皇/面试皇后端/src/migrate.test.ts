import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it } from 'vitest';
import { migrateDatabase } from './testFixtures/migrateV10';
import { migrateDatabase as migrateCurrentDatabase } from './migrate';
import { BillingStore } from './store';

const migrationCleanupPaths: string[] = [];
afterAll(async () => {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  for (const directory of migrationCleanupPaths) {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

it('upgrades an existing version 2 database without losing users or balances', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coach-migrate-'));
  const filename = join(directory, 'billing.sqlite');
  try {
    const previous = new DatabaseSync(filename);
    previous.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, openid TEXT NOT NULL UNIQUE,
      balance_seconds INTEGER NOT NULL DEFAULT 0 CHECK(balance_seconds >= 0), created_at INTEGER NOT NULL);
      INSERT INTO users(id, openid, balance_seconds, created_at) VALUES ('user-1', 'openid-1', 120, 1000);
      PRAGMA user_version = 2;`);
    previous.close();

    const store = new BillingStore(filename);
    try {
      expect(store.getAccount('user-1').balanceSeconds).toBe(120);
      expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(11);
      expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_config'").get()).toBeTruthy();
      expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'refunds'").get()).toBeTruthy();
      expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payment_audit_findings'").get()).toBeTruthy();
      expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asr_finalizations'").get()).toBeTruthy();
    } finally {
      store.close();
    }
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it('adds disabled benefit tables to an existing version 11 database without changing balances or orders', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coach-migrate-benefits-'));
  migrationCleanupPaths.push(directory);
  const filename = join(directory, 'billing.sqlite');
  try {
    const previous = new DatabaseSync(filename);
    try {
      migrateDatabase(previous);
      migrateCurrentDatabase(previous);
      previous.exec(`INSERT INTO users(id, openid, balance_seconds, created_at) VALUES ('user-benefits', 'openid-benefits', 123, 1000);
      INSERT INTO orders(id, user_id, minutes, amount_fen, status, created_at, paid_at, source)
      VALUES ('order-benefits', 'user-benefits', 1, 100, 'paid', 1100, 1200, 'purchase');
      PRAGMA user_version=11;`);
      previous.exec('DROP TABLE benefits_config; DROP TABLE benefit_codes; DROP TABLE invite_codes; DROP TABLE benefit_invites; DROP TABLE benefit_admin_audit;');
    } finally { previous.close(); }

    const store = new BillingStore(filename);
    try {
      expect(store.getAccount('user-benefits').balanceSeconds).toBe(123);
      expect(store.getOrder('order-benefits')).toMatchObject({ id: 'order-benefits', status: 'paid', minutes: 1 });
      expect(store.getBenefitConfig()).toEqual({ enabled: false, announcement: '', inviteEnabled: false,
        inviteRewardSeconds: 0, giftLimitSecondsPerUser: 0 });
      expect(store.benefitStatus('user-benefits')).toMatchObject({ enabled: false, inviteCode: '', giftedSeconds: 0 });
      expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(11);
    } finally {
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
      store.close();
    }
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
  }
});

it('adds ASR finalization storage to version 4 without changing paid balances', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coach-migrate-'));
  const filename = join(directory, 'billing.sqlite');
  try {
    const previous = new DatabaseSync(filename);
    migrateDatabase(previous);
    previous.exec(`INSERT INTO users(id, openid, balance_seconds, created_at)
      VALUES ('user-1', 'openid-1', 1800, 1000);
      DROP TABLE asr_finalizations;
      PRAGMA user_version = 4;`);
    previous.close();

    const store = new BillingStore(filename);
    try {
      expect(store.getAccount('user-1').balanceSeconds).toBe(1800);
      expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(11);
      expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asr_finalizations'").get()).toBeTruthy();
    } finally { store.close(); }
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it('adds recoverable payment codes to version 5 without changing orders or balances', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coach-migrate-'));
  const filename = join(directory, 'billing.sqlite');
  try {
    const previous = new DatabaseSync(filename);
    migrateDatabase(previous);
    previous.exec(`INSERT INTO users(id, openid, balance_seconds, created_at)
      VALUES ('user-1', 'openid-1', 1800, 1000);
      INSERT INTO orders(id, user_id, minutes, amount_fen, status, created_at)
      VALUES ('order-1', 'user-1', 30, 990, 'paid', 2000);
      ALTER TABLE orders DROP COLUMN code_url;
      PRAGMA user_version = 5;`);
    previous.close();

    const store = new BillingStore(filename);
    let pendingOrderId = '';
    try {
      expect(store.getAccount('user-1').balanceSeconds).toBe(1800);
      expect(store.getOrder('order-1')?.status).toBe('paid');
      expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(11);
      expect(store.db.prepare('PRAGMA table_info(orders)').all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'code_url' })]),
      );
      const pending = store.createOrder('user-1', 30, 990, 3_000);
      pendingOrderId = pending.id;
      store.setOrderCodeUrl(pending.id, 'weixin://pay/after-restart');
    } finally { store.close(); }
    const reopened = new BillingStore(filename);
    try {
      expect(reopened.resumablePaymentCode('user-1', pendingOrderId, 4_000)).toBe('weixin://pay/after-restart');
    } finally { reopened.close(); }
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it('preserves existing refunds when upgrading version 6 to operator audit fields', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coach-migrate-'));
  const filename = join(directory, 'billing.sqlite');
  try {
    const previous = new DatabaseSync(filename);
    migrateDatabase(previous);
    previous.exec(`INSERT INTO users(id, openid, balance_seconds, created_at) VALUES ('user-1', 'openid-1', 0, 1000);
      INSERT INTO orders(id, user_id, minutes, amount_fen, status, created_at)
      VALUES ('order-1', 'user-1', 30, 990, 'refunded', 2000);
      INSERT INTO refunds(id, order_id, user_id, seconds, amount_fen, status, reason, created_at, updated_at)
      VALUES ('refund-1', 'order-1', 'user-1', 1800, 990, 'success', '用户申请退款', 3000, 4000);
      ALTER TABLE refunds DROP COLUMN requested_by;
      PRAGMA user_version = 6;`);
    previous.close();

    const store = new BillingStore(filename);
    try {
      expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(11);
      expect(store.getRefund('refund-1')).toMatchObject({ reason: '用户申请退款', requestedBy: null });
      expect(store.listAdminOrders('user-1', 20).items[0]).toMatchObject({
        refundStatus: 'success', refundReason: '用户申请退款', refundRequestedBy: null,
      });
    } finally { store.close(); }
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it('adds deployment bindings to version 7 without changing account balances', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coach-migrate-'));
  const filename = join(directory, 'billing.sqlite');
  try {
    const previous = new DatabaseSync(filename);
    migrateDatabase(previous);
    previous.exec(`INSERT INTO users(id, openid, balance_seconds, created_at)
      VALUES ('user-1', 'openid-1', 1800, 1000);
      DROP TABLE deployment_identity;
      PRAGMA user_version = 7;`);
    previous.close();

    const store = new BillingStore(filename);
    try {
      expect(store.getAccount('user-1').balanceSeconds).toBe(1800);
      expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(11);
      store.bindDeploymentIdentity('wx-open-app', 'wx-pay-app', 'merchant-1');
      expect(store.db.prepare('SELECT value FROM deployment_identity WHERE name = ?')
        .get('WECHAT_MCH_ID')).toEqual({ value: 'merchant-1' });
    } finally { store.close(); }
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('Test cleanup path escaped temp directory');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
