import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { app } from 'electron';

const scope = new AsyncLocalStorage<number>();
let origin: string | null = null;
let accountId: string | null = null;
let epoch = 0;

export function configureProfileScope(serviceOrigin: string | null): void {
  origin = serviceOrigin;
  accountId = null;
  epoch++;
}
export function profileOrigin(): string | null { return origin; }
export function profileAccountId(): string | null { return accountId; }
export function profileEpoch(): number { return epoch; }
export function profileLocked(): boolean { return origin !== null && accountId === null; }

export function assertProfileScope(): void {
  const expected = scope.getStore();
  if (expected !== undefined && expected !== epoch) throw new Error('账号已切换，本次操作已取消');
}

export function runInProfileScope<T>(work: () => T): T { return scope.run(epoch, work); }

export function profileDirectoryFor(id: string): string {
  if (!origin || !/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new Error('账户身份无效');
  const namespace = createHash('sha256').update(origin + '\0' + id).digest('hex');
  return join(app.getPath('userData'), 'profiles', namespace);
}

export function selectProfileAccount(id: string | null): void {
  if (id !== null) profileDirectoryFor(id);
  if (accountId !== id) { accountId = id; epoch++; }
}

export function profileDirectory(): string {
  assertProfileScope();
  if (!origin) return app.getPath('userData');
  if (!accountId) throw new Error('请先登录后访问个人资料');
  return profileDirectoryFor(accountId);
}
