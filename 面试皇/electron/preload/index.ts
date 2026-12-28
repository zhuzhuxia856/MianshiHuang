import { contextBridge, ipcRenderer } from 'electron';
import type { AnswerShortcutEvent, CaptureProtectionStatus, CoachAPI, PracticeAnswerEvent, RealtimeAsrEvent } from '../../shared/contracts';

const api: CoachAPI = {
  getBillingMode: () => ipcRenderer.invoke('coach:getBillingMode'),
  getAccountStatus: () => ipcRenderer.invoke('coach:getAccountStatus'),
  beginWechatLogin: () => ipcRenderer.invoke('coach:beginWechatLogin'),
  pollWechatLogin: (deviceId) => ipcRenderer.invoke('coach:pollWechatLogin', deviceId),
  loginDevAccount: (name) => ipcRenderer.invoke('coach:loginDevAccount', name),
  creditDevMinutes: (minutes) => ipcRenderer.invoke('coach:creditDevMinutes', minutes),
  logoutWechat: () => ipcRenderer.invoke('coach:logoutWechat'),
  logoutAccount: () => ipcRenderer.invoke('coach:logoutAccount'),
  requestEmailCode: input => ipcRenderer.invoke('coach:requestEmailCode', input),
  registerEmailAccount: input => ipcRenderer.invoke('coach:registerEmailAccount', input),
  loginEmailAccount: input => ipcRenderer.invoke('coach:loginEmailAccount', input),
  resetEmailPassword: input => ipcRenderer.invoke('coach:resetEmailPassword', input),
  importLegacyProfile: () => ipcRenderer.invoke('coach:importLegacyProfile'),
  onAccountInvalidated: listener => {
    const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
    ipcRenderer.on('coach:accountInvalidated', handler);
    return () => ipcRenderer.removeListener('coach:accountInvalidated', handler);
  },
  getBenefits: () => ipcRenderer.invoke('coach:getBenefits'),
  redeemBenefit: code => ipcRenderer.invoke('coach:redeemBenefit', code),
  acceptInvite: code => ipcRenderer.invoke('coach:acceptInvite', code),
  getBillingPlans: () => ipcRenderer.invoke('coach:getBillingPlans'),
  openPurchasePolicy: (kind, expectedDigest) => ipcRenderer.invoke('coach:openPurchasePolicy', { kind, expectedDigest }),
  listBillingOrders: (cursor) => ipcRenderer.invoke('coach:listBillingOrders', cursor),
  createBillingOrder: (input) => ipcRenderer.invoke('coach:createBillingOrder', input),
  getBillingOrderStatus: (orderId) => ipcRenderer.invoke('coach:getBillingOrderStatus', orderId),
  getBillingOrderQr: (orderId) => ipcRenderer.invoke('coach:getBillingOrderQr', orderId),
  onEntitlementExpired: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
    ipcRenderer.on('coach:entitlementExpired', handler);
    return () => ipcRenderer.removeListener('coach:entitlementExpired', handler);
  },
  onBillingBalanceChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, balanceSeconds: number) => listener(balanceSeconds);
    ipcRenderer.on('coach:billingBalanceChanged', handler);
    return () => ipcRenderer.removeListener('coach:billingBalanceChanged', handler);
  },
  getBootstrap: () => ipcRenderer.invoke('coach:getBootstrap'),
  onCaptureProtectionChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, status: CaptureProtectionStatus) => listener(status);
    ipcRenderer.on('coach:captureProtectionChanged', handler);
    return () => ipcRenderer.removeListener('coach:captureProtectionChanged', handler);
  },
  updateSettings: (partial) => ipcRenderer.invoke('coach:updateSettings', partial),
  setApiKey: (kind, value) => ipcRenderer.invoke('coach:setApiKey', { kind, value }),
  createSession: (input) => ipcRenderer.invoke('coach:createSession', input),
  activatePaidInterview: (id) => ipcRenderer.invoke('coach:activatePaidInterview', id),
  releaseCapture: (id) => ipcRenderer.invoke('coach:releaseCapture', id),
  completeCaptureRelease: (id) => ipcRenderer.invoke('coach:completeCaptureRelease', id),
  finishSession: (id, activeMs) => ipcRenderer.invoke('coach:finishSession', { id, activeMs }),
  pauseCapture: id => ipcRenderer.invoke('coach:pauseCapture', id),
  resumeCapture: id => ipcRenderer.invoke('coach:resumeCapture', id),
  beginMockVoice: id => ipcRenderer.invoke('coach:beginMockVoice', id),
  endMockVoice: id => ipcRenderer.invoke('coach:endMockVoice', id),
  listModelProfiles: () => ipcRenderer.invoke('coach:listModelProfiles'),
  saveModelProfile: name => ipcRenderer.invoke('coach:saveModelProfile', name),
  applyModelProfile: id => ipcRenderer.invoke('coach:applyModelProfile', id),
  deleteModelProfile: id => ipcRenderer.invoke('coach:deleteModelProfile', id),
  solveImages: input => ipcRenderer.invoke('coach:solveImages', input),
  cancelImages: id => ipcRenderer.invoke('coach:cancelImages', id),
  listMocks: () => ipcRenderer.invoke('coach:listMocks'),
  startMock: input => ipcRenderer.invoke('coach:startMock', input),
  submitMock: input => ipcRenderer.invoke('coach:submitMock', input),
  finishMock: id => ipcRenderer.invoke('coach:finishMock', id),
  deleteMock: id => ipcRenderer.invoke('coach:deleteMock', id),
  listKnowledge: () => ipcRenderer.invoke('coach:listKnowledge'),
  saveKnowledge: input => ipcRenderer.invoke('coach:saveKnowledge', input),
  deleteKnowledge: id => ipcRenderer.invoke('coach:deleteKnowledge', id),
  importKnowledge: () => ipcRenderer.invoke('coach:importKnowledge'),
  importQuestions: input => ipcRenderer.invoke('coach:importQuestions', input),
  getSession: (id) => ipcRenderer.invoke('coach:getSession', id),
  listSessions: () => ipcRenderer.invoke('coach:listSessions'),
  deleteSession: (id) => ipcRenderer.invoke('coach:deleteSession', id),
  appendUtterance: (input) => ipcRenderer.invoke('coach:appendUtterance', input),
  updateUtterance: (input) => ipcRenderer.invoke('coach:updateUtterance', input),
  deleteUtterance: (id) => ipcRenderer.invoke('coach:deleteUtterance', id),
  appendRecordingChunk: (input) => ipcRenderer.invoke('coach:appendRecordingChunk', input),
  openRecording: (input) => ipcRenderer.invoke('coach:openRecording', input),
  transcribeAudio: (input) => ipcRenderer.invoke('coach:transcribeAudio', input),
  startRealtimeAsr: (sessionId) => ipcRenderer.invoke('coach:startRealtimeAsr', sessionId),
  sendRealtimeAsrPacket: (input) => ipcRenderer.invoke('coach:sendRealtimeAsrPacket', input),
  stopRealtimeAsr: (sessionId) => ipcRenderer.invoke('coach:stopRealtimeAsr', sessionId),
  cancelRealtimeAsr: (sessionId) => ipcRenderer.invoke('coach:cancelRealtimeAsr', sessionId),
  testRealtimeAsr: () => ipcRenderer.invoke('coach:testRealtimeAsr'),
  onRealtimeAsrEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, asrEvent: RealtimeAsrEvent) => listener(asrEvent);
    ipcRenderer.on('coach:realtimeAsrEvent', handler);
    return () => ipcRenderer.removeListener('coach:realtimeAsrEvent', handler);
  },
  testOwnModel: kind => ipcRenderer.invoke('coach:testOwnModel',kind),
  testLlm: () => ipcRenderer.invoke('coach:testLlm'),
  startPracticeAnswer: (input) => ipcRenderer.invoke('coach:startPracticeAnswer', input),
  cancelPracticeAnswer: (requestId) => ipcRenderer.invoke('coach:cancelPracticeAnswer', requestId),
  onPracticeAnswerEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, answerEvent: PracticeAnswerEvent) => listener(answerEvent);
    ipcRenderer.on('coach:practiceAnswerEvent', handler);
    return () => ipcRenderer.removeListener('coach:practiceAnswerEvent', handler);
  },
  onAnswerShortcutEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, shortcutEvent: AnswerShortcutEvent) => listener(shortcutEvent);
    ipcRenderer.on('coach:answerShortcutEvent', handler);
    return () => ipcRenderer.removeListener('coach:answerShortcutEvent', handler);
  },
  startVisionAnswer: (input) => ipcRenderer.invoke('coach:startVisionAnswer', input),
  openAnswerWindow: (input) => ipcRenderer.invoke('coach:openAnswerWindow', input),
  generateQuestions: (input) => ipcRenderer.invoke('coach:generateQuestions', input),
  listQuestionSets: () => ipcRenderer.invoke('coach:listQuestionSets'),
  deleteQuestionSet: (id) => ipcRenderer.invoke('coach:deleteQuestionSet', id),
  generateReport: (id) => ipcRenderer.invoke('coach:generateReport', id),
  importResume: () => ipcRenderer.invoke('coach:importResume'),
  saveCard: (input) => ipcRenderer.invoke('coach:saveCard', input),
  deleteCard: (id) => ipcRenderer.invoke('coach:deleteCard', id),
  openTeleprompter: () => ipcRenderer.invoke('coach:openTeleprompter'),
  exportReport: (input) => ipcRenderer.invoke('coach:exportReport', input),
};

contextBridge.exposeInMainWorld('coach', api);
