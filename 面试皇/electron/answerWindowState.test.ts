import { describe, expect, it } from 'vitest';
import { emptyAnswerWindowState, reduceAnswerWindowEvent, setAnswerWindowQuestion } from './answerWindowState';

describe('answer window streaming state', () => {
  it('retains every delta that arrives before the window is opened', () => {
    let state = setAnswerWindowQuestion(emptyAnswerWindowState(), 'session-1', '如何处理并发？');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'start' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'delta', text: '先定位' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'delta', text: '共享状态。' });
    expect(state.answer).toBe('先定位共享状态。');
    expect(state.phase).toBe('streaming');

    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'done', text: '先定位共享状态。再选锁或队列。' });
    expect(state.answer).toBe('先定位共享状态。再选锁或队列。');
    expect(state.phase).toBe('done');
  });

  it('ignores late events from a replaced answer or an earlier session', () => {
    let state = setAnswerWindowQuestion(emptyAnswerWindowState(), 'session-1', '问题一');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'old', type: 'start' });
    state = setAnswerWindowQuestion(state, 'session-1', '问题二');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'new', type: 'start' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'old', type: 'delta', text: '过期片段' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'new', type: 'delta', text: '新答案' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'old', type: 'cancelled' });
    expect(state.answer).toBe('新答案');
    expect(state.phase).toBe('streaming');

    state = setAnswerWindowQuestion(state, 'session-2', '问题三');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'new', type: 'done', text: '不应显示' });
    expect(state.answer).toBe('');
    expect(state.question).toBe('问题三');
  });

  it('keeps answer text when generation fails or is cancelled', () => {
    let state = setAnswerWindowQuestion(emptyAnswerWindowState(), 'session-1', '问题');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'start' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'delta', text: '部分回答' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'error', message: '连接断开' });
    expect(state.answer).toBe('部分回答');
    expect(state.error).toBe('连接断开');
    expect(state.phase).toBe('error');
  });

  it('formats a completed standard answer without changing its streamed text', () => {
    let state = setAnswerWindowQuestion(emptyAnswerWindowState(), 'session-1', '如何处理并发？');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'start' }, 'standard');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'delta', text: '核心回答：先定位共享状态。' });
    expect(state.answer).toBe('核心回答：先定位共享状态。');

    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'done', text: '核心回答：先定位共享状态。\n可能追问：如何复现竞争？' });
    expect(state.answer).toContain('核心回答：\n先定位共享状态。');
    expect(state.answer).toContain('简历依据：\n普通作答未读取简历');
    expect(state.answer).toContain('待确认事实：\n模型未列出待确认事实');
    expect(state.answer).toContain('可能追问：\n如何复现竞争？');
    expect(state.phase).toBe('done');
  });

  it('formats resume evidence and leaves vision answers as free text', () => {
    let state = setAnswerWindowQuestion(emptyAnswerWindowState(), 'session-1', '介绍项目');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'resume', type: 'start' }, 'resume');
    state = reduceAnswerWindowEvent(state, {
      sessionId: 'session-1', requestId: 'resume', type: 'done', text: '核心回答：说明项目背景。\n简历依据：据 [项目1]，简历记载了相关职责。',
    });
    expect(state.answer).toContain('简历依据：\n据 [项目1]，简历记载了相关职责。');
    expect(state.answer).not.toContain('普通作答未读取简历');

    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'vision', type: 'start' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'vision', type: 'done', text: '截图中是二叉树题。' });
    expect(state.answer).toBe('截图中是二叉树题。');
  });

  it('keeps partial text frozen after cancellation', () => {
    let state = setAnswerWindowQuestion(emptyAnswerWindowState(), 'session-1', '问题');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'start' }, 'resume');
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'delta', text: '核心回答：部分回答' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'cancelled' });
    const cancelled = state;
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'delta', text: '迟到片段' });
    state = reduceAnswerWindowEvent(state, { sessionId: 'session-1', requestId: 'request-1', type: 'done', text: '不应显示' });
    expect(state).toBe(cancelled);
    expect(state.answer).toBe('核心回答：部分回答');
    expect(state.phase).toBe('cancelled');
  });
});
