import type { KnowledgeInput, KnowledgeItem } from './knowledge';
import type { MockConfig, MockRun, MockSubmission } from './mock';
import type { ModelProfile, ModelProfileState } from './modelProfiles';
import type { VocabularyEntry } from './vocabulary';

export type AudioRole = 'interviewer' | 'self';
export type SessionMode = 'mock' | 'practice';
export type PracticeAnswerMode = 'standard' | 'resume';
export type AnswerFormat = 'direct' | 'detailed' | 'code';
export type AnswerWindowDisplay = 'auto' | 'primary' | 'secondary';
export type ApiKeyKind = 'asr' | 'realtimeAsr' | 'xfyunSecret' | 'llm';

export interface Settings {
  reasoningEffort?: 'default' | 'low' | 'medium' | 'high';
  llmProviderMode: 'platform' | 'custom';
  xfyunAppId: string;
  xfyunAccessKeyId: string;
  asrBaseUrl: string;
  asrModel: string;
  realtimeAsrUrl: string;
  realtimeAsrModel: string;
  localAsrGateway: boolean;
  llmBaseUrl: string;
  llmModel: string;
  visionModel: string;
  position: string;
  language: string;
  silenceSeconds: number;
  triggerPhrases: string;
  vocabulary?: VocabularyEntry[];
  programmingLanguage: string;
  answerFormat: AnswerFormat;
  customPrompt: string;
  answerWindowDisplay: AnswerWindowDisplay;
  answerWindowAutoOpen: boolean;
  captureSystemAudio: boolean;
  microphoneDeviceId: string;
  interviewerDeviceId: string;
  contentProtection: boolean;
}

export interface KeyStatus {
  xfyunSecret: boolean;
  asr: boolean;
  realtimeAsr: boolean;
  llm: boolean;
}

export interface CaptureProtectionStatus {
  supported: boolean;
  enabled: boolean;
  error: string | null;
}

export interface Utterance {
  id: string;
  sessionId: string;
  role: AudioRole;
  content: string;
  startMs: number;
  endMs: number;
  createdAt: number;
}

export interface ReportMetrics {
  speakingRate: number;
  longPauses: number;
  fillerCounts: Record<string, number>;
  structureScore: number | null;
  coverageScore: number | null;
}

export interface Report {
  source?: 'model' | 'local';
  notice?: string;
  summary: string;
  metrics: ReportMetrics;
  questions: string[];
  strengths: string[];
  improvements: string[];
  createdAt: number;
}

export interface SavedAnswer {
  id: string;
  question: string;
  mode: PracticeAnswerMode | 'vision-standard' | 'vision-deep';
  text: string;
  createdAt: number;
}

export interface Session {
  activeMs?: number;
  recordingParts?: Record<AudioRole, number[]>;
  answers?: SavedAnswer[];
  id: string;
  title: string;
  position: string;
  jobRequirements?: string;
  mode: SessionMode;
  startedAt: number;
  endedAt: number | null;
  utterances: Utterance[];
  report: Report | null;
  recordings: Record<AudioRole, boolean>;
}

export interface Resume {
  id: string;
  filename: string;
  text: string;
  profile: {
    skills: string[];
    projects: string[];
    experience: string[];
  };
  importedAt: number;
}

export interface Card {
  id: string;
  title: string;
  body: string;
  updatedAt: number;
}

export interface Question {
  id: string;
  question: string;
  category: string;
  followUps: string[];
}

export interface QuestionSet {
  id: string;
  position: string;
  questions: Question[];
  createdAt: number;
}

export interface Bootstrap {
  accountId?: string | null;
  settings: Settings;
  sessions: Session[];
  resume: Resume | null;
  cards: Card[];
  questionSets: QuestionSet[];
  keyStatus: KeyStatus;
  captureProtection: CaptureProtectionStatus;
}

