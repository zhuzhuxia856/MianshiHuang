import type { MockConfig, MockRun, MockTurn } from '../shared/mock';

export interface MockDraft {
  config: MockConfig;
  selectedSetId: string;
  selectedQuestions: string[];
  answer: string;
  activeRunId: string | null;
}

const drafts = new Map<number, MockDraft>();

export function getMockDraft(workspaceEpoch: number): MockDraft | null {
  return drafts.get(workspaceEpoch) ?? null;
}

export function setMockDraft(workspaceEpoch: number, draft: MockDraft): void {
  drafts.set(workspaceEpoch, {
    ...draft,
    config: { ...draft.config, questions: [...draft.config.questions] },
    selectedQuestions: [...draft.selectedQuestions],
  });
}

export function clearMockDraft(workspaceEpoch: number): void {
  drafts.delete(workspaceEpoch);
}

export const MOCK_DIFFICULTIES: ReadonlyArray<{ value: MockConfig['difficulty']; label: string; description: string }> = [
  { value: 'basic', label: '基础', description: '适合第一次练习或熟悉题型' },
  { value: 'standard', label: '标准', description: '按常见一面节奏推进' },
  { value: 'challenge', label: '挑战', description: '增加追问与边界条件' },
];

export const MOCK_STYLES: ReadonlyArray<{ value: MockConfig['style']; label: string; description: string }> = [
  { value: 'friendly', label: '鼓励型', description: '保留提示，反馈更温和' },
  { value: 'formal', label: '专业型', description: '接近正式面试表达' },
  { value: 'strict', label: '严格型', description: '关注细节、证据和追问' },
];

export const DEFAULT_MOCK_CONFIG: MockConfig = {
  position: '',
  company: '',
  requirements: '',
  difficulty: 'standard',
  style: 'formal',
  useResume: false,
  useKnowledge: false,
  count: 5,
  questions: [],
};

export function currentMockTurn(run: MockRun | null | undefined): { turn: MockTurn; index: number } | null {
  if (!run) return null;
  const index = run.turns.findIndex((turn) => turn.answer === null);
  return index < 0 ? null : { turn: run.turns[index], index };
}

export function answeredMockTurns(run: MockRun | null | undefined): MockTurn[] {
  return run?.turns.filter((turn) => turn.answer !== null) ?? [];
}

export function mockProgress(run: MockRun | null | undefined): { answered: number; total: number; current: number } {
  if (!run) return { answered: 0, total: 0, current: 0 };
  const answered = answeredMockTurns(run).length;
  const current = currentMockTurn(run);
  return { answered, total: run.endedAt ? run.turns.length : run.config.count + run.turns.filter(t => t.followUp).length, current: current ? answered + 1 : answered };
}

/** Scores are expected to be percentages. A missing score is intentionally never treated as weak. */
export function isWeakMockScore(score: number | null, threshold = 70): boolean {
  return typeof score === 'number' && Number.isFinite(score) && score < threshold;
}

export function weakMockQuestions(run: MockRun | null | undefined, threshold = 70): string[] {
  if (!run) return [];
  const seen = new Set<string>();
  return run.turns
    .filter((turn) => !turn.followUp && turn.answer !== null && isWeakMockScore(turn.score, threshold))
    .map((turn) => turn.question.trim())
    .filter((question) => question && !seen.has(question) && (seen.add(question), true));
}

export function questionPoolFromRun(run: MockRun | null | undefined): string[] {
  if (!run) return [];
  const seen = new Set<string>();
  return run.turns
    .filter((turn) => !turn.followUp)
    .map((turn) => turn.question.trim())
    .filter((question) => question && !seen.has(question) && (seen.add(question), true));
}

export function formatMockScore(score: number | null): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '未评分';
  return `${Math.round(score)} 分`;
}

export function mockDuration(startedAt: number, endedAt: number | null, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function replaceMockRun(runs: MockRun[], next: MockRun): MockRun[] {
  return [next, ...runs.filter((run) => run.id !== next.id)].sort((a, b) => b.startedAt - a.startedAt);
}

export function retryConfigForQuestions(run: MockRun, questions: string[]): MockConfig {
  return {
    ...run.config,
    questions: questions.slice(0, run.config.count),
    count: Math.max(1, Math.min(run.config.count, questions.length || run.config.count)),
  };
}
