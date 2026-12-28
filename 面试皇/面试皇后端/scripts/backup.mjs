import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const sourcePath = process.env.COACH_SERVER_DB;
if (!sourcePath || sourcePath === ':memory:') {
  throw new Error('请先设置持久化数据库路径 COACH_SERVER_DB');
}
const source = resolve(sourcePath);
await stat(source);
const directory = resolve(process.argv[2] ?? join(dirname(source), 'backups'));
await mkdir(directory, { recursive: true });
const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
const target = join(directory, `billing-${timestamp}-${randomUUID().slice(0, 8)}.sqlite`);
const database = new DatabaseSync(source, { readOnly: true });
try {
  await backup(database, target);
  const copy = new DatabaseSync(target, { readOnly: true });
  try {
    const result = copy.prepare('PRAGMA quick_check').get();
    if (!result || Object.values(result)[0] !== 'ok') throw new Error('备份完整性检查未通过');
  } finally {
    copy.close();
  }
  console.log(`数据库备份完成：${target}`);
} catch (error) {
  await rm(target, { force: true });
  throw error;
} finally {
  database.close();
}
