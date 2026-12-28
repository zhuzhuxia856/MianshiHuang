import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, screen, session as electronSession, shell } from 'electron';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { z } from 'zod';
import type { CaptureProtectionStatus, Card, PracticeAnswerEvent, PracticeAnswerMode, Report, Session, Settings, VisionAnswerMode } from '../shared/contracts';
import { generateQuestions, generateReport, streamPracticeAnswer, testLlm } from './ai';
import { createAnswerWindowController, type AnswerWindowController } from './answerWindow';
import { captureVisionScreenshot, streamVisionAnswer } from './vision';
import { correctVocabulary, normalizeVocabulary } from '../shared/vocabulary';
import { saveKnowledge, listKnowledge, importKnowledge, deleteKnowledge, knowledgeContext } from './knowledge';
import { listMocks, startMock, submitMock, finishMock, deleteMock, mockConfigSchema, submissionSchema } from './mockInterview';
import { listModelProfiles, applyModelProfile, deleteModelProfile, saveModelProfile } from './modelProfiles';
import { testOwnModel } from './modelCheck';
import { solveImages } from './imagePractice';
import { extractResumeProfile } from './resume';
import {
  appendRecordingChunk,
  appendUtterance,
  closeDatabase,
  createSession,
  database,
  deleteCard,
  deleteSession,
  deleteUtterance,
  finishSession,
  getKeyStatus,
  getApiKey,
  getResume,
  getSession,
  getSettings,
  listCards,
  listQuestionSets,
  listSessions,
  recordingPath,
  saveCard,
  saveQuestionSet,
  saveReport,
  saveAnswer,
  saveResume,
  setApiKey,
  updateSettings,
  updateUtterance,
  deleteQuestionSet,
  importLegacyProfile,
} from './storage';
import { assertProfileScope, profileAccountId, profileLocked, runInProfileScope } from './profileScope';
import type { RealtimeAsrEvent } from './realtimeAsr';
import { createXfyunAsrSession, type XfyunAsrConfig, type XfyunAsrSession } from './xfyunAsr';
import { transcribeXfyunWav } from './xfyunBatch';
import { startAnswerHotkeys } from './answerHotkeys';
import {
  accountStatus, activateBillingLease, beginWechatLogin, billingConfigured, billingOrderQr, billingOrderStatus, billingPlans, createBillingOrder,
  creditDevMinutes, endBillingLease, heartbeatBillingLease, loginDevAccount, logoutWechat, paidAsrProxy, pollWechatLogin, startBillingLease,
  listBillingOrders, openPurchasePolicy, benefits,
  initializeBillingStorage, authAction, BillingClientError, requestEmailCode, registerEmailAccount,
  loginEmailAccount, resetEmailPassword, setAccountInvalidationHandler,
} from './billingClient';

let mainWindow: BrowserWindow | null = null;
let teleprompterWindow: BrowserWindow | null = null;
let activeSessionId: string | null = null;
let closingSessionId: string | null = null;
let forcedQuitRequested = false;
let forcedQuitReady = false;
let forcedQuitPromise: Promise<void> | null = null;
let profileTransition = false;
let preparingCapture = false;
let paused = false;
let pauseConfirmed = true;
let voiceId: string | null = null;
let voiceLimit: ReturnType<typeof setTimeout> | undefined;
const recordingSegments = new Map<string, number>();
const imageRequests = new Map<string, AbortController>();
interface PaidLease {
  id: string;
  sessionId: string;
  timer: ReturnType<typeof setInterval> | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  failures: number;
}
let activePaidLease: PaidLease | null = null;
const leaseFinalizations = new Map<string, Promise<boolean>>();
let activeRealtimeAsr: { sessionId: string; client: XfyunAsrSession } | null = null;
let stopAnswerHotkeys: (() => void) | null = null;
let answerWindowController: AnswerWindowController | null = null;
interface ActiveAnswer {
  requestId: string;
  sessionId: string;
  controller: AbortController;
  settled: boolean;
}
const activeAnswers = new Map<string, ActiveAnswer>();
const rendererFile = join(__dirname, '../renderer/index.html');
const captureProtectionSupported = process.platform === 'win32';
let captureProtection: CaptureProtectionStatus = {
  supported: captureProtectionSupported,
  enabled: false,
  error: captureProtectionSupported ? '窗口保护正在初始化' : null,
};
type WindowProtectionResult = { enabled: boolean; error: string | null };
let mainProtectionResult: WindowProtectionResult = { enabled: false, error: null };
let teleprompterProtectionResult: WindowProtectionResult = { enabled: false, error: null };

const idSchema = z.string().uuid();
const roleSchema = z.enum(['interviewer', 'self']);
const recordingIdentitySchema = z.object({ sessionId: idSchema, role: roleSchema }).strict();
const settingsSchema = z.object({
  reasoningEffort: z.enum(['default','low','medium','high']),
  llmProviderMode: z.enum(['platform', 'custom']),
  xfyunAppId: z.string().max(100),
  xfyunAccessKeyId: z.string().max(200),
  asrBaseUrl: z.string().max(500),
  asrModel: z.string().max(100),
  realtimeAsrUrl: z.string().max(500),
  realtimeAsrModel: z.string().max(100),
  localAsrGateway: z.boolean(),
  llmBaseUrl: z.string().max(500),
  llmModel: z.string().max(100),
  visionModel: z.string().max(100),
  position: z.string().max(120),
  language: z.string().max(20),
  silenceSeconds: z.number().min(1).max(5),
  triggerPhrases: z.string().max(500),
  vocabulary: z.array(z.object({ term: z.string().max(64), aliases: z.array(z.string().max(64)).max(6) }).strict()).max(50),
  programmingLanguage: z.string().max(80),
  answerFormat: z.enum(['direct', 'detailed', 'code']),
  customPrompt: z.string().max(2000),
  answerWindowDisplay: z.enum(['auto', 'primary', 'secondary']),
  answerWindowAutoOpen: z.boolean(),
  captureSystemAudio: z.boolean(),
  microphoneDeviceId: z.string().max(500),
  interviewerDeviceId: z.string().max(500),
  contentProtection: z.boolean(),
}).partial().strict();

