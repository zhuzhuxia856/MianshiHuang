export interface MockConfig {
  position: string;
  company: string;
  requirements: string;
  difficulty: 'basic' | 'standard' | 'challenge';
  style: 'friendly' | 'formal' | 'strict';
  useResume: boolean;
  useKnowledge: boolean;
  count: number; // 1-8 main questions
  questions: string[]; // selected main questions first, empty for automatic
}

export interface MockTurn {
  question: string;
  followUp: boolean;
  answer: string | null; // null for current question
  skipped: boolean;
  score: number | null;
  feedback: string;
  reference: string;
  source: 'model' | 'local' | 'selected';
  feedbackSource?: 'model' | 'local';
}

export interface MockRun {
  id: string;
  config: MockConfig;
  startedAt: number;
  endedAt: number | null;
  turns: MockTurn[];
  summary: string;
  warning?: string;
}

export interface MockSubmission {
  id: string;
  index: number; // zero based
  answer: string;
  skip: boolean;
}
