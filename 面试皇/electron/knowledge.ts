import { dialog } from 'electron';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import type { KnowledgeInput, KnowledgeItem } from '../shared/knowledge';
import { database } from './storage';

export const KNOWLEDGE_TITLE_MAX = 160;
export const KNOWLEDGE_BODY_MAX = 20_000;
export const KNOWLEDGE_MAX_ITEMS = 200;
export const KNOWLEDGE_IMPORT_FILE_MAX_BYTES = 4 * 1024 * 1024;
export const KNOWLEDGE_CONTEXT_MAX_CHARS = 1_800;

type KnowledgeRow = {
  id: string;
  title: string;
  body: string;
  kind: KnowledgeItem['kind'];
  updated_at: number;
};

function ensureKnowledgeInput(input: KnowledgeInput): { id?: string; title: string; body: string; kind: KnowledgeItem['kind'] } {
  if (!input || (input.kind !== 'document' && input.kind !== 'experience')) {
    throw new Error('资料类型无效');
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trim() : '';
  if (!title) throw new Error('资料标题不能为空');
  if ([...title].length > KNOWLEDGE_TITLE_MAX) throw new Error(`资料标题不能超过 ${KNOWLEDGE_TITLE_MAX} 个字符`);
  if (!body) throw new Error('资料内容不能为空');
  if ([...body].length > KNOWLEDGE_BODY_MAX) throw new Error(`资料内容不能超过 ${KNOWLEDGE_BODY_MAX} 个字符`);
  if (input.id !== undefined && !/^[0-9a-f-]{36}$/i.test(input.id)) throw new Error('资料标识无效');
  return { id: input.id, title, body, kind: input.kind };
}

/** Creates the table only after the current account profile has been selected. */
export function ensureKnowledgeSchema(): void {
  const db = database();
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('document', 'experience')),
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_updated ON knowledge(updated_at DESC);
  `);
}

function fromRow(row: KnowledgeRow): KnowledgeItem {
  return { id: row.id, title: row.title, body: row.body, kind: row.kind, updatedAt: row.updated_at };
}

export function listKnowledge(): KnowledgeItem[] {
  ensureKnowledgeSchema();
  return (database().prepare('SELECT id, title, body, kind, updated_at FROM knowledge ORDER BY updated_at DESC, id DESC').all() as KnowledgeRow[])
    .map(fromRow);
}

export function saveKnowledge(input: KnowledgeInput): KnowledgeItem {
  const value = ensureKnowledgeInput(input);
  ensureKnowledgeSchema();
  const db = database();
  const id = value.id ?? randomUUID();
  if (!value.id) {
    const count = (db.prepare('SELECT COUNT(*) AS count FROM knowledge').get() as { count: number }).count;
    if (count >= KNOWLEDGE_MAX_ITEMS) throw new Error(`资料数量已达到上限（${KNOWLEDGE_MAX_ITEMS} 条）`);
  }
  const updatedAt = Date.now();
  db.prepare(`INSERT INTO knowledge(id, title, body, kind, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body, kind=excluded.kind, updated_at=excluded.updated_at`)
    .run(id, value.title, value.body, value.kind, updatedAt);
  return { id, title: value.title, body: value.body, kind: value.kind, updatedAt };
}

export function deleteKnowledge(id: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('资料标识无效');
  ensureKnowledgeSchema();
  database().prepare('DELETE FROM knowledge WHERE id = ?').run(id);
}

function importedTitle(file: string): string {
  const title = basename(file, extname(file)).trim() || '未命名资料';
  return [...title].slice(0, KNOWLEDGE_TITLE_MAX).join('');
}

async function readKnowledgeFile(file: string): Promise<string> {
  const info = await stat(file);
  if (!info.isFile()) throw new Error('不是文件');
  if (info.size > KNOWLEDGE_IMPORT_FILE_MAX_BYTES) throw new Error(`文件不能超过 ${KNOWLEDGE_IMPORT_FILE_MAX_BYTES / 1024 / 1024} MB`);
  const extension = extname(file).toLowerCase();
  if (extension === '.pdf') {
    const parsed = await pdfParse(await readFile(file));
    return parsed.text;
  }
  if (extension === '.txt' || extension === '.md' || extension === '.markdown') return await readFile(file, 'utf8');
  throw new Error('仅支持 TXT、MD 或 PDF 文件');
}

export async function importKnowledge(): Promise<{ added: number; errors: string[] }> {
  const result = await dialog.showOpenDialog({
    title: '导入个人资料',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '资料文件', extensions: ['txt', 'md', 'markdown', 'pdf'] }],
  });
  if (result.canceled || result.filePaths.length === 0) return { added: 0, errors: [] };
  const errors: string[] = [];
  let added = 0;
  const currentCount = listKnowledge().length;
  for (const file of result.filePaths) {
    const displayName = basename(file);
    if (currentCount + added >= KNOWLEDGE_MAX_ITEMS) {
      errors.push(`${displayName}：资料数量已达到上限（${KNOWLEDGE_MAX_ITEMS} 条）`);
      continue;
    }
    try {
      const body = (await readKnowledgeFile(file)).replace(/\r\n?/g, '\n').trim();
      if (!body) throw new Error('没有可导入的文字内容');
      if ([...body].length > KNOWLEDGE_BODY_MAX) throw new Error(`文字内容不能超过 ${KNOWLEDGE_BODY_MAX} 个字符`);
      saveKnowledge({ title: importedTitle(file), body, kind: 'document' });
      added++;
    } catch (error) {
      errors.push(`${displayName}：${error instanceof Error ? error.message : '读取失败'}`);
    }
  }
  return { added, errors };
}

function searchTokens(value: string): string[] {
  // Match phrases instead of individual Chinese characters such as 的 / 和.
  const tokens = new Set<string>();
  for (const word of value.toLowerCase().match(/[a-z0-9][a-z0-9_+#.-]*|[\u3400-\u9fff]{2,}/g) ?? []) {
    if (/^[a-z0-9]/.test(word)) {
      if (word.length >= 2) tokens.add(word);
    } else {
      if (word.length <= 16) tokens.add(word);
      for (let i = 0; i < word.length - 1 && tokens.size < 120; i++) {
        const pair = word.slice(i, i + 2);
        if (!['请问','解释','什么','一下','如何','怎么','你的','这个','一个','是否','哪些','我们','请你'].includes(pair)) tokens.add(pair);
      }
    }
    if (tokens.size >= 120) break;
  }
  return Array.from(tokens);
}

function truncate(value: string, max: number): string {
  return [...value].slice(0, max).join('');
}

function snippet(item: KnowledgeItem, tokens: string[]): string {
  const body = item.body.replace(/\s+/g, ' ').trim();
  const lower = body.toLocaleLowerCase();
  const index = tokens.map((token) => lower.indexOf(token)).filter((position) => position >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, index - 160);
  const text = body.slice(start, start + 430);
  return `${start > 0 ? '…' : ''}${text}${start + text.length < body.length ? '…' : ''}`;
}

/** Returns a bounded, source-labelled context. Empty query or no match returns an empty string. */
export function knowledgeContext(query: string): string {
  if (typeof query !== 'string' || !query.trim()) return '';
  const normalizedQuery = query.toLocaleLowerCase().trim();
  const tokens = searchTokens(normalizedQuery);
  if (!tokens.length) return '';
  const ranked = listKnowledge().map((item) => {
    const title = item.title.toLocaleLowerCase();
    const body = item.body.toLocaleLowerCase();
    let score = normalizedQuery.length > 1 && body.includes(normalizedQuery) ? 10 : 0;
    if (title.includes(normalizedQuery)) score += 12;
    for (const token of tokens) {
      if (title.includes(token)) score += 5;
      if (body.includes(token)) score += 1;
    }
    return { item, score };
  }).filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt);
  if (!ranked.length) return '';

  const chunks: string[] = [];
  let length = 0;
  for (const { item } of ranked.slice(0, 8)) {
    const source = `【来源：${item.title}（${item.kind === 'experience' ? '经历' : '文档'}）】\n`;
    const available = KNOWLEDGE_CONTEXT_MAX_CHARS - length - (chunks.length ? 2 : 0);
    if (available <= source.length + 12) break;
    const chunk = source + truncate(snippet(item, tokens), available - source.length);
    chunks.push(chunk);
    length += chunk.length + (chunks.length > 1 ? 2 : 0);
    if (length >= KNOWLEDGE_CONTEXT_MAX_CHARS) break;
  }
  return chunks.join('\n\n').slice(0, KNOWLEDGE_CONTEXT_MAX_CHARS);
}