function isOwnedMainFrame(event: Electron.IpcMainInvokeEvent): boolean {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return false;
  const frameUrl = event.senderFrame.url;
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    try {
      return new URL(frameUrl).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  try {
    const actual = new URL(frameUrl);
    const expected = new URL(pathToFileURL(rendererFile).href);
    return actual.protocol === 'file:' && actual.pathname === expected.pathname;
  } catch {
    return false;
  }
}

function register<Input, Output>(
  channel: string,
  schema: z.ZodType<Input>,
  handler: (value: Input) => Output | Promise<Output>,
): void {
  ipcMain.handle(channel, async (event, raw: unknown) => {
    if (!isOwnedMainFrame(event)) throw new Error('请求来源无效');
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new Error('请求参数无效');
    const accountControl = ['coach:getBillingMode', 'coach:getAccountStatus', 'coach:beginWechatLogin',
      'coach:pollWechatLogin', 'coach:loginDevAccount', 'coach:logoutWechat', 'coach:logoutAccount',
      'coach:getBillingPlans', 'coach:getBootstrap', 'coach:importLegacyProfile'].includes(channel);
    if (accountControl) return handler(parsed.data);
    if (profileTransition) throw new Error('正在导入旧资料，请稍候');
    if (profileLocked()) throw new Error('请先登录后访问个人资料');
    return runInProfileScope(async () => {
      const result = await handler(parsed.data);
      assertProfileScope();
      return result;
    });
  });
}

function registerAuth<Input, Output>(channel: string, schema: z.ZodType<Input>, handler: (value: Input) => Promise<Output>): void {
  ipcMain.handle(channel, async (event, raw: unknown) => {
    if (!isOwnedMainFrame(event)) throw new Error('请求来源无效');
    return authAction(async () => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new BillingClientError('VALIDATION_ERROR', '请检查输入内容及长度');
      if (profileTransition || activeSessionId || !profileLocked()) throw new BillingClientError('ACCOUNT_ACTIVE', '请先结束当前操作并退出当前账号');
      return handler(parsed.data);
    });
  });
}

function stopLocalAccountResources(): void {
  if (voiceLimit) clearTimeout(voiceLimit);
  voiceLimit = undefined;
  voiceId = null;
  paused = false;
  recordingSegments.clear();
  for (const controller of imageRequests.values()) controller.abort();
  imageRequests.clear();
  stopAnswerHotkeys?.(); stopAnswerHotkeys = null;
  cancelAllAnswers(); closeRealtimeAsr();
  answerWindowController?.close();
  teleprompterWindow?.destroy(); teleprompterWindow = null;
  if (activeSessionId && !profileLocked()) {
    try { finishSession(activeSessionId); } catch { /* Already finalized or unavailable. */ }
  }
  activeSessionId = null;
  if (activePaidLease?.timer) clearInterval(activePaidLease.timer);
  if (activePaidLease?.expiryTimer) clearTimeout(activePaidLease.expiryTimer);
  activePaidLease = null;
}

async function logoutAccount(): Promise<void> {
  const active = activeSessionId;
  if (active) await finishPaidHeartbeat(active);
  if (voiceId) await endMockVoice(voiceId);
  stopLocalAccountResources();
  const logout = logoutWechat();
  mainWindow?.webContents.send('coach:accountInvalidated', '已退出登录');
  await logout;
}

function bootstrapData() {
  const locked = profileLocked();
  return { accountId: profileAccountId(), settings: getSettings(), sessions: locked ? [] : listSessions(),
    resume: locked ? null : getResume(), cards: locked ? [] : listCards(),
    questionSets: locked ? [] : listQuestionSets(), keyStatus: getKeyStatus(), captureProtection };
}

function emitAnswer(event: PracticeAnswerEvent, mode?: PracticeAnswerMode): void {
  try { assertProfileScope(); } catch { return; }
  answerWindowController?.handleAnswerEvent(event, mode);
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('coach:practiceAnswerEvent', event);
  }
}

function emitRealtimeAsr(sessionId: string, event: RealtimeAsrEvent): void {
  try { assertProfileScope(); } catch { return; }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    const update = event.type === 'result' ? { ...event, content: correctVocabulary(event.content, getSettings().vocabulary ?? []).slice(0, 5000) } : event;
    mainWindow.webContents.send('coach:realtimeAsrEvent', { ...update, sessionId });
  }
}

function closeRealtimeAsr(sessionId?: string): void {
  if (!activeRealtimeAsr || (sessionId && activeRealtimeAsr.sessionId !== sessionId)) return;
  activeRealtimeAsr.client.close();
  activeRealtimeAsr = null;
}

function beginPaidHeartbeat(lease: PaidLease, balanceSeconds: number): void {
  if (lease.timer) return;
  const scheduleExpiry = (seconds: number) => {
    if (lease.expiryTimer) clearTimeout(lease.expiryTimer);
    lease.expiryTimer = setTimeout(() => {
      if (activePaidLease === lease) {
        cancelAllAnswers();
        mainWindow?.webContents.send('coach:entitlementExpired', '已用完购买的面试时长，本场练习即将结束');
      }
    }, Math.max(1000, seconds * 1000));
  };
  scheduleExpiry(balanceSeconds);
  lease.timer = setInterval(async () => {
    if (activePaidLease !== lease) return;
    try {
      const result = await heartbeatBillingLease(lease.id);
      if (activePaidLease !== lease) return;
      lease.failures = 0;
      mainWindow?.webContents.send('coach:billingBalanceChanged', result.account.balanceSeconds);
      if (result.lease.status === 'active') { scheduleExpiry(result.account.balanceSeconds); return; }
      cancelAllAnswers();
      mainWindow?.webContents.send('coach:entitlementExpired', '已用完购买的面试时长，本场练习即将结束');
    } catch (error) {
      if (activePaidLease !== lease) return;
      lease.failures += 1;
      if (lease.failures < 2) return;
      cancelAllAnswers();
      mainWindow?.webContents.send('coach:entitlementExpired', '无法确认剩余时长，本场练习即将结束');
      console.warn('Paid interview heartbeat failed:', error);
    }
    if (lease.timer) clearInterval(lease.timer);
    if (lease.expiryTimer) clearTimeout(lease.expiryTimer);
  }, 15_000);
}

async function finishPaidHeartbeat(sessionId: string): Promise<boolean> {
  const pending = leaseFinalizations.get(sessionId);
  if (pending) return pending;
  const lease = activePaidLease;
  if (!lease || lease.sessionId !== sessionId) return true;
  activePaidLease = null;
  if (lease.timer) clearInterval(lease.timer);
  if (lease.expiryTimer) clearTimeout(lease.expiryTimer);
  const finalization = (async () => {
    try {
      const result = await endBillingLease(lease.id);
      assertProfileScope();
      mainWindow?.webContents.send('coach:billingBalanceChanged', result.account.balanceSeconds);
      return true;
    } catch { return false; }
  })();
  leaseFinalizations.set(sessionId, finalization);
  try { return await finalization; }
  finally { if (leaseFinalizations.get(sessionId) === finalization) leaseFinalizations.delete(sessionId); }
}

