import type { PracticeAnswerEvent, PracticeAnswerMode } from '../shared/contracts';
import { formatFinalAnswerSections } from '../shared/answerSections';

export type AnswerWindowPhase = 'idle' | 'streaming' | 'done' | 'cancelled' | 'error';

export interface AnswerWindowState {
  sessionId: string | null;
  requestId: string | null;
  question: string;
  answer: string;
  mode: PracticeAnswerMode | null;
  phase: AnswerWindowPhase;
  error: string | null;
}

export function emptyAnswerWindowState(): AnswerWindowState {
  return { sessionId: null, requestId: null, question: '', answer: '', mode: null, phase: 'idle', error: null };
}

export function setAnswerWindowQuestion(state: AnswerWindowState, sessionId: string, question: string): AnswerWindowState {
  const nextQuestion = question.trim();
  if (state.sessionId === sessionId && state.question === nextQuestion) return state;
  return { sessionId, requestId: null, question: nextQuestion, answer: '', mode: null, phase: 'idle', error: null };
}

export function reduceAnswerWindowEvent(state: AnswerWindowState, event: PracticeAnswerEvent, mode?: PracticeAnswerMode): AnswerWindowState {
  if (event.type === 'start') {
    return { ...state, sessionId: event.sessionId, requestId: event.requestId, answer: '', mode: mode ?? null, phase: 'streaming', error: null };
  }
  if (event.sessionId !== state.sessionId || event.requestId !== state.requestId) return state;
  if (state.phase !== 'streaming') return state;
  if (event.type === 'delta') return { ...state, answer: state.answer + event.text, phase: 'streaming' };
  if (event.type === 'done') return { ...state, answer: state.mode ? formatFinalAnswerSections(event.text, state.mode) : event.text, phase: 'done' };
  if (event.type === 'cancelled') return { ...state, phase: 'cancelled' };
  if (event.type === 'error') return { ...state, phase: 'error', error: event.message };
  return state;
}