export interface AccountStatus {
  configured: boolean;
  account: AccountIdentity | null;
  capabilities?: { asr: boolean; llm: boolean };
  usage?: AccountUsage;
  legacyData?: { available: boolean; canImport: boolean; message: string };
}

// Profile fields are optional only while talking to a pre-email backend.
export interface AccountIdentity {
  id: string; openid: string | null; balanceSeconds: number;
  email?: string | null; emailVerified?: boolean; nickname?: string;
  status?: 'active' | 'disabled'; createdAt?: number; lastLoginAt?: number | null;
}
export interface AccountUsage {
  purchasedSeconds: number; usedSeconds: number; refundedSeconds: number; refundPendingSeconds: number;
  interviewCount: number; interviewCountComplete: boolean;
}
export interface AuthCapabilities {
  emailLogin: boolean; emailRegister: boolean; emailPasswordReset: boolean;
  wechatLogin: boolean; devLogin: boolean; emailDeliveryMode: 'disabled' | 'development' | 'smtp';
}
export type EmailPurpose = 'register' | 'reset_password';
export interface EmailCodeRequest { email: string; purpose: EmailPurpose }
export interface EmailCodeResponse { challengeId: string; expiresInSeconds: number; retryAfterSeconds: number; message: string }
export interface EmailLoginInput { email: string; password: string }
export interface EmailRegisterInput extends EmailLoginInput { challengeId: string; code: string; nickname?: string }
export interface EmailResetInput { email: string; challengeId: string; code: string; newPassword: string }
export type AuthActionResult<T> = { ok: true; data: T } | {
  ok: false; error: { code: string; message: string; retryAfterSeconds?: number };
};

export interface BenefitStatus {
  enabled: boolean;
  announcement: string;
  inviteEnabled: boolean;
  inviteCode: string;
  inviteRewardSeconds: number;
  giftLimitSecondsPerUser: number;
  giftedSeconds: number;
  invited: boolean;
}
export interface BillingPlan { id: string; minutes: number; amountFen: number }

export interface PurchasePolicy { version: string; termsUrl: string; privacyUrl: string; refundUrl: string; digest: string }
export interface BillingPurchaseRequest {
  planId: string;
  expectedMinutes: number;
  expectedAmountFen: number;
  acceptedPolicyVersion: string;
  acceptedPolicyDigest: string;
}

export interface BillingCatalog {
  plans: BillingPlan[];
  loginConfigured: boolean;
  payConfigured: boolean;
  salesAvailable: boolean;
  salesUnavailableReason: string | null;
  devAuth: boolean;
  purchasePolicy: PurchasePolicy | null;
  auth?: AuthCapabilities;
}

export interface BillingOrderSummary {
  id: string;
  minutes: number;
  amountFen: number;
  status: 'pending' | 'paid' | 'closed' | 'refunded';
  createdAt: number;
  paidAt: number | null;
  refundStatus: 'pending' | 'success' | 'failed' | null;
  canResumePayment: boolean;
}

export interface BillingOrderPage { items: BillingOrderSummary[]; nextCursor: string | null }

export interface BillingOrderStatus {
  order: { id: string; minutes: number; amountFen: number; status: 'pending' | 'paid' | 'closed' | 'refunded' };
  account: NonNullable<AccountStatus['account']>;
}

export interface PracticeAnswerRequest {
  sessionId: string;
  question: string;
  context?: string;
  mode?: PracticeAnswerMode;
  useKnowledge?: boolean;
}

export type PracticeAnswerEvent =
  | { requestId: string; sessionId: string; type: 'start' | 'cancelled' }
  | { requestId: string; sessionId: string; type: 'delta' | 'done'; text: string }
  | { requestId: string; sessionId: string; type: 'error'; message: string };

export type AnswerShortcutEvent =
  | { type: 'trigger'; mode: PracticeAnswerMode | 'vision-standard' | 'vision-deep' }
  | { type: 'error'; message: string };

export type VisionAnswerMode = 'standard' | 'deep';

