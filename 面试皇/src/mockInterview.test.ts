import { describe, expect, it } from 'vitest';
import type { MockRun } from '../shared/mock';
import { clearMockDraft, currentMockTurn, formatMockScore, getMockDraft, isWeakMockScore, mockProgress, retryConfigForQuestions, setMockDraft, weakMockQuestions } from './mockInterview';

const run = (overrides: Partial<MockRun> = {}): MockRun => ({
  id: 'run-1',
  config: { position: '后端工程师', company: '', requirements: '', difficulty: 'standard', style: 'formal', useResume: false, useKnowledge: false, count: 3, questions: [] },
  startedAt: 1,
  endedAt: null,
  turns: [
    { question: '第一题', followUp: false, answer: '答复', skipped: false, score: 62, feedback: '补充证据', reference: '', source: 'local' },
    { question: '追问', followUp: true, answer: '继续', skipped: false, score: 81, feedback: '可以', reference: '', source: 'model' },
    { question: '第二题', followUp: false, answer: null, skipped: false, score: null, feedback: '', reference: '', source: 'model' },
  ],
  summary: '',
  ...overrides,
});

describe('mock interview helpers', () => {
  it('finds the current unanswered turn and progress', () => {
    const value = currentMockTurn(run());
    expect(value?.index).toBe(2);
    expect(value?.turn.question).toBe('第二题');
    expect(mockProgress(run())).toEqual({ answered: 2, total: 4, current: 3 });
  });

  it('keeps missing scores out of weak-question retry', () => {
    expect(isWeakMockScore(null)).toBe(false);
    expect(weakMockQuestions(run())).toEqual(['第一题']);
    expect(weakMockQuestions(run({ turns: [{ ...run().turns[0], score: null }] }))).toEqual([]);
  });

  it('builds a bounded retry configuration', () => {
    const config = retryConfigForQuestions(run(), ['第一题', '第二题', '第三题', '第四题']);
    expect(config.questions).toEqual(['第一题', '第二题', '第三题']);
    expect(config.count).toBe(3);
  });

  it('formats scores without inventing a fallback', () => {
    expect(formatMockScore(null)).toBe('未评分');
    expect(formatMockScore(68.6)).toBe('69 分');
  });

  it('keeps a per-workspace draft in memory and isolates epochs', () => {
    clearMockDraft(41);
    setMockDraft(41, { config: run().config, selectedSetId: 'set-1', selectedQuestions: ['第一题'], answer: '未提交', activeRunId: 'run-1' });
    expect(getMockDraft(41)?.answer).toBe('未提交');
    expect(getMockDraft(42)).toBeNull();
    clearMockDraft(41);
    expect(getMockDraft(41)).toBeNull();
  });
});
