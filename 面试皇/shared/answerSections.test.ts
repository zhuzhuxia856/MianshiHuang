import { describe, expect, it } from 'vitest';
import { formatFinalAnswerSections, parseAnswerSections } from './answerSections';

describe('answer section parsing', () => {
  it('separates a complete resume answer into four labeled sections', () => {
    const sections = parseAnswerSections(
      '核心回答：先确认库存，再用事务扣减。\n简历依据：据 [项目2]，简历记载了库存模块。\n待确认：请确认实际并发控制方案。\n可能追问：超卖怎么处理？',
      'resume', true,
    );
    expect(sections.map(({ key, content, isPlaceholder }) => ({ key, content, isPlaceholder }))).toEqual([
      { key: 'core', content: '先确认库存，再用事务扣减。', isPlaceholder: false },
      { key: 'resumeEvidence', content: '据 [项目2]，简历记载了库存模块。', isPlaceholder: false },
      { key: 'needsConfirmation', content: '请确认实际并发控制方案。', isPlaceholder: false },
      { key: 'followUps', content: '超卖怎么处理？', isPlaceholder: false },
    ]);
    expect(sections.map(({ label }) => label)).toEqual(['核心回答', '简历依据', '待确认事实', '可能追问']);
  });

  it('does not leak a heading split across streaming deltas into the prior section', () => {
    const first = '核心回答：先说明方案。\n简历依';
    const partial = parseAnswerSections(first, 'resume', false);
    expect(partial[0].content).toBe('先说明方案。');
    expect(partial[1].content).toBe('');
    expect(partial.every((section) => !section.isPlaceholder)).toBe(true);

    const completed = parseAnswerSections(`${first}据：据 [项目1]，简历记载了相关工作。\n待确`, 'resume', false);
    expect(completed[1].content).toBe('据 [项目1]，简历记载了相关工作。');
    expect(completed[2].content).toBe('');
    expect(completed[0].content).not.toContain('简历依');
  });

  it('accepts Markdown and English headings, including repeated sections', () => {
    const sections = parseAnswerSections(
      '### 1. Core Answer\nExplain the tradeoff.\n**Resume Evidence:** [项目3] notes the cache.\n**Needs Confirmation：** Confirm the metric.\n### Follow-up Questions\nHow was it measured?\n核心回答：再补充失败恢复。',
      'resume', true,
    );
    expect(sections[0].content).toBe('Explain the tradeoff.\n再补充失败恢复。');
    expect(sections[1].content).toBe('[项目3] notes the cache.');
    expect(sections[2].content).toBe('Confirm the metric.');
    expect(sections[3].content).toBe('How was it measured?');
  });

  it('keeps ordinary prose and headings inside code fences in the current section', () => {
    const sections = parseAnswerSections(
      '这是核心回答：不能靠简历推断。\n```text\n简历依据：这只是代码示例\n```\n待确认：核对实际职责。',
      'resume', true,
    );
    expect(sections[0].content).toContain('这是核心回答：不能靠简历推断。');
    expect(sections[0].content).toContain('简历依据：这只是代码示例');
    expect(sections[1].isPlaceholder).toBe(true);
    expect(sections[2].content).toBe('核对实际职责。');
  });

  it('shows honest missing-section text only after completion', () => {
    const streaming = parseAnswerSections('结论：先说明原理。', 'standard', false);
    expect(streaming[0].content).toBe('结论：先说明原理。');
    expect(streaming.slice(1).every(({ content, isPlaceholder }) => !content && !isPlaceholder)).toBe(true);

    const finished = parseAnswerSections('结论：先说明原理。', 'standard', true);
    expect(finished[1]).toMatchObject({ content: '普通作答未读取简历', isPlaceholder: true });
    expect(finished[2]).toMatchObject({ isPlaceholder: true });
    expect(finished[3]).toMatchObject({ isPlaceholder: true });
    expect(finished[2].content).not.toContain('已确认');
  });

  it('discards model-provided resume claims in standard mode', () => {
    const raw = '核心回答：先解释原理。\n简历依据：[项目1] 我做过此项目。\n待确认：核对经验。';
    expect(parseAnswerSections(raw, 'standard', false)[1].content).toBe('');
    expect(parseAnswerSections(raw, 'standard', true)[1]).toMatchObject({
      content: '普通作答未读取简历', isPlaceholder: true,
    });
  });

  it('does not turn a partial heading into an empty final section silently', () => {
    const sections = parseAnswerSections('核心回答：说明原理。\n简历依', 'resume', true);
    expect(sections[0].content).toContain('简历依');
    expect(sections[1]).toMatchObject({ content: '模型未提供可核对的简历依据', isPlaceholder: true });
  });

  it('formats a completed answer as four labeled plain-text sections', () => {
    const formatted = formatFinalAnswerSections('核心回答：先说明原理。\n可能追问：如何验证？', 'standard');
    expect(formatted).toBe(
      '核心回答：\n先说明原理。\n\n简历依据：\n普通作答未读取简历\n\n待确认事实：\n模型未列出待确认事实，请自行核对个人经历和数字\n\n可能追问：\n如何验证？',
    );
  });
});
