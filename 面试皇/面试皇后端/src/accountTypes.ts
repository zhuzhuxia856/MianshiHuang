export interface AccountUsage {
  purchasedSeconds: number;
  usedSeconds: number;
  refundedSeconds: number;
  refundPendingSeconds: number;
  interviewCount: number;
  interviewCountComplete: boolean;
}

export interface Account {
  id: string;
  openid: string | null;
  email: string | null;
  emailVerified: boolean;
  nickname: string;
  status: 'active' | 'disabled';
  balanceSeconds: number;
  createdAt: number;
  lastLoginAt: number | null;
}

export interface InterviewSummary {
  id: string;
  status: 'reserved' | 'active' | 'ended';
  createdAt: number | null;
  activatedAt: number | null;
  endedAt: number | null;
  consumedSeconds: number;
  closeReason: string | null;
  historicalIncomplete: boolean;
}
