import { describe, expect, it } from 'vitest';
import type { QuestionUtterance } from './questionTrigger';
import { selectRecentQuestion } from './questionTrigger';

function utterance(id: string, role: QuestionUtterance['role'], content: string, startMs?: number, endMs?: number): QuestionUtterance {
  return { id, role, content, startMs, endMs };
}

describe('recent question selection', () => {
  it('selects the latest interviewer question from the recent history', () => {
    const history = [utterance('old', 'interviewer', '为什么使用 Redis？')];
    expect(selectRecentQuestion(history, 0)).toBeNull();
    for (let index = 0; index < 12; index++) history.push(utterance(`self-${index}`, 'self', '我想一下'));
    expect(selectRecentQuestion(history)).toBeNull();

    history.push(utterance('q1', 'interviewer', '请介绍一下你的项目经验。'));
    history.push(utterance('filler', 'interviewer', '嗯，好的。'));
    history.push(utterance('q2', 'interviewer', 'MySQL 和 Redis 的区别？'));
    expect(selectRecentQuestion(history)).toEqual({ utteranceId: 'q2', question: 'MySQL 和 Redis 的区别？' });
  });

  it('combines a question with context and a later continuation within the same turn', () => {
    const history = [
      utterance('context', 'interviewer', '你刚才提到缓存', 1000, 2200),
      utterance('question', 'interviewer', '为什么使用 Redis？', 2500, 3900),
      utterance('detail', 'interviewer', '重点说一下过期和一致性', 5300, 7000),
    ];
    expect(selectRecentQuestion(history)).toEqual({
      utteranceId: 'detail', question: '你刚才提到缓存 为什么使用 Redis？ 重点说一下过期和一致性',
    });
  });

  it('keeps a continuation after a short pause, but separates a later question', () => {
    const history = [
      utterance('first', 'interviewer', '请介绍你处理线上故障的流程', 0, 3000),
      utterance('detail', 'interviewer', '重点谈定位和回滚', 9500, 12000),
      utterance('later', 'interviewer', '为什么使用消息队列？', 23000, 26000),
    ];
    expect(selectRecentQuestion(history.slice(0, 2))).toEqual({
      utteranceId: 'detail', question: '请介绍你处理线上故障的流程 重点谈定位和回滚',
    });
    expect(selectRecentQuestion(history)).toEqual({ utteranceId: 'later', question: '为什么使用消息队列？' });
  });

  it('separates nearby independent questions even when ASR omits punctuation', () => {
    const history = [
      utterance('first', 'interviewer', '请介绍 Redis 缓存', 0, 2000),
      utterance('second', 'interviewer', '为什么使用 MySQL', 3200, 5000),
    ];
    expect(selectRecentQuestion(history)).toEqual({ utteranceId: 'second', question: '为什么使用 MySQL' });
  });

  it('keeps a question split mid-sentence when the following fragment is not a new prompt', () => {
    const history = [
      utterance('first', 'interviewer', '你为什么', 0, 1000),
      utterance('second', 'interviewer', '选择 Redis？', 1200, 2500),
    ];
    expect(selectRecentQuestion(history)).toEqual({ utteranceId: 'second', question: '你为什么 选择 Redis？' });
  });

  it('deduplicates repeated finals and a realtime combined final', () => {
    const first = utterance('first', 'interviewer', '请介绍你处理线上故障的流程', 0, 3000);
    const repeat = utterance('repeat', 'interviewer', '请介绍你处理线上故障的流程。', 0, 3000);
    const tail = utterance('tail', 'interviewer', '重点谈定位和回滚', 3000, 6000);
    const combined = utterance('combined', 'interviewer', `${first.content} ${tail.content}`, 0, 6000);
    expect(selectRecentQuestion([first, repeat, tail])).toEqual({
      utteranceId: 'tail', question: '请介绍你处理线上故障的流程。 重点谈定位和回滚',
    });
    expect(selectRecentQuestion([first, tail, combined])).toEqual({
      utteranceId: 'combined', question: combined.content,
    });
  });

  it('keeps preceding context when a final question is repeated with different punctuation', () => {
    const history = [
      utterance('context', 'interviewer', '在你刚才提到的缓存项目中', 0, 1000),
      utterance('question', 'interviewer', '请介绍缓存方案。', 1200, 2400),
      utterance('repeat', 'interviewer', '请介绍缓存方案？', 2500, 3400),
      utterance('detail', 'interviewer', '重点谈取舍', 3600, 4600),
    ];
    expect(selectRecentQuestion(history)).toEqual({
      utteranceId: 'detail', question: '在你刚才提到的缓存项目中 请介绍缓存方案。 重点谈取舍',
    });
  });

  it('keeps the selected question when long surrounding context exceeds the limit', () => {
    const question = '为什么使用 Redis？';
    const longContext = utterance('context', 'interviewer', `项目背景${'甲'.repeat(1200)}`, 0, 2000);
    const asked = utterance('question', 'interviewer', question, 2200, 3500);
    const longDetail = utterance('detail', 'interviewer', `背景补充${'乙'.repeat(1200)}`, 3700, 4800);
    for (const history of [[longContext, asked], [asked, longDetail], [longContext, asked, longDetail]]) {
      const result = selectRecentQuestion(history);
      expect(Array.from(result?.question ?? '')).toHaveLength(1000);
      expect(result?.question).toContain(question);
    }

    const repeated = utterance('repeat', 'interviewer', '为什么使用 Redis。', 3550, 3650);
    const withRepeat = selectRecentQuestion([longContext, asked, repeated, longDetail]);
    expect(Array.from(withRepeat?.question ?? '')).toHaveLength(1000);
    expect(withRepeat?.question).toContain(question);
  });

  it('does not include the candidate voice or unrelated older questions', () => {
    const history = [
      utterance('old', 'interviewer', '请介绍一下项目。', 0, 1000),
      utterance('self', 'self', '我负责后端', 1000, 3000),
      utterance('new', 'interviewer', '你如何处理缓存穿透？', 4000, 6000),
      utterance('filler', 'interviewer', '嗯，好的。', 6200, 7000),
    ];
    expect(selectRecentQuestion(history)).toEqual({ utteranceId: 'new', question: '你如何处理缓存穿透？' });
  });

  it('excludes filler and statements and caps text at 1000 characters', () => {
    expect(selectRecentQuestion([utterance('filler', 'interviewer', '我想想。')])).toBeNull();
    expect(selectRecentQuestion([utterance('filler', 'interviewer', '嗯，对。')])).toBeNull();
    expect(selectRecentQuestion([utterance('statement', 'interviewer', '这个流程很复杂。')])).toBeNull();
    expect(selectRecentQuestion([utterance('self', 'self', '为什么呢？')])).toBeNull();

    const result = selectRecentQuestion([utterance('long', 'interviewer', `请介绍一下${'你'.repeat(1200)}`)]);
    expect(Array.from(result?.question ?? '')).toHaveLength(1000);
    expect(result?.question).toMatch(/^请介绍一下/);
  });
});