function xfyunCredentials(): Omit<XfyunAsrConfig, 'sessionId'> {
  const settings = getSettings();
  const accessKeySecret = getApiKey('xfyunSecret');
  if (!settings.xfyunAppId.trim() || !settings.xfyunAccessKeyId.trim() || !accessKeySecret) {
    throw new Error('请先在设置中保存讯飞 AppID、AccessKeyId 和 AccessKeySecret');
  }
  return {
    appId: settings.xfyunAppId,
    accessKeyId: settings.xfyunAccessKeyId,
    accessKeySecret,
    language: settings.language,
  };
}

function interviewAsrConfig(sessionId: string): XfyunAsrConfig {
  if (!billingConfigured()) return { ...xfyunCredentials(), sessionId };
  const proxy = paidAsrProxy();
  return { sessionId, appId: 'server', accessKeyId: 'server', accessKeySecret: 'server',
    proxyUrl: proxy.url, proxyProtocols: proxy.protocols, language: getSettings().language };
}

function settleAnswer(answer: ActiveAnswer, event: PracticeAnswerEvent): void {
  if (answer.settled) return;
  answer.settled = true;
  if (activeAnswers.get(answer.sessionId) === answer) activeAnswers.delete(answer.sessionId);
  emitAnswer(event);
}

function cancelAnswer(answer: ActiveAnswer): void {
  if (answer.settled) return;
  answer.controller.abort();
  settleAnswer(answer, { requestId: answer.requestId, sessionId: answer.sessionId, type: 'cancelled' });
}

function cancelAllAnswers(): void {
  for (const answer of activeAnswers.values()) cancelAnswer(answer);
}

async function runAnswer(answer: ActiveAnswer, session: Session, question: string, context: string | undefined, mode: PracticeAnswerMode, useKnowledge = false): Promise<void> {
  if (answer.settled) return;
  const { requestId, sessionId } = answer;
  answerWindowController?.setQuestion(sessionId, question);
  if (getSettings().answerWindowAutoOpen) {
    void answerWindowController?.open({ sessionId, question }).catch((error: unknown) => {
      console.warn('Unable to open answer window:', error);
    });
  }
  emitAnswer({ requestId, sessionId, type: 'start' }, mode);
  try {
    const text = await streamPracticeAnswer(session, question, context, mode, answer.controller.signal, (part) => {
      if (!answer.settled && !answer.controller.signal.aborted) {
        emitAnswer({ requestId, sessionId, type: 'delta', text: part });
      }
    }, useKnowledge && mode === 'resume' ? knowledgeContext(question) : '');
    persistAnswer(answer, question, text, mode);
    settleAnswer(answer, { requestId, sessionId, type: 'done', text });
  } catch (error) {
    if (answer.settled) return;
    const message = error instanceof Error ? error.message : '模型请求失败';
    settleAnswer(answer, { requestId, sessionId, type: 'error', message });
  }
}

async function runVisionAnswer(answer: ActiveAnswer, session: Session, mode: VisionAnswerMode, prompt: string | undefined): Promise<void> {
  if (answer.settled) return;
  const { requestId, sessionId } = answer;
  const question = prompt?.trim() || (mode === 'deep' ? '深度分析截图中的题目' : '解答截图中的题目');
  answerWindowController?.setQuestion(sessionId, question);
  emitAnswer({ requestId, sessionId, type: 'start' });
  try {
    const windows = [mainWindow, teleprompterWindow, answerWindowController?.getWindow()]
      .filter((window): window is BrowserWindow => Boolean(window && !window.isDestroyed()));
    const screenshot = await captureVisionScreenshot(windows, answer.controller.signal);
    if (answer.settled) return;
    if (getSettings().answerWindowAutoOpen) {
      void answerWindowController?.open({ sessionId, question }).catch((error: unknown) => {
        console.warn('Unable to open answer window:', error);
      });
    }
    const text = await streamVisionAnswer(screenshot, session.position, prompt, mode, answer.controller.signal, (part) => {
      if (!answer.settled && !answer.controller.signal.aborted) {
        emitAnswer({ requestId, sessionId, type: 'delta', text: part });
      }
    });
    persistAnswer(answer, question, text, mode === 'deep' ? 'vision-deep' : 'vision-standard');
    settleAnswer(answer, { requestId, sessionId, type: 'done', text });
  } catch (error) {
    if (answer.settled) return;
    settleAnswer(answer, {
      requestId, sessionId, type: 'error',
      message: error instanceof Error ? error.message : '截图问答失败',
    });
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function publishCaptureProtectionStatus(): void {
  const requested = getSettings().contentProtection;
  const results = [
    mainProtectionResult,
    ...(teleprompterWindow && !teleprompterWindow.isDestroyed() ? [teleprompterProtectionResult] : []),
    ...(answerWindowController?.getWindow() ? [answerWindowController.getProtectionStatus()] : []),
  ];
  captureProtection = {
    supported: captureProtectionSupported,
    enabled: captureProtectionSupported && results.every((result) => result.enabled),
    error: captureProtectionSupported
      ? results.find((result) => result.error)?.error || (results.every((result) => result.enabled === requested) ? null : 'Windows 未确认窗口采集保护状态')
      : null,
  };
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('coach:captureProtectionChanged', captureProtection);
  }
}

function applyCaptureProtection(window: BrowserWindow, primary = false): boolean {
  const requested = getSettings().contentProtection;
  let result: WindowProtectionResult = { enabled: false, error: null };
  if (captureProtectionSupported) {
    try {
      window.setContentProtection(requested);
      const enabled = window.isContentProtected();
      result = { enabled, error: enabled === requested ? null : 'Windows 未确认窗口采集保护状态' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { enabled: false, error: message };
      console.warn('Unable to apply Windows capture protection:', message);
    }
  }
  if (primary) mainProtectionResult = result;
  else teleprompterProtectionResult = result;
  publishCaptureProtectionStatus();
  return result.enabled;
}

function applyCaptureProtectionToWindows(): void {
  if (mainWindow && !mainWindow.isDestroyed()) applyCaptureProtection(mainWindow, true);
  if (teleprompterWindow && !teleprompterWindow.isDestroyed()) {
    const protectedFromCapture = applyCaptureProtection(teleprompterWindow);
    if (getSettings().contentProtection && !protectedFromCapture) teleprompterWindow.hide();
  }
  answerWindowController?.updateSettings();
  publishCaptureProtectionStatus();
}

function reportHtml(session: Session, report: Report): string {
  const fillers = Object.entries(report.metrics.fillerCounts).map(([name, count]) => `${escapeHtml(name)} ${count} 次`).join('、') || '未检出';
  const list = (items: string[]) => items.length ? `<ol>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ol>` : '<p>暂无</p>';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(session.title)} - 面试复盘</title><style>
    @page{size:A4;margin:18mm}body{font:14px/1.7 "Microsoft YaHei",sans-serif;color:#2e252a;max-width:850px;margin:0 auto;padding:28px}h1{font-size:26px;margin:0 0 6px}h2{font-size:18px;border-bottom:1px solid #e8dfe3;padding-bottom:6px;margin-top:28px}header{border-bottom:3px solid #be0f2d;padding-bottom:18px}small{color:#746b70}.metrics{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin:20px 0}.metric{border:1px solid #e8dfe3;padding:12px}.metric strong{display:block;font-size:19px;color:#be0f2d}li{margin:8px 0}p{white-space:pre-wrap}</style></head><body>
    <header><h1>${escapeHtml(session.title)}</h1><small>${escapeHtml(session.position || '通用岗位')} · ${new Date(session.startedAt).toLocaleString('zh-CN')}</small></header>
    <h2>本场概览</h2>${report.notice ? '<p>' + escapeHtml(report.notice) + '</p>' : ''}<p>${escapeHtml(report.summary)}</p>
    <div class="metrics"><div class="metric">语速<strong>${report.metrics.speakingRate} 字/分</strong></div><div class="metric">长停顿<strong>${report.metrics.longPauses} 处</strong></div><div class="metric">回答结构<strong>${report.metrics.structureScore ?? '待分析'}</strong></div><div class="metric">关键词覆盖<strong>${report.metrics.coverageScore ?? '待分析'}</strong></div></div>
    <p>口头禅：${fillers}</p><h2>问题清单</h2>${list(report.questions)}<h2>做得好的地方</h2>${list(report.strengths)}<h2>下一次可以改进</h2>${list(report.improvements)}
    ${session.answers?.length ? '<h2>本场回答建议</h2>' + session.answers.map(item => '<h3>' + escapeHtml(item.question) + '</h3><p>' + escapeHtml(item.text) + '</p>').join('') : ''}
    </body></html>`;
}

function teleprompterHtml(cards: Card[]): string {
  const items = cards.map((card) => `<section><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.body)}</p></section>`).join('');
  const protectionLabel = getSettings().contentProtection ? '请不要在采集画面里包含我' : '窗口保护已关闭';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>要点提词器</title><style>body{margin:0;background:#f8f6f7;color:#2e252a;font:17px/1.7 "Microsoft YaHei",sans-serif}header{position:sticky;top:0;display:flex;align-items:center;justify-content:space-between;gap:12px;background:#be0f2d;color:white;padding:10px 20px;font-size:15px}.capture-label{font-size:10px;line-height:1.25;text-align:right}main{padding:12px 20px 28px}section{padding:16px 0;border-bottom:1px solid #e8dfe3}h2{font-size:18px;margin:0 0 8px}p{white-space:pre-wrap;margin:0}</style></head><body><header><span>练习要点</span><span class="capture-label">${protectionLabel}</span></header><main>${items || '<p>暂无要点卡片</p>'}</main></body></html>`;
}

