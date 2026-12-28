import { create } from 'zustand';
import type { AccountStatus, Bootstrap, CaptureProtectionStatus, Card, KeyStatus, QuestionSet, Resume, Session, Settings } from '../shared/contracts';

export type Page = 'overview' | 'session' | 'mock' | 'knowledge' | 'image' | 'history' | 'resume' | 'questions' | 'cards' | 'account' | 'settings';
export type CapturePhase = 'idle' | 'starting' | 'recording' | 'pausing' | 'paused' | 'resuming' | 'stopping';

interface Notice {
  id: number;
  text: string;
  error: boolean;
}

interface CoachState {
  workspaceEpoch: number;
  bootstrap: Bootstrap | null;
  account: AccountStatus | null;
  page: Page;
  detailSessionId: string | null;
  liveSessionId: string | null;
  capturePhase: CapturePhase;
  sessionWarnings: Record<string, string>;
  notice: Notice | null;
  setBootstrap: (bootstrap: Bootstrap) => void;
  setAccount: (account: AccountStatus) => void;
  replaceAccountWorkspace: (account: AccountStatus, bootstrap: Bootstrap) => void;
  clearAccountWorkspace: () => void;
  endInterviewForLogout: (() => Promise<void>) | null;
  setEndInterviewForLogout: (handler: (() => Promise<void>) | null) => void;
  setCaptureProtection: (status: CaptureProtectionStatus) => void;
  setPage: (page: Page) => void;
  showSession: (id: string) => void;
  setLiveSessionId: (id: string | null) => void;
  setCapturePhase: (phase: CapturePhase) => void;
  setSessionWarning: (id: string, warning: string) => void;
  upsertSession: (session: Session) => void;
  removeSession: (id: string) => void;
  setSettings: (settings: Settings) => void;
  setKeyStatus: (status: KeyStatus) => void;
  setResume: (resume: Resume | null) => void;
  upsertCard: (card: Card) => void;
  removeCard: (id: string) => void;
  setQuestionSets: (sets: QuestionSet[]) => void;
  notify: (text: string, error?: boolean) => void;
  dismissNotice: () => void;
}

let noticeId = 0;

export const useCoachStore = create<CoachState>((set) => ({
  workspaceEpoch: 0,
  bootstrap: null,
  account: null,
  page: 'overview',
  detailSessionId: null,
  liveSessionId: null,
  capturePhase: 'idle',
  sessionWarnings: {},
  notice: null,
  setBootstrap: (bootstrap) => set({ bootstrap }),
  setAccount: (account) => set({ account }),
  replaceAccountWorkspace: (account, bootstrap) => set(state => state.account?.account?.id === account.account?.id
    ? { account, bootstrap } : { account, bootstrap, workspaceEpoch: state.workspaceEpoch + 1, page: 'account', liveSessionId: null, detailSessionId: null,
      capturePhase: 'idle', sessionWarnings: {}, notice: null }),
  clearAccountWorkspace: () => set(state => ({ workspaceEpoch: state.workspaceEpoch + 1, account: { configured: true, account: null }, bootstrap: null,
    page: 'account', liveSessionId: null, detailSessionId: null, capturePhase: 'idle', sessionWarnings: {}, notice: null })),
  endInterviewForLogout: null,
  setEndInterviewForLogout: (handler) => set({ endInterviewForLogout: handler }),
  setCaptureProtection: (captureProtection) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, captureProtection } : null,
  })),
  setPage: (page) => set({ page }),
  showSession: (id) => set({ page: 'history', detailSessionId: id }),
  setLiveSessionId: (id) => set({ liveSessionId: id }),
  setCapturePhase: (phase) => set({ capturePhase: phase }),
  setSessionWarning: (id, warning) => set((state) => ({ sessionWarnings: { ...state.sessionWarnings, [id]: warning } })),
  upsertSession: (session) => set((state) => {
    if (!state.bootstrap) return state;
    const sessions = state.bootstrap.sessions.filter((item) => item.id !== session.id);
    sessions.push(session);
    sessions.sort((a, b) => b.startedAt - a.startedAt);
    return { bootstrap: { ...state.bootstrap, sessions } };
  }),
  removeSession: (id) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, sessions: state.bootstrap.sessions.filter((item) => item.id !== id) } : null,
    detailSessionId: state.detailSessionId === id ? null : state.detailSessionId,
  })),
  setSettings: (settings) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, settings } : null,
  })),
  setKeyStatus: (keyStatus) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, keyStatus } : null,
  })),
  setResume: (resume) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, resume } : null,
  })),
  upsertCard: (card) => set((state) => {
    if (!state.bootstrap) return state;
    const cards = state.bootstrap.cards.filter((item) => item.id !== card.id);
    cards.push(card);
    cards.sort((a, b) => b.updatedAt - a.updatedAt);
    return { bootstrap: { ...state.bootstrap, cards } };
  }),
  removeCard: (id) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, cards: state.bootstrap.cards.filter((item) => item.id !== id) } : null,
  })),
  setQuestionSets: (questionSets) => set((state) => ({
    bootstrap: state.bootstrap ? { ...state.bootstrap, questionSets } : null,
  })),
  notify: (text, error = false) => set({ notice: { id: ++noticeId, text, error } }),
  dismissNotice: () => set({ notice: null }),
}));

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '操作失败，请稍后重试';
}

export function isLocalEndpoint(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(timestamp);
}

export function formatDuration(startedAt: number, endedAt: number | null): string {
  const seconds = Math.max(0, Math.floor(((endedAt ?? Date.now()) - startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function formatOffset(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function formatSessionDuration(session: Session): string {
  if (session.activeMs !== undefined) return formatOffset(session.activeMs);
  return session.endedAt === null ? '—' : formatDuration(session.startedAt, session.endedAt);
}