export interface VisionAnswerRequest {
  sessionId: string;
  mode: VisionAnswerMode;
  prompt?: string;
}

export interface RealtimePcmPacket {
  role: AudioRole;
  sequence: number;
  startMs: number;
  endMs: number;
  sampleRate: 16000;
  bytesBase64: string;
}

export type RealtimeAsrEvent = { sessionId: string } & (
  | { type: 'status'; status: 'connecting' | 'ready' | 'reconnecting' | 'closed'; attempt: number }
  | { type: 'result'; role: AudioRole; content: string; final: boolean; startMs?: number; endMs?: number; utteranceId?: string; utteranceEnd?: boolean }
  | { type: 'activity'; role: AudioRole; startMs: number }
  | { type: 'utterance-end'; role: AudioRole; endMs: number }
  | { type: 'encoder-reset'; role: AudioRole }
  | { type: 'backpressure'; dropped: number }
  | { type: 'error'; message: string; recoverable: boolean }
);

export interface CoachAPI {
  beginMockVoice(id: string): Promise<void>;
  endMockVoice(id: string): Promise<{ billingConfirmed: boolean; transcriptionConfirmed: boolean }>;
  solveImages(input: {requestId: string; images: string[]; prompt: string; deep: boolean}): Promise<string>;
  cancelImages(requestId: string): Promise<void>;
  listModelProfiles(): Promise<ModelProfile[]>;
  saveModelProfile(name: string): Promise<ModelProfile>;
  applyModelProfile(id: string): Promise<ModelProfileState>;
  deleteModelProfile(id: string): Promise<void>;
  listMocks(): Promise<MockRun[]>;
  startMock(input: MockConfig): Promise<MockRun>;
  submitMock(input: MockSubmission): Promise<MockRun>;
  finishMock(id: string): Promise<MockRun>;
  deleteMock(id: string): Promise<void>;
  listKnowledge(): Promise<KnowledgeItem[]>;
  saveKnowledge(input: KnowledgeInput): Promise<KnowledgeItem>;
  deleteKnowledge(id: string): Promise<void>;
  importKnowledge(): Promise<{added: number; errors: string[]}>;
  importQuestions(input: {position: string; questions: string[]}): Promise<QuestionSet>;
  getBillingMode(): Promise<boolean>;
  getAccountStatus(): Promise<AccountStatus>;
  beginWechatLogin(): Promise<{ deviceId: string }>;
  pollWechatLogin(deviceId: string): Promise<{ status: 'pending' | 'expired' | 'complete'; account?: AccountStatus['account'] }>;
  loginDevAccount(name: string): Promise<AccountStatus>;
  creditDevMinutes(minutes: number): Promise<AccountStatus>;
  logoutWechat(): Promise<void>;
  requestEmailCode(input: EmailCodeRequest): Promise<AuthActionResult<EmailCodeResponse>>;
  registerEmailAccount(input: EmailRegisterInput): Promise<AuthActionResult<AccountStatus>>;
  loginEmailAccount(input: EmailLoginInput): Promise<AuthActionResult<AccountStatus>>;
  resetEmailPassword(input: EmailResetInput): Promise<AuthActionResult<{ ok: true }>>;
  logoutAccount(): Promise<void>;
  importLegacyProfile(): Promise<Bootstrap>;
  onAccountInvalidated(listener: (message: string) => void): () => void;
  getBenefits(): Promise<BenefitStatus>;
  redeemBenefit(code: string): Promise<BenefitStatus>;
  acceptInvite(code: string): Promise<BenefitStatus>;
  getBillingPlans(): Promise<BillingCatalog>;
  openPurchasePolicy(kind: 'terms' | 'privacy' | 'refund', expectedDigest: string): Promise<void>;
  listBillingOrders(cursor?: string): Promise<BillingOrderPage>;
  createBillingOrder(input: BillingPurchaseRequest): Promise<{ orderId: string; qrDataUrl: string; minutes: number; amountFen: number }>;
  getBillingOrderStatus(orderId: string): Promise<BillingOrderStatus>;
  getBillingOrderQr(orderId: string): Promise<{ qrDataUrl: string }>;
  onEntitlementExpired(listener: (message: string) => void): () => void;
  onBillingBalanceChanged(listener: (balanceSeconds: number) => void): () => void;
  getBootstrap(): Promise<Bootstrap>;
  onCaptureProtectionChanged(listener: (status: CaptureProtectionStatus) => void): () => void;
  updateSettings(partial: Partial<Settings>): Promise<Settings>;
  setApiKey(kind: ApiKeyKind, value: string): Promise<KeyStatus>;
  createSession(input: Pick<Session, 'title' | 'position' | 'mode' | 'jobRequirements'>): Promise<Session>;
  activatePaidInterview(id: string): Promise<void>;
  releaseCapture(id: string): Promise<boolean>;
  completeCaptureRelease(id: string): Promise<void>;
  pauseCapture(id: string): Promise<boolean>;
  resumeCapture(id: string): Promise<void>;
  finishSession(id: string, activeMs?: number): Promise<Session>;
  getSession(id: string): Promise<Session | null>;
  listSessions(): Promise<Session[]>;
  deleteSession(id: string): Promise<void>;
  appendUtterance(input: Pick<Utterance, 'sessionId' | 'role' | 'content' | 'startMs' | 'endMs'>): Promise<Utterance>;
  updateUtterance(input: Pick<Utterance, 'id' | 'content'>): Promise<Utterance>;
  deleteUtterance(id: string): Promise<void>;
  appendRecordingChunk(input: { sessionId: string; role: AudioRole; bytesBase64: string }): Promise<void>;
  openRecording(input: { sessionId: string; role: AudioRole; part?: number }): Promise<void>;
  transcribeAudio(input: { wavBase64: string; role: AudioRole; purpose?: 'interview' | 'test' }): Promise<{ text: string }>;
  startRealtimeAsr(sessionId: string): Promise<void>;
  sendRealtimeAsrPacket(input: { sessionId: string; packet: RealtimePcmPacket }): Promise<boolean>;
  stopRealtimeAsr(sessionId: string): Promise<void>;
  cancelRealtimeAsr(sessionId: string): Promise<void>;
  testRealtimeAsr(): Promise<void>;
  onRealtimeAsrEvent(listener: (event: RealtimeAsrEvent) => void): () => void;
  testOwnModel(kind: 'stream' | 'vision' | 'effort'): Promise<{ok:boolean;message:string}>;
  testLlm(): Promise<{ text: string }>;
  startPracticeAnswer(input: PracticeAnswerRequest): Promise<{ requestId: string }>;
  cancelPracticeAnswer(requestId: string): Promise<void>;
  onPracticeAnswerEvent(listener: (event: PracticeAnswerEvent) => void): () => void;
  onAnswerShortcutEvent(listener: (event: AnswerShortcutEvent) => void): () => void;
  startVisionAnswer(input: VisionAnswerRequest): Promise<{ requestId: string }>;
  openAnswerWindow(input: { sessionId: string; question: string }): Promise<void>;
  generateQuestions(input: { position: string }): Promise<Question[]>;
  listQuestionSets(): Promise<QuestionSet[]>;
  deleteQuestionSet(id: string): Promise<void>;
  generateReport(sessionId: string): Promise<Report>;
  importResume(): Promise<Resume | null>;
  saveCard(input: Pick<Card, 'title' | 'body'> & { id?: string }): Promise<Card>;
  deleteCard(id: string): Promise<void>;
  openTeleprompter(): Promise<void>;
  exportReport(input: { sessionId: string; format: 'html' | 'pdf' }): Promise<string | null>;
}

declare global {
  interface Window {
    coach: CoachAPI;
  }
}