async function refreshTeleprompter(): Promise<void> {
  if (teleprompterWindow && !teleprompterWindow.isDestroyed()) {
    await teleprompterWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(teleprompterHtml(listCards()))}`);
  }
}

async function openTeleprompter(): Promise<void> {
  if (teleprompterWindow && !teleprompterWindow.isDestroyed()) {
    teleprompterWindow.show();
    const protectedFromCapture = applyCaptureProtection(teleprompterWindow);
    if (getSettings().contentProtection && !protectedFromCapture) {
      teleprompterWindow.hide();
      throw new Error('要点窗口未能启用采集保护，已阻止显示');
    }
    teleprompterWindow.focus();
    return;
  }
  const window = new BrowserWindow({
    width: 420,
    height: 620,
    minWidth: 320,
    minHeight: 300,
    show: false,
    title: '要点提词器',
    alwaysOnTop: true,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, javascript: false },
  });
  teleprompterWindow = window;
  applyCaptureProtection(window);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const reapplyOnShow = () => {
    const protectedFromCapture = applyCaptureProtection(window);
    if (getSettings().contentProtection && !protectedFromCapture) window.hide();
  };
  window.on('show', reapplyOnShow);
  window.on('restore', reapplyOnShow);
  window.on('closed', () => {
    if (teleprompterWindow === window) {
      teleprompterWindow = null;
      teleprompterProtectionResult = { enabled: false, error: null };
      publishCaptureProtectionStatus();
    }
  });
  try {
    await refreshTeleprompter();
    if (window.isDestroyed()) return;
    window.show();
    if (getSettings().contentProtection && !applyCaptureProtection(window)) {
      window.hide();
      throw new Error('要点窗口未能启用采集保护，已阻止显示');
    }
    window.focus();
  } catch (error) {
    if (!window.isDestroyed() && !window.isVisible()) window.destroy();
    throw error;
  }
}

async function importResume(): Promise<ReturnType<typeof getResume>> {
  const result = await dialog.showOpenDialog(mainWindow!, {
    title: '导入 PDF 简历',
    properties: ['openFile'],
    filters: [{ name: 'PDF 文件', extensions: ['pdf'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const file = result.filePaths[0];
  if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error('简历 PDF 不能超过 4 MB');
  const buffer = await readFile(file);
  const parsed = await pdfParse(buffer);
  const text = parsed.text.replace(/\r/g, '').trim();
  if (!text) throw new Error('未能提取简历文本，请使用文字版 PDF');
  return saveResume(file.split(/[\\/]/).pop() || 'resume.pdf', text, extractResumeProfile(text));
}

async function exportReport(input: { sessionId: string; format: 'html' | 'pdf' }): Promise<string | null> {
  const current = getSession(input.sessionId);
  if (!current?.report) throw new Error('请先生成复盘报告');
  const ext = input.format;
  const filename = `${current.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || '面试复盘'}.${ext}`;
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: '导出复盘报告',
    defaultPath: filename,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (result.canceled || !result.filePath) return null;
  assertProfileScope();
  const html = reportHtml(current, current.report);
  if (ext === 'html') {
    await writeFile(result.filePath, html, 'utf8');
  } else {
    const printer = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false, javascript: false } });
    try {
      await printer.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      const pdf = await printer.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
      assertProfileScope();
      await writeFile(result.filePath, pdf);
    } finally {
      printer.destroy();
    }
  }
  return result.filePath;
}

function attachAnswerKeys(id: string) {
  if (process.platform === 'win32') {
    try {
      stopAnswerHotkeys = startAnswerHotkeys(
        (mode) => {
          if (activeSessionId === id && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('coach:answerShortcutEvent', { type: 'trigger', mode });
          }
        },
        (message) => {
          if (activeSessionId === id && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('coach:answerShortcutEvent', { type: 'error', message });
          }
        },
      );
    } catch (error) {
      console.warn('Unable to start answer hotkeys:', error);
    }
  }
}

async function startAsr(sessionId: string): Promise<void> {
  const credentials = interviewAsrConfig(sessionId);
  closeRealtimeAsr();
  const client = createXfyunAsrSession(credentials, (event) => emitRealtimeAsr(sessionId, event));
  activeRealtimeAsr = { sessionId, client };
  try {
    await client.start();
  } catch (error) {
    if (activeRealtimeAsr?.client === client) activeRealtimeAsr = null;
    client.close();
    throw error;
  }
}

async function stopAsr(sessionId: string): Promise<void> {
  const current = activeRealtimeAsr;
  if (!current || current.sessionId !== sessionId) return;
  try {
    await current.client.finish();
  } finally {
    current.client.close();
    if (activeRealtimeAsr === current) activeRealtimeAsr = null;
  }
}

async function reserveFor(id: string): Promise<void> {
  if (!billingConfigured()) return;
  const { lease } = await startBillingLease(getSettings().llmProviderMode);
  assertProfileScope();
  activePaidLease = { id: lease.id, sessionId: id, timer: null, expiryTimer: null, failures: 0 };
}

async function endMockVoice(id: string): Promise<{ billingConfirmed: boolean; transcriptionConfirmed: boolean }> {
  if (voiceId !== id) return { billingConfirmed: true, transcriptionConfirmed: true };
  if (voiceLimit) clearTimeout(voiceLimit);
  voiceLimit = undefined;
  const billingSettlement = finishPaidHeartbeat(id);
  let transcriptionConfirmed = true;
  try { await stopAsr(id); }
  catch { transcriptionConfirmed = false; closeRealtimeAsr(id); }
  finally { if (voiceId === id) voiceId = null; }
  return { billingConfirmed: await billingSettlement, transcriptionConfirmed };
}

async function beginMockVoice(id: string) {
  if (voiceId || activeSessionId || preparingCapture) throw new Error('请先结束其他录音');
  voiceId = id;
  try {
    await reserveFor(id);
    if (voiceId !== id) throw new Error('语音输入已取消');
    await startAsr(id);
    assertProfileScope();
    if (voiceId !== id) throw new Error('语音输入已取消');
    voiceLimit = setTimeout(() => {
      if (voiceId === id) {
        mainWindow?.webContents.send('coach:entitlementExpired', '已达到单次语音输入上限');
        void endMockVoice(id);
      }
    }, 135000);
  } catch (error) {
    closeRealtimeAsr(id);
    await finishPaidHeartbeat(id);
    if (voiceId === id) voiceId = null;
    throw error;
  }
}

function persistAnswer(answer: ActiveAnswer, question: string, text: string, mode: 'standard' | 'resume' | 'vision-standard' | 'vision-deep') {
  if (answer.settled || answer.controller.signal.aborted) return;
  assertProfileScope();
  saveAnswer(answer.sessionId, {id: answer.requestId, question, mode, text, createdAt: Date.now()});
}

function registerHandlers(): void {
  register('coach:listMocks', z.undefined(), listMocks);
  register('coach:startMock', mockConfigSchema, startMock);
  register('coach:submitMock', submissionSchema, submitMock);
  register('coach:finishMock', idSchema, finishMock);
  register('coach:deleteMock', idSchema, deleteMock);
  register('coach:beginMockVoice', idSchema, beginMockVoice);
  register('coach:endMockVoice', idSchema, endMockVoice);
  register('coach:listKnowledge', z.undefined(), listKnowledge);
  register('coach:importKnowledge', z.undefined(), importKnowledge);
  register('coach:deleteKnowledge', idSchema, deleteKnowledge);
  register('coach:saveKnowledge', z.object({
    id: idSchema.optional(), kind: z.enum(['document', 'experience']),
    title: z.string().trim().min(1).max(320), body: z.string().trim().min(1).max(40000),
  }).strict(), saveKnowledge);
  register('coach:listModelProfiles', z.undefined(), listModelProfiles);
  register('coach:saveModelProfile', z.string().trim().min(1).max(80), saveModelProfile);
  register('coach:deleteModelProfile', idSchema, deleteModelProfile);
  register('coach:applyModelProfile', idSchema, id => {
    if (activeSessionId || voiceId || imageRequests.size || preparingCapture) throw new Error('结束当前练习后再切换模型');
    return applyModelProfile(id);
  });
  register('coach:importQuestions', z.object({
    position: z.string().trim().min(1).max(120), questions: z.array(z.string().trim().min(1).max(1000)).min(1).max(80),
  }).strict(), ({position,questions}) => saveQuestionSet(position,
    [...new Set(questions)].map(question => ({id:randomUUID(), question, category:'导入题目', followUps:[]}))));
  register('coach:solveImages', z.object({
    requestId: idSchema, images: z.array(z.string().min(16).max(2100000)).min(1).max(4), prompt: z.string().max(2000), deep: z.boolean(),
  }).strict(), async ({ requestId, ...input }) => {
    if (imageRequests.size) throw new Error('已有图片正在分析，请稍后再试');
    const controller = new AbortController();
    imageRequests.set(requestId,controller);
    try { return await solveImages(input,controller.signal); }
    finally { imageRequests.delete(requestId); }
  });
  register('coach:cancelImages', idSchema, id => { imageRequests.get(id)?.abort(); });
  const email = z.string().trim().max(254).email();
  const password = z.string().max(256).refine(value => [...value].length >= 10 && [...value].length <= 128 && Boolean(value.trim()));
  const challenge = z.object({ email, challengeId: z.string().regex(/^[A-Za-z0-9_-]{32}$/), code: z.string().regex(/^\d{6}$/) });
  registerAuth('coach:requestEmailCode', z.object({ email, purpose: z.enum(['register', 'reset_password']) }).strict(), requestEmailCode);
  registerAuth('coach:loginEmailAccount', z.object({ email, password }).strict(), loginEmailAccount);
  registerAuth('coach:registerEmailAccount', challenge.extend({ password, nickname: z.string().max(80).optional() }).strict(), registerEmailAccount);
  registerAuth('coach:resetEmailPassword', challenge.extend({ newPassword: password }).strict(), resetEmailPassword);
  register('coach:getBillingMode', z.undefined(), billingConfigured);
  register('coach:getAccountStatus', z.undefined(), accountStatus);
  register('coach:beginWechatLogin', z.undefined(), () => {
    if (activeSessionId || !profileLocked()) throw new Error('请先退出当前账号');
    return beginWechatLogin();
  });
  register('coach:pollWechatLogin', z.string().regex(/^[0-9a-f-]{72}$/), pollWechatLogin);
  register('coach:loginDevAccount', z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), name => {
    if (activeSessionId || !profileLocked()) throw new Error('请先退出当前账号');
    return loginDevAccount(name);
  });
  register('coach:creditDevMinutes', z.union([z.literal(30), z.literal(60), z.literal(120)]), creditDevMinutes);
  register('coach:logoutWechat', z.undefined(), logoutAccount);
  register('coach:logoutAccount', z.undefined(), logoutAccount);
  register('coach:importLegacyProfile', z.undefined(), async () => {
    if (profileTransition || profileLocked() || activeSessionId) throw new Error('请先登录并结束当前操作');
    profileTransition = true;
    try {
      await importLegacyProfile();
      applyCaptureProtectionToWindows();
      return bootstrapData();
    } finally { profileTransition = false; }
  });
  register('coach:getBenefits', z.undefined(), () => benefits());
  register('coach:redeemBenefit', z.string().trim().min(1).max(128), code => benefits('redeem', code));
  register('coach:acceptInvite', z.string().trim().min(1).max(128), code => benefits('invite', code));
  register('coach:getBillingPlans', z.undefined(), billingPlans);
  register('coach:openPurchasePolicy', z.object({ kind: z.enum(['terms', 'privacy', 'refund']),
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    ({ kind, expectedDigest }) => openPurchasePolicy(kind, expectedDigest));
  register('coach:listBillingOrders', z.string().max(200).optional(), listBillingOrders);
  register('coach:createBillingOrder', z.object({ planId: z.string().max(40), expectedMinutes: z.number().int().positive(),
    expectedAmountFen: z.number().int().positive(), acceptedPolicyVersion: z.string().max(64),
    acceptedPolicyDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), createBillingOrder);
  register('coach:getBillingOrderStatus', z.string().regex(/^[A-Za-z0-9]{5,80}$/), billingOrderStatus);
  register('coach:getBillingOrderQr', z.string().regex(/^[A-Za-z0-9]{5,80}$/), billingOrderQr);
  register('coach:getBootstrap', z.undefined(), bootstrapData);
  register('coach:updateSettings', settingsSchema, async (input) => {
    if (input.vocabulary) input.vocabulary = normalizeVocabulary(input.vocabulary);
    const next = updateSettings(input as Partial<Settings>);
    if (Object.prototype.hasOwnProperty.call(input, 'contentProtection')) {
      applyCaptureProtectionToWindows();
      await refreshTeleprompter().catch((error: unknown) => {
        console.warn('Unable to refresh teleprompter label:', error);
      });
    } else if (Object.prototype.hasOwnProperty.call(input, 'answerWindowDisplay')) {
      answerWindowController?.updateSettings();
    }
    return next;
  });
  register('coach:setApiKey', z.object({ kind: z.enum(['asr', 'realtimeAsr', 'xfyunSecret', 'llm']), value: z.string().max(4096) }).strict(), ({ kind, value }) => setApiKey(kind, value));
  register('coach:createSession', z.object({ title: z.string().trim().min(1).max(120), position: z.string().trim().max(120), jobRequirements: z.string().trim().max(8000).optional(), mode: z.enum(['mock', 'practice']) }).strict(), async (input) => {
    if (activeSessionId || voiceId || preparingCapture) throw new Error('请先结束当前练习');
    preparingCapture = true;
    try {
      const paidLease = billingConfigured() ? await startBillingLease(getSettings().llmProviderMode) : null;
      assertProfileScope();
      let created: Session;
      try { created = createSession(input); }
      catch (error) {
        if (paidLease) await endBillingLease(paidLease.lease.id).catch(() => undefined);
        throw error;
      }
      activeSessionId = created.id;
      paused = false;
      recordingSegments.set(created.id, 0);
      if (paidLease) activePaidLease = { id: paidLease.lease.id, sessionId: created.id, timer: null, expiryTimer: null, failures: 0 };
      attachAnswerKeys(created.id);
      return created;
    } finally { preparingCapture = false; }
  });
  register('coach:pauseCapture', idSchema, async id => {
    if (activeSessionId !== id || preparingCapture) throw new Error('当前会话不能暂停');
    if (paused) return pauseConfirmed;
    paused = true;
    pauseConfirmed = false;
    stopAnswerHotkeys?.();
    stopAnswerHotkeys = null;
    cancelAllAnswers();
    answerWindowController?.close();
    pauseConfirmed = await finishPaidHeartbeat(id);
    return pauseConfirmed;
  });
  register('coach:resumeCapture', idSchema, async id => {
    if (activeSessionId !== id || !paused || preparingCapture || activePaidLease || activeRealtimeAsr) throw new Error('请等待暂停完成');
    preparingCapture = true;
    try {
      await reserveFor(id);
      if (activeSessionId !== id) {
        await finishPaidHeartbeat(id);
        throw new Error('练习已结束');
      }
      recordingSegments.set(id, (recordingSegments.get(id) ?? 0) + 1);
      paused = false;
      attachAnswerKeys(id);
    } finally { preparingCapture = false; }
  });
  register('coach:releaseCapture', idSchema, async (id) => {
    if (activeSessionId && activeSessionId !== id) throw new Error('当前录音会话不匹配');
    if (!getSession(id)) throw new Error('会话不存在');
    stopAnswerHotkeys?.();
    stopAnswerHotkeys = null;
    closingSessionId = id;
    activeSessionId = null;
    const answer = activeAnswers.get(id);
    if (answer) cancelAnswer(answer);
    return await finishPaidHeartbeat(id);
  });
  register('coach:completeCaptureRelease', idSchema, id => {
    if (closingSessionId === id) closingSessionId = null;
  });
  register('coach:activatePaidInterview', idSchema, async (id) => {
    if (!billingConfigured()) return;
    const lease = activePaidLease;
    if ((activeSessionId !== id && voiceId !== id) || !lease || lease.sessionId !== id) throw new Error('当前面试计时会话不匹配');
    const activated = await activateBillingLease(lease.id);
    if (activePaidLease !== lease || activated.lease.status !== 'active') throw new Error('面试计时未能开始');
    beginPaidHeartbeat(lease, activated.account.balanceSeconds);
    mainWindow?.webContents.send('coach:billingBalanceChanged', activated.account.balanceSeconds);
  });
  register('coach:finishSession', z.object({ id: idSchema, activeMs: z.number().finite().nonnegative().optional() }).strict(), ({id, activeMs}) => {
    if (activeSessionId === id) throw new Error('请先停止录音并保存音频');
    const finished = finishSession(id, activeMs === undefined ? undefined : Math.round(activeMs));
    recordingSegments.delete(id);
    closeRealtimeAsr(id);
    const answer = activeAnswers.get(id);
    if (answer) cancelAnswer(answer);
    return finished;
  });
  register('coach:getSession', idSchema, getSession);
  register('coach:listSessions', z.undefined(), listSessions);
  register('coach:deleteSession', idSchema, (id) => {
    if (activeSessionId === id) throw new Error('请先停止录音再删除会话');
    recordingSegments.delete(id);
    const deleted = deleteSession(id);
    closeRealtimeAsr(id);
    const answer = activeAnswers.get(id);
    if (answer) cancelAnswer(answer);
    return deleted;
  });
  register('coach:appendUtterance', z.object({ sessionId: idSchema, role: roleSchema, content: z.string().trim().min(1).max(5000), startMs: z.number().int().nonnegative(), endMs: z.number().int().nonnegative() }).strict().refine((v) => v.endMs >= v.startMs), appendUtterance);
  register('coach:updateUtterance', z.object({ id: idSchema, content: z.string().trim().min(1).max(5000) }).strict(), updateUtterance);
  register('coach:deleteUtterance', idSchema, deleteUtterance);
  register('coach:appendRecordingChunk', recordingIdentitySchema.extend({ bytesBase64: z.string().min(1).max(1_400_000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict(), data => appendRecordingChunk({ ...data, part: recordingSegments.get(data.sessionId) }));
  register('coach:openRecording', recordingIdentitySchema.extend({part:z.number().int().nonnegative().optional()}), async ({ sessionId, role, part }) => {
    if (!getSession(sessionId)) throw new Error('会话不存在');
    const file = recordingPath(sessionId, role, part);
    if (!existsSync(file)) throw new Error('该声道没有录音');
    const message = await shell.openPath(file);
    if (message) throw new Error(message);
  });
  register('coach:transcribeAudio', z.object({ wavBase64: z.string().min(1).max(35_000_000), role: roleSchema,
    purpose: z.enum(['interview', 'test']).optional() }).strict(), async ({ wavBase64, role, purpose }) => {
    const proxy = billingConfigured() ? paidAsrProxy(purpose ?? 'interview') : null;
    const config = proxy ? { appId: 'server', accessKeyId: 'server', accessKeySecret: 'server',
      language: getSettings().language, proxyUrl: proxy.url, proxyProtocols: proxy.protocols } : interviewAsrConfig(randomUUID());
    const result = await transcribeXfyunWav(wavBase64, config, role);
    return { text: correctVocabulary(result.text, getSettings().vocabulary ?? []).slice(0,5000) };
  });
  register('coach:startRealtimeAsr', idSchema, async (id) => {
    if (activeSessionId !== id || paused) throw new Error('当前录音会话不匹配');
    await startAsr(id);
  });
  register('coach:sendRealtimeAsrPacket', recordingIdentitySchema.pick({ sessionId: true }).extend({
    packet: z.object({
      role: roleSchema,
      sequence: z.number().int().nonnegative(),
      startMs: z.number().nonnegative(),
      endMs: z.number().positive(),
      sampleRate: z.literal(16000),
      bytesBase64: z.string().min(1).max(5000),
    }).strict(),
  }).strict(), ({ sessionId, packet }) => {
    if (activeRealtimeAsr?.sessionId !== sessionId) return false;
    return activeRealtimeAsr.client.sendPacket(packet);
  });
  register('coach:stopRealtimeAsr', idSchema, stopAsr);
  register('coach:cancelRealtimeAsr', idSchema, (sessionId) => closeRealtimeAsr(sessionId));
  register('coach:testRealtimeAsr', z.undefined(), async () => {
    const proxy = billingConfigured() ? paidAsrProxy('test') : null;
    const credentials = proxy ? { appId: 'server', accessKeyId: 'server', accessKeySecret: 'server',
      language: getSettings().language, proxyUrl: proxy.url, proxyProtocols: proxy.protocols } : xfyunCredentials();
    const client = createXfyunAsrSession({ ...credentials, sessionId: randomUUID() }, () => undefined);
    try {
      await client.start();
      await client.finish({ drainMs: 1000 });
    } finally {
      client.close();
    }
  });
  register('coach:testOwnModel', z.enum(['stream','vision','effort']), testOwnModel);
  register('coach:testLlm', z.undefined(), testLlm);
  register('coach:startPracticeAnswer', z.object({
    sessionId: idSchema,
    question: z.string().trim().min(1).max(2000),
    context: z.string().trim().max(2000).optional(),
    mode: z.enum(['standard', 'resume']).optional(),
    useKnowledge: z.boolean().optional(),
  }).strict(), ({ sessionId, question, context, mode, useKnowledge }) => {
    const current = getSession(sessionId);
    if (paused || activeSessionId !== sessionId || !current || current.endedAt !== null) throw new Error('当前练习未在录音');
    const previous = activeAnswers.get(sessionId);
    if (previous) cancelAnswer(previous);
    const answer: ActiveAnswer = { requestId: randomUUID(), sessionId, controller: new AbortController(), settled: false };
    activeAnswers.set(sessionId, answer);
    setImmediate(() => { void runAnswer(answer, current, question, context, mode ?? 'standard', useKnowledge); });
    return { requestId: answer.requestId };
  });
  register('coach:startVisionAnswer', z.object({
    sessionId: idSchema,
    mode: z.enum(['standard', 'deep']),
    prompt: z.string().trim().max(2000).optional(),
  }).strict(), ({ sessionId, mode, prompt }) => {
    const current = getSession(sessionId);
    if (paused || activeSessionId !== sessionId || !current || current.endedAt !== null) throw new Error('当前练习未在录音');
    const previous = activeAnswers.get(sessionId);
    if (previous) cancelAnswer(previous);
    const answer: ActiveAnswer = { requestId: randomUUID(), sessionId, controller: new AbortController(), settled: false };
    activeAnswers.set(sessionId, answer);
    setImmediate(() => { void runVisionAnswer(answer, current, mode, prompt); });
    return { requestId: answer.requestId };
  });
  register('coach:openAnswerWindow', z.object({ sessionId: idSchema, question: z.string().max(2000) }).strict(), async ({ sessionId, question }) => {
    const current = getSession(sessionId);
    if (paused || activeSessionId !== sessionId || !current || current.endedAt !== null) throw new Error('当前练习未在录音');
    if (!answerWindowController) throw new Error('答案窗口尚未初始化');
    await answerWindowController.open({ sessionId, question });
    publishCaptureProtectionStatus();
  });
  register('coach:cancelPracticeAnswer', idSchema, (requestId) => {
    const answer = [...activeAnswers.values()].find((item) => item.requestId === requestId);
    if (answer) cancelAnswer(answer);
  });
  register('coach:generateQuestions', z.object({ position: z.string().max(120) }).strict(), async ({ position }) => {
    const questions = await generateQuestions(position);
    saveQuestionSet(position, questions);
    return questions;
  });
  register('coach:listQuestionSets', z.undefined(), listQuestionSets);
  register('coach:deleteQuestionSet', idSchema, deleteQuestionSet);
  register('coach:generateReport', idSchema, async (id) => {
    const current = getSession(id);
    if (!current) throw new Error('会话不存在');
    const source = JSON.stringify(current.utterances);
    const report = await generateReport(current);
    const latest = getSession(id);
    if (!latest || JSON.stringify(latest.utterances) !== source) {
      throw new Error('转写在生成报告期间发生变化，请重新生成');
    }
    saveReport(id, report);
    return report;
  });
  register('coach:importResume', z.undefined(), importResume);
  register('coach:saveCard', z.object({ id: idSchema.optional(), title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(10000) }).strict(), async (input) => {
    const card = saveCard(input);
    await refreshTeleprompter();
    return card;
  });
  register('coach:deleteCard', idSchema, async (id) => {
    deleteCard(id);
    await refreshTeleprompter();
  });
  register('coach:openTeleprompter', z.undefined(), openTeleprompter);
  register('coach:exportReport', z.object({ sessionId: idSchema, format: z.enum(['html', 'pdf']) }).strict(), exportReport);
}

function recoverInterruptedSession(id: string | null): void {
  if (!id || activeSessionId !== id) return;
  activeSessionId = null;
  closingSessionId = id;
  paused = false;
  stopAnswerHotkeys?.();
  stopAnswerHotkeys = null;
  cancelAllAnswers();
  closeRealtimeAsr(id);
  recordingSegments.delete(id);
  try { finishSession(id); } catch { /* The session may already have ended. */ }
  void finishPaidHeartbeat(id).finally(() => {
    if (closingSessionId === id) closingSessionId = null;
  });
}

function forceQuitSafely(): Promise<void> {
  if (forcedQuitPromise) return forcedQuitPromise;
  forcedQuitRequested = true;
  const window = mainWindow;
  if (window && !window.isDestroyed()) window.destroy();
  answerWindowController?.dispose();
  teleprompterWindow?.destroy();
  teleprompterWindow = null;
  forcedQuitPromise = (async () => {
    const sessionId = activeSessionId ?? closingSessionId;
    const mockVoiceId = voiceId;
    if (sessionId && activeSessionId === sessionId) {
      activeSessionId = null;
      closingSessionId = sessionId;
      paused = false;
      stopAnswerHotkeys?.();
      stopAnswerHotkeys = null;
      cancelAllAnswers();
      closeRealtimeAsr(sessionId);
      recordingSegments.delete(sessionId);
      try { finishSession(sessionId); } catch { /* Preserve any existing record. */ }
    }
    if (mockVoiceId) {
      if (voiceLimit) clearTimeout(voiceLimit);
      voiceLimit = undefined;
      closeRealtimeAsr(mockVoiceId);
      voiceId = null;
    }
    if (mockVoiceId) await finishPaidHeartbeat(mockVoiceId);
    else if (sessionId) {
      if (activeSessionId !== sessionId) {
        closingSessionId = sessionId;
        try { finishSession(sessionId); } catch { /* Preserve any existing record. */ }
      }
      await finishPaidHeartbeat(sessionId);
    }
    if (sessionId && closingSessionId === sessionId) closingSessionId = null;
    forcedQuitReady = true;
    app.quit();
  })().catch(error => {
    console.error('Unable to finish interview shutdown:', error);
    forcedQuitReady = true;
    app.quit();
  });
  return forcedQuitPromise;
}

function createMainWindow(): void {
  const display = screen.getPrimaryDisplay().workArea;
  const window = new BrowserWindow({
    width: Math.min(1380, display.width),
    height: Math.min(900, display.height),
    minWidth: 940,
    minHeight: 640,
    show: false,
    title: 'AI 面试陪练',
    backgroundColor: '#f8f6f7',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  mainWindow = window;
  applyCaptureProtection(window, true);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('did-start-navigation', cancelAllAnswers);
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) recoverInterruptedSession(activeSessionId);
  });
  window.webContents.on('render-process-gone', () => recoverInterruptedSession(activeSessionId));
  window.webContents.on('did-start-navigation', () => {
    for (const controller of imageRequests.values()) controller.abort();
    if (voiceId) void endMockVoice(voiceId);
    else closeRealtimeAsr();
  });
  window.on('close', (event) => {
    if (forcedQuitRequested) return;
    if (!activeSessionId && !voiceId && !closingSessionId) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      buttons: ['返回练习', '强制退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '练习尚未结束',
      message: '请先结束练习并保存录音',
      detail: '强制退出可能丢失最后几秒录音。下次打开软件后仍可在历史记录中结束这场练习。',
    });
    event.preventDefault();
    if (choice !== 0) void forceQuitSafely();
  });
  window.on('show', () => applyCaptureProtection(window, true));
  window.on('restore', () => applyCaptureProtection(window, true));
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    cancelAllAnswers();
    closeRealtimeAsr();
    if (mainWindow === window) mainWindow = null;
  });
  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(rendererFile);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.whenReady().then(() => {
    app.setAppUserModelId('local.interview.coach');
    initializeBillingStorage();
    if (!profileLocked()) database();
    setAccountInvalidationHandler(message => {
      stopLocalAccountResources();
      setImmediate(() => mainWindow?.webContents.send('coach:accountInvalidated', message));
    });
    answerWindowController = createAnswerWindowController({
      getDisplayMode: () => getSettings().answerWindowDisplay,
      getContentProtection: () => getSettings().contentProtection,
      onProtectionChanged: publishCaptureProtectionStatus,
    });
    electronSession.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        callback(sources[0] ? { video: sources[0], audio: 'loopback' } : {});
      } catch {
        callback({});
      }
    }, { useSystemPicker: false });
    registerHandlers();
    createMainWindow();
    app.on('activate', () => { if (!mainWindow) createMainWindow(); });
  }).catch((error) => {
    dialog.showErrorBox('启动失败', error instanceof Error ? error.message : String(error));
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (forcedQuitRequested && !forcedQuitReady) event.preventDefault();
  });
  app.on('will-quit', () => {
    if (voiceId) void finishPaidHeartbeat(voiceId);
    if (activeSessionId) void finishPaidHeartbeat(activeSessionId);
    stopAnswerHotkeys?.();
    closeRealtimeAsr();
    answerWindowController?.dispose();
    closeDatabase();
  });
}
