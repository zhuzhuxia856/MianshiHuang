import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userData = '';
const { showOpenDialog } = vi.hoisted(() => ({showOpenDialog: vi.fn()}));
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: {},
  dialog: { showOpenDialog },
}));

import { closeDatabase } from './storage';
import { KNOWLEDGE_BODY_MAX, KNOWLEDGE_MAX_ITEMS, knowledgeContext, listKnowledge, saveKnowledge, deleteKnowledge } from './knowledge';

describe.runIf(process.env.ELECTRON_RUN_AS_NODE === '1')('local knowledge storage', () => {
  beforeEach(() => { userData = mkdtempSync(join(tmpdir(), 'interview-coach-knowledge-')); });
  afterEach(() => { closeDatabase(); rmSync(userData, { recursive: true, force: true }); });

  it('keeps documents and experiences in the current profile and supports editing', () => {
    const saved = saveKnowledge({ title: '订单项目', body: '负责库存扣减和订单幂等。', kind: 'experience' });
    expect(listKnowledge()).toEqual([saved]);
    const edited = saveKnowledge({ id: saved.id, title: '订单项目（更新）', body: '负责库存扣减、订单幂等和监控。', kind: 'experience' });
    expect(listKnowledge()[0]).toEqual(edited);
    expect(knowledgeContext('幂等')).toContain('订单项目（更新）');
    expect(knowledgeContext('没有这个词')).toBe('');
    expect(knowledgeContext('请解释如何设计幂等接口')).toContain('订单项目');
    expect(knowledgeContext('沟通和协作有什么难点')).toBe('');
    deleteKnowledge(saved.id);
    expect(listKnowledge()).toEqual([]);
  });

  it('bounds body length and item count', () => {
    expect(() => saveKnowledge({ title: '太长', body: 'x'.repeat(KNOWLEDGE_BODY_MAX + 1), kind: 'document' })).toThrow();
    for (let index = 0; index < KNOWLEDGE_MAX_ITEMS; index++) {
      saveKnowledge({ title: `资料${index}`, body: `内容${index}`, kind: 'document' });
    }
    expect(() => saveKnowledge({ title: '超出', body: '内容', kind: 'document' })).toThrow();
  });

  it('returns a bounded source-labelled context', () => {
    saveKnowledge({ title: 'TypeScript 项目', body: 'TypeScript 用于服务层和 IPC 类型约束。'.repeat(20), kind: 'document' });
    const context = knowledgeContext('TypeScript');
    expect(context).toContain('【来源：TypeScript 项目（文档）】');
    expect([...context].length).toBeLessThanOrEqual(1800);
  });
});
