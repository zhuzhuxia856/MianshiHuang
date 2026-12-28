import type { PracticeAnswerMode } from './contracts';

export type AnswerSectionKey = 'core' | 'resumeEvidence' | 'needsConfirmation' | 'followUps';

export interface AnswerSection {
  key: AnswerSectionKey;
  label: string;
  content: string;
  isPlaceholder: boolean;
}

const SECTIONS: ReadonlyArray<{ key: AnswerSectionKey; label: string; aliases: readonly string[] }> = [
  { key: 'core', label: '核心回答', aliases: ['核心回答', '回答要点', '核心要点', '参考回答', 'Core Answer', 'Answer Points'] },
  { key: 'resumeEvidence', label: '简历依据', aliases: ['简历依据', '经历依据', '事实依据', 'Resume Evidence', 'Experience Evidence'] },
  { key: 'needsConfirmation', label: '待确认事实', aliases: ['待确认事实', '待确认项', '待确认', '需要确认', 'Needs Confirmation', 'To Confirm'] },
  { key: 'followUps', label: '可能追问', aliases: ['可能追问', '后续追问', '追问', 'Possible Follow-ups', 'Follow-up Questions'] },
];

const headingPrefix = /^\s{0,3}(?:#{1,6}\s*)?(?:[1-4][.)、]\s*|[一二三四][、.]\s*)?(?:\*\*)?(?:【)?/;
const aliases = SECTIONS.flatMap((section) => section.aliases)
  .sort((left, right) => right.length - left.length);
const aliasPattern = aliases.map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const headingPattern = new RegExp(
  `^\\s{0,3}(?:#{1,6}\\s*)?(?:[1-4][.)、]\\s*|[一二三四][、.]\\s*)?(?:\\*\\*)?(?:【)?(${aliasPattern})(?:】)?(?:\\*\\*)?\\s*(?:(?:[:：]\\s*(?:\\*\\*)?)|$)(.*)$`,
  'i',
);

function heading(line: string): { key: AnswerSectionKey; content: string } | null {
  const match = headingPattern.exec(line);
  if (!match) return null;
  const section = SECTIONS.find((item) => item.aliases.some((alias) => alias.toLowerCase() === match[1].toLowerCase()));
  return section ? { key: section.key, content: match[2].trim() } : null;
}

function mayBeIncompleteHeading(line: string): boolean {
  const candidate = line.replace(headingPrefix, '').replace(/\*+$/, '').trim().toLowerCase();
  return candidate.length > 0 && aliases.some((alias) => alias.toLowerCase().startsWith(candidate));
}

function missingText(key: AnswerSectionKey, mode: PracticeAnswerMode): string {
  if (key === 'core') return '模型未提供核心回答';
  if (key === 'resumeEvidence') return mode === 'resume' ? '模型未提供可核对的简历依据' : '普通作答未读取简历';
  if (key === 'needsConfirmation') return '模型未列出待确认事实，请自行核对个人经历和数字';
  return '模型未提供可能追问';
}

export function parseAnswerSections(raw: string, mode: PracticeAnswerMode, final: boolean): AnswerSection[] {
  const contents: Record<AnswerSectionKey, string[]> = {
    core: [], resumeEvidence: [], needsConfirmation: [], followUps: [],
  };
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let current: AnswerSectionKey = 'core';
  let fence: '`' | '~' | null = null;

  for (const [index, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0] as '`' | '~' | undefined;
    if (marker) {
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      contents[current].push(line);
      continue;
    }
    if (fence === null) {
      const section = heading(line);
      if (section) {
        current = section.key;
        if (section.content) contents[current].push(section.content);
        continue;
      }
      if (!final && index === lines.length - 1 && mayBeIncompleteHeading(line)) continue;
    }
    contents[current].push(line);
  }

  return SECTIONS.map(({ key, label }) => {
    if (key === 'resumeEvidence' && mode !== 'resume') {
      return {
        key, label,
        content: final ? '普通作答未读取简历' : '',
        isPlaceholder: final,
      };
    }
    const content = contents[key].join('\n').trim();
    return {
      key,
      label,
      content: content || (final ? missingText(key, mode) : ''),
      isPlaceholder: !content && final,
    };
  });
}

export function formatFinalAnswerSections(raw: string, mode: PracticeAnswerMode): string {
  return parseAnswerSections(raw, mode, true)
    .map(({ label, content }) => `${label}：\n${content}`)
    .join('\n\n');
}
