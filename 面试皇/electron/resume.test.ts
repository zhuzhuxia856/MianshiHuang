import { describe, expect, it } from 'vitest';
import { extractResumeProfile } from './resume';

describe('extractResumeProfile', () => {
  it('extracts resume sections and stops at unrelated headings', () => {
    const profile = extractResumeProfile(`张三
专业技能
TypeScript、React、SQL
项目经历
面试记录分析平台：负责报表模块
工作经历
某科技公司 前端工程师
教育背景
某大学 计算机科学`);
    expect(profile.skills).toEqual(['TypeScript、React、SQL']);
    expect(profile.projects).toEqual(['面试记录分析平台：负责报表模块']);
    expect(profile.experience).toEqual(['某科技公司 前端工程师']);
  });

  it('finds useful keywords when PDF extraction loses section breaks', () => {
    const profile = extractResumeProfile('使用 Python 和 PyTorch 开发机器学习平台，曾在某公司实习。');
    expect(profile.skills).toEqual(expect.arrayContaining(['Python', 'PyTorch', '机器学习']));
    expect(profile.projects.some((line) => line.includes('平台'))).toBe(true);
    expect(profile.experience.some((line) => line.includes('实习'))).toBe(true);
  });
});
